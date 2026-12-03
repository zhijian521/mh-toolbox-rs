//! 整账同步。认证信息与账本快照独立，网络请求在后台线程执行。

mod session;

use std::io::{Read, Write};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use flate2::{bufread::GzDecoder, write::GzEncoder, Compression};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use ureq::http::Request;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use self::session::{Baseline, Session};
use crate::backup::{self, BackupFile};
use crate::store;

const MAX_SNAPSHOT: usize = 32 * 1024 * 1024;
const MAX_RESPONSE: u64 = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(4);
const QUICK_TIMEOUT: Duration = Duration::from_secs(2);
const SYNC_TIMEOUT: &str = "等待同步服务器超时，可稍后重试";
const NETWORK_ERROR: &str = "无法连接同步服务器，请检查网络、地址和证书";
const SERVER_BUSY: &str = "服务器正忙，请稍后重试";
const SERVER_ERROR: &str = "同步服务器暂不可用，请检查服务配置";
const SESSION_EXPIRED: &str = "在线同步登录已失效";
const DEVICE_LIMIT: &str = "DEVICE_LIMIT";
const LOCAL_CHANGED: &str = "本机账本已变化，请刷新对比后再操作";
const CLOUD_CHANGED: &str = "云端版本已变化，请刷新对比后再操作";
const SERVER_UNAVAILABLE: &str = "当前安装包尚未配置在线同步服务";
const STOP_TIMERS: &str = "请先在收益页结束本机上线计时";
static SYNC_OPERATION: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Operation {
    Connection,
    Login {
        username: String,
        password: String,
        device: String,
        invite: Option<String>,
        #[serde(default)]
        replace_old_devices: bool,
    },
    State,
    Automatic {
        username: String,
        startup: bool,
        #[serde(default)]
        quick: bool,
    },
    Logout,
    Forget,
    Upload {
        local: String,
        head: String,
    },
    Download {
        local: String,
        head: String,
    },
    Restore {
        head: String,
        version: u64,
    },
    CreateInvite,
    RevokeInvite {
        id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Auth {
    token: String,
    account: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    number: u64,
    tag: String,
    digest: String,
    created_at: i64,
    counts: Counts,
}

#[derive(Serialize, Deserialize)]
struct Counts {
    characters: usize,
    accounts: usize,
    income: usize,
    warehouse: usize,
    prices: usize,
    goals: usize,
    online: usize,
}

impl From<&BackupFile> for Counts {
    fn from(file: &BackupFile) -> Self {
        Self {
            characters: file.characters.len(),
            accounts: file.accounts.len(),
            income: file.income.len(),
            warehouse: file.warehouse.len(),
            prices: file.prices.len(),
            goals: file.goals.len(),
            online: file.online.len(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Invite {
    id: String,
    expires_at: i64,
}

#[derive(Serialize, Deserialize)]
struct RemoteState {
    username: String,
    admin: bool,
    versions: Vec<Version>,
    invites: Vec<Invite>,
}

impl RemoteState {
    fn head(&self) -> &str {
        self.versions.first().map_or("empty", |entry| &entry.tag)
    }
}

struct Snapshot {
    bytes: Vec<u8>,
    digest: String,
    counts: Counts,
    active: bool,
    replacement: Option<String>,
}

impl Snapshot {
    fn new(file: &mut BackupFile, replacement: Option<String>) -> Result<Self, String> {
        file.exported_at = 0;
        // 同一时间的价格点按原来的顺序参与当前价计算，整账快照保留账本读出的顺序。
        let bytes = serde_json::to_vec(file).map_err(|_| "无法生成账本快照")?;
        Ok(Self {
            digest: checksum(&bytes),
            bytes,
            counts: Counts::from(&*file),
            active: file.online.iter().any(|entry| entry.end_at.is_none()),
            replacement,
        })
    }

    fn read(app: &AppHandle) -> Result<(BackupFile, Self), String> {
        let conn = store::open(app)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let replacement = store::local_replacement(&tx)?;
        Self::read_transaction(tx, replacement)
    }

    fn read_transaction(
        tx: rusqlite::Transaction<'_>,
        replacement: Option<String>,
    ) -> Result<(BackupFile, Self), String> {
        let mut file = store::read_backup(&tx)?;
        tx.commit().map_err(|error| error.to_string())?;
        let snapshot = Self::new(&mut file, replacement)?;
        Ok((file, snapshot))
    }

    fn applied_digest(conn: &rusqlite::Connection) -> Result<String, String> {
        Ok(Self::new(&mut store::read_backup(conn)?, None)?.digest)
    }

    fn automatic_paused(&self, current: &Session) -> bool {
        replacement_differs(&self.replacement, current)
    }

    fn check(&self, expected: &str) -> Result<(), String> {
        if self.active {
            return Err(STOP_TIMERS.into());
        }
        if self.digest != expected {
            return Err(LOCAL_CHANGED.into());
        }
        Ok(())
    }

    fn gzip(&self) -> Result<Vec<u8>, String> {
        if self.bytes.len() > MAX_SNAPSHOT {
            return Err("账本超过 32 MiB 同步上限".into());
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&self.bytes).map_err(|_| "无法压缩账本")?;
        let compressed = encoder.finish().map_err(|_| "无法压缩账本")?;
        if compressed.len() > MAX_SNAPSHOT {
            return Err("压缩账本超过 32 MiB 同步上限".into());
        }
        Ok(compressed)
    }
}

fn checksum(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn configured_server() -> Option<String> {
    let origin = env!("MH_SYNC_SERVER_ORIGIN");
    (!origin.is_empty()).then(|| origin.to_owned())
}

fn session_at(server: &str) -> Result<Option<Session>, String> {
    // 更换服务后只使用属于当前服务的凭据，避免将旧令牌发送到另一个地址。
    Ok(session::load()?.filter(|current| current.server == server))
}

fn valid_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

struct Api {
    agent: ureq::Agent,
    server: String,
    deadline: Option<Instant>,
}

impl Api {
    fn new(server: &str, deadline: Option<Instant>) -> Self {
        let config = ureq::Agent::config_builder()
            .https_only(true)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(REQUEST_TIMEOUT))
            .tls_config(
                TlsConfig::builder()
                    .provider(TlsProvider::NativeTls)
                    .root_certs(RootCerts::PlatformVerifier)
                    .build(),
            )
            .build();
        Self {
            agent: config.into(),
            server: server.to_string(),
            deadline,
        }
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Vec<u8>,
        base: Option<&str>,
        limit: u64,
    ) -> Result<Vec<u8>, String> {
        let mut request = Request::builder()
            .method(method)
            .uri(format!("{}{path}", self.server));
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        if let Some(base) = base {
            request = request.header("X-Sync-Base", base);
        }
        if !body.is_empty() {
            let mime = if method == "PUT" {
                "application/gzip"
            } else {
                "application/json"
            };
            request = request.header("Content-Type", mime);
        }
        let mut request = request.body(body).map_err(|_| "同步请求格式无效")?;
        if let Some(deadline) = self.deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(SYNC_TIMEOUT.into());
            }
            request = self
                .agent
                .configure_request(request)
                .timeout_global(Some(remaining))
                .build();
        }
        let mut response = self.agent.run(request).map_err(|error| match error {
            ureq::Error::Timeout(_) => SYNC_TIMEOUT,
            _ => NETWORK_ERROR,
        })?;
        let status = response.status();
        if !status.is_success() {
            // 错误文本来自协议状态，避免反向代理或错误页回显地址、凭据或原始内容。
            return Err(match status.as_u16() {
                400 => "请求或账本格式不受支持；注册时请检查用户名、密码和邀请码",
                401 if token.is_some() => SESSION_EXPIRED,
                401 => "用户名或密码错误，或设备登录已失效",
                403 => "此操作需要管理员权限",
                404 => "该版本已清理，或服务器缺少同步接口",
                409 if method == "PUT" || path == "/v1/restore" => CLOUD_CHANGED,
                409 if path == "/v1/login" => DEVICE_LIMIT,
                409 => "用户名已使用，或服务器的账号、邀请码、设备名额已满",
                413 => "请求或账本超过服务器大小上限",
                429 => SERVER_BUSY,
                507 => "服务器账本容量已满",
                _ => SERVER_ERROR,
            }
            .into());
        }
        response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|error| {
                match error {
                    ureq::Error::Timeout(_) => SYNC_TIMEOUT,
                    ureq::Error::BodyExceedsLimit(_) => "同步响应超过大小上限",
                    _ => NETWORK_ERROR,
                }
                .into()
            })
    }

    fn json<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Vec<u8>,
        base: Option<&str>,
    ) -> Result<T, String> {
        let bytes = self.send(method, path, token, body, base, MAX_RESPONSE)?;
        serde_json::from_slice(&bytes).map_err(|_| "无法读取同步服务器回执".into())
    }

    fn state(&self, session: &Session) -> Result<RemoteState, String> {
        let state: RemoteState =
            self.json("GET", "/v1/state", Some(&session.token), vec![], None)?;
        if state.username != session.username {
            return Err("云端会话账号与本机同步账号不一致，请重新登录".into());
        }
        Ok(state)
    }

    fn download(&self, session: &Session, version: &Version) -> Result<BackupFile, String> {
        let blob = self.send(
            "GET",
            &format!("/v1/snapshot/{}", version.number),
            Some(&session.token),
            vec![],
            None,
            MAX_SNAPSHOT as u64,
        )?;
        let mut decoder = GzDecoder::new(blob.as_slice());
        let mut bytes = Vec::new();
        decoder
            .by_ref()
            .take(MAX_SNAPSHOT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "无法解压云端账本")?;
        if bytes.len() > MAX_SNAPSHOT
            || !decoder.into_inner().is_empty()
            || checksum(&bytes) != version.digest
        {
            return Err("云端账本校验失败，未替换本机账本".into());
        }
        let file: BackupFile =
            serde_json::from_slice(&bytes).map_err(|_| "云端账本格式无法读取")?;
        if file.format != backup::FORMAT || file.app != backup::APP_TAG || file.exported_at != 0 {
            return Err("云端账本格式不受支持，请检查两台电脑的应用版本".into());
        }
        if file.online.iter().any(|entry| entry.end_at.is_none()) {
            return Err("云端账本含未结束的上线计时".into());
        }
        Ok(file)
    }
}

fn encode(value: Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&value).map_err(|_| "无法生成同步请求".into())
}

fn login(
    server: String,
    username: String,
    password: String,
    device: String,
    invite: Option<String>,
    replace_old_devices: bool,
) -> Result<Value, String> {
    session::require_support()?;
    if session_at(&server)?.is_some() {
        return Err("请先退出当前同步账号".into());
    }
    let api = Api::new(&server, None);
    let path = match (invite.is_some(), replace_old_devices) {
        (true, false) => "/v1/register",
        (false, true) => "/v1/login/replace-old-devices",
        (false, false) => "/v1/login",
        (true, true) => return Err("请先注册账号，再恢复设备登录".into()),
    };
    let body = encode(
        json!({ "username": username, "password": password, "invite": invite, "device": device }),
    )?;
    let auth: Auth = match api.json("POST", path, None, body, None) {
        Ok(auth) => auth,
        Err(error) if error == DEVICE_LIMIT => return Ok(json!({"status": "deviceLimit"})),
        Err(error) => return Err(error),
    };
    if !valid_token(&auth.token) || !valid_id(&auth.account) {
        return Err("同步服务器返回的登录凭据无效".into());
    }
    let current = Session {
        server,
        username,
        token: auth.token,
        baseline: None,
    };
    if let Err(error) = session::save(&current) {
        let _ = api.json::<Value>("POST", "/v1/logout", Some(&current.token), vec![], None);
        return Err(error);
    }
    Ok(json!({"status": "connected", "connection": current.public()}))
}

fn record_baseline(
    current: &mut Session,
    version: &Version,
    local: String,
    replacement: Option<String>,
) -> Option<String> {
    current.baseline = Some(Baseline {
        head: version.tag.clone(),
        local,
        replacement,
    });
    session::save(current).err()
}

fn check_head(state: &RemoteState, expected: &str) -> Result<(), String> {
    if state.head() != expected {
        return Err(CLOUD_CHANGED.into());
    }
    Ok(())
}

fn relation(current: &Session, state: &RemoteState, local: &Snapshot) -> &'static str {
    if state
        .versions
        .first()
        .is_some_and(|entry| entry.digest == local.digest)
    {
        return "aligned";
    }
    if let Some(base) = &current.baseline {
        return match (base.local == local.digest, base.head == state.head()) {
            (true, true) => "aligned",
            (false, true) => "local",
            (true, false) => "cloud",
            (false, false) => "conflict",
        };
    }
    if state.versions.is_empty() {
        "empty"
    } else {
        "unlinked"
    }
}

fn upload(
    api: &Api,
    current: &mut Session,
    snapshot: Snapshot,
    head: &str,
) -> Result<Value, String> {
    let version: Version = api.json(
        "PUT",
        "/v1/snapshot",
        Some(&current.token),
        snapshot.gzip()?,
        Some(head),
    )?;
    if version.digest != snapshot.digest {
        return Err("云端上传回执校验失败，请刷新状态确认版本".into());
    }
    let warning = record_baseline(current, &version, snapshot.digest, snapshot.replacement);
    Ok(json!({"version": version, "warning": warning}))
}

fn download(
    app: &AppHandle,
    api: &Api,
    current: &mut Session,
    state: &RemoteState,
    local: &Snapshot,
    head: &str,
) -> Result<Value, String> {
    check_head(state, head)?;
    let version = state.versions.first().ok_or("云端还没有账本")?;
    let file = api.download(current, version)?;
    check_head(&api.state(current)?, head)?;
    let guard = |conn: &rusqlite::Connection| {
        let replacement = store::local_replacement(conn)?;
        if replacement != local.replacement {
            return Err(LOCAL_CHANGED.into());
        }
        Snapshot::new(&mut store::read_backup(conn)?, replacement)?.check(&local.digest)
    };
    let (result, local_digest) =
        backup::replace_backup_guarded(app, file, false, Some(&guard), Snapshot::applied_digest)?;
    let warning = record_baseline(current, version, local_digest, local.replacement.clone());
    Ok(json!({"result": result, "version": version, "warning": warning}))
}

#[derive(Debug, PartialEq, Eq)]
enum AutoAction {
    Upload,
    Download,
    Skip(&'static str),
}

fn auto_action(relation: &'static str, active: bool, startup: bool) -> AutoAction {
    if active {
        return AutoAction::Skip("active");
    }
    match (startup, relation) {
        (false, "local" | "empty") => AutoAction::Upload,
        (true, "cloud") => AutoAction::Download,
        _ => AutoAction::Skip(relation),
    }
}

fn replacement_differs(local: &Option<String>, session: &Session) -> bool {
    local.as_ref()
        != session
            .baseline
            .as_ref()
            .and_then(|base| base.replacement.as_ref())
}

fn automatic(
    app: &AppHandle,
    api: &Api,
    current: &mut Session,
    username: &str,
    startup: bool,
) -> Result<Value, String> {
    if current.username != username {
        return Err("同步账号已切换，请重新确认自动同步设置".into());
    }
    let conn = store::open(app)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let replacement = store::local_replacement(&tx)?;
    if replacement_differs(&replacement, current) {
        return Ok(json!({"status": "paused", "warning": null}));
    }
    if store::has_online_timer(&tx)? {
        return Ok(json!({"status": "active", "warning": null}));
    }
    let (file, snapshot) = Snapshot::read_transaction(tx, replacement)?;
    let state = api.state(current)?;
    let relation = relation(current, &state, &snapshot);
    match auto_action(relation, snapshot.active, startup) {
        AutoAction::Upload => {
            backup::validate_sync_file(&file)?;
            let receipt = upload(api, current, snapshot, state.head())?;
            Ok(json!({"status": "uploaded", "receipt": receipt}))
        }
        AutoAction::Download => {
            let receipt = download(app, api, current, &state, &snapshot, state.head())?;
            Ok(json!({"status": "downloaded", "receipt": receipt}))
        }
        AutoAction::Skip(status) => {
            // 首次对比时若两份内容完全相同，可以安全建立基线。
            let warning = state
                .versions
                .first()
                .filter(|version| !snapshot.active && version.digest == snapshot.digest)
                .filter(|version| {
                    !current.baseline.as_ref().is_some_and(|base| {
                        base.head == version.tag && base.local == snapshot.digest
                    })
                })
                .and_then(|version| {
                    record_baseline(current, version, snapshot.digest, snapshot.replacement)
                });
            Ok(json!({"status": status, "warning": warning}))
        }
    }
}

fn sync(app: &AppHandle, operation: Operation) -> Result<Value, String> {
    let _guard = SYNC_OPERATION
        .try_lock()
        .map_err(|_| "已有同步操作进行中，请稍候")?;
    if matches!(operation, Operation::Forget) {
        session::clear()?;
        return Ok(Value::Null);
    }
    let server = configured_server();
    if matches!(operation, Operation::Connection) {
        let connection = match server.as_deref() {
            Some(server) => session_at(server)?.map(|item| item.public()),
            None => None,
        };
        return Ok(json!({"configured": server.is_some(), "connection": connection}));
    }
    let server = server.ok_or(SERVER_UNAVAILABLE)?;
    if let Operation::Login {
        username,
        password,
        device,
        invite,
        replace_old_devices,
    } = operation
    {
        return login(
            server,
            username,
            password,
            device,
            invite,
            replace_old_devices,
        );
    }
    let mut current = match session_at(&server)? {
        Some(current) => current,
        None if matches!(operation, Operation::Automatic { .. }) => {
            return Ok(json!({"status": "sessionExpired", "warning": null}));
        }
        None => return Err("请先登录在线同步".into()),
    };
    // 启动拉取与离开前的快速上传共用整次操作的网络时间预算。
    let deadline = match &operation {
        Operation::Automatic { startup: true, .. } => Some(Instant::now() + STARTUP_TIMEOUT),
        Operation::Automatic { quick: true, .. } => Some(Instant::now() + QUICK_TIMEOUT),
        _ => None,
    };
    let api = Api::new(&server, deadline);
    let token = Some(current.token.as_str());
    match operation {
        Operation::State => {
            let state = api.state(&current)?;
            let (_, local) = Snapshot::read(app)?;
            Ok(
                json!({"remote": state, "head": state.head(), "relation": relation(&current, &state, &local),
                "automaticPaused": local.automatic_paused(&current),
                "local": {"digest": local.digest, "counts": local.counts, "active": local.active}}),
            )
        }
        Operation::Automatic {
            username, startup, ..
        } => match automatic(app, &api, &mut current, &username, startup) {
            Err(error) => match error.as_str() {
                SESSION_EXPIRED => Ok(json!({"status": "sessionExpired", "warning": null})),
                NETWORK_ERROR | SYNC_TIMEOUT | SERVER_BUSY | SERVER_ERROR | CLOUD_CHANGED => {
                    Err(error)
                }
                _ => Ok(json!({"status": "blocked", "warning": error})),
            },
            result => result,
        },
        Operation::Upload { local, head } => {
            let (file, snapshot) = Snapshot::read(app)?;
            backup::validate_sync_file(&file)?;
            snapshot.check(&local)?;
            upload(&api, &mut current, snapshot, &head)
        }
        Operation::Download { local, head } => {
            let (_, snapshot) = Snapshot::read(app)?;
            snapshot.check(&local)?;
            let state = api.state(&current)?;
            download(app, &api, &mut current, &state, &snapshot, &head)
        }
        Operation::Restore { head, version } => {
            let body = encode(json!({ "version": version }))?;
            api.json("POST", "/v1/restore", token, body, Some(&head))
        }
        Operation::CreateInvite => api.json("POST", "/v1/invites", token, vec![], None),
        Operation::RevokeInvite { id } if valid_id(&id) => {
            api.json("DELETE", &format!("/v1/invites/{id}"), token, vec![], None)
        }
        Operation::Logout => {
            api.json::<Value>("POST", "/v1/logout", token, vec![], None)?;
            session::clear()?;
            Ok(Value::Null)
        }
        _ => Err("无效的同步操作".into()),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn cloud_sync(app: AppHandle, request: Value) -> Result<Value, String> {
    let operation = serde_json::from_value(request).map_err(|_| "无效的同步请求")?;
    tauri::async_runtime::spawn_blocking(move || sync(&app, operation))
        .await
        .map_err(|_| "同步任务意外中断，请刷新同步状态")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_sync_deadline_skips_the_next_request() {
        let api = Api::new("https://example.invalid", Some(Instant::now()));
        assert_eq!(
            api.send("GET", "/v1/state", None, vec![], None, MAX_RESPONSE),
            Err(SYNC_TIMEOUT.into())
        );
    }

    #[test]
    fn automatic_sync_only_transfers_when_one_side_can_safely_change() {
        assert_eq!(auto_action("local", false, false), AutoAction::Upload);
        assert_eq!(auto_action("empty", false, false), AutoAction::Upload);
        assert_eq!(auto_action("cloud", false, true), AutoAction::Download);
        assert_eq!(
            auto_action("cloud", false, false),
            AutoAction::Skip("cloud")
        );
        assert_eq!(auto_action("local", false, true), AutoAction::Skip("local"));
        for startup in [false, true] {
            for relation in ["conflict", "unlinked", "aligned"] {
                assert_eq!(
                    auto_action(relation, false, startup),
                    AutoAction::Skip(relation)
                );
            }
            for relation in ["local", "empty", "cloud"] {
                assert_eq!(
                    auto_action(relation, true, startup),
                    AutoAction::Skip("active")
                );
            }
        }
    }

    #[test]
    fn local_replacement_requires_explicit_sync_even_with_the_same_digest() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open_at(dir.path()).unwrap();
        let mut file = store::backup(&conn).unwrap();
        let original = Snapshot::new(&mut file, None).unwrap();
        let mut current: Session = serde_json::from_value(json!({
            "server": "https://example.test", "username": "fixture", "token": "fixture",
            "baseline": { "head": "fixture", "local": &original.digest },
        }))
        .unwrap();
        assert!(!original.automatic_paused(&current));

        store::mark_local_replacement(&conn).unwrap();
        let replacement = store::local_replacement(&conn).unwrap();
        let replaced = Snapshot::new(&mut file, replacement.clone()).unwrap();
        assert_eq!(replaced.digest, original.digest);
        assert!(replaced.automatic_paused(&current));
        current.baseline.as_mut().unwrap().replacement = replacement;
        assert!(!replaced.automatic_paused(&current));
    }

    #[test]
    fn snapshot_preserves_price_order_when_timestamps_match() {
        let mut file: BackupFile = serde_json::from_value(json!({
            "format": backup::FORMAT, "app": backup::APP_TAG, "exportedAt": 123,
            "characters": [],
            "prices": [{
                "id": "item", "name": "强化石", "category": "", "sub": "", "unit": "", "note": "",
                "createdAt": 2, "updatedAt": 2,
                "points": [
                    {"id": "z", "date": "2026-12-03", "price": 100, "note": "", "createdAt": 2},
                    {"id": "a", "date": "2026-12-03", "price": 200, "note": "", "createdAt": 2},
                ],
            }],
        }))
        .unwrap();
        let snapshot = Snapshot::new(&mut file, None).unwrap();
        let transferred: BackupFile = serde_json::from_slice(&snapshot.bytes).unwrap();
        assert_eq!(transferred.exported_at, 0);
        assert_eq!(transferred.prices[0].points[0].id, "z");
        assert_eq!(transferred.prices[0].points[0].price, 100.0);
    }

    #[test]
    fn downloaded_baseline_matches_the_applied_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = store::open_at(dir.path()).unwrap();
        let mut file = store::backup(&conn).unwrap();
        file.exported_at = 0;
        file.characters = vec![json!({ "id": "remote", "name": "云端角色" })];
        let raw = serde_json::to_vec_pretty(&file).unwrap();
        let transferred = serde_json::from_slice(&raw).unwrap();
        let (_, baseline) = store::replace_backup_guarded(
            &mut conn,
            transferred,
            false,
            None,
            Snapshot::applied_digest,
        )
        .unwrap();
        let mut applied = store::backup(&conn).unwrap();

        assert_ne!(baseline, checksum(&raw));
        assert_eq!(applied.characters, file.characters);
        assert_eq!(baseline, Snapshot::new(&mut applied, None).unwrap().digest);
    }

    #[test]
    fn login_cannot_accept_an_endpoint_from_the_renderer() {
        let mut request = json!({
            "action": "login", "username": "tester", "password": "test-password",
            "device": "Fixture", "invite": null,
        });
        assert!(matches!(
            serde_json::from_value::<Operation>(request.clone()),
            Ok(Operation::Login { .. })
        ));
        request["server"] = json!("https://example.com");
        assert!(serde_json::from_value::<Operation>(request).is_err());
    }
}
