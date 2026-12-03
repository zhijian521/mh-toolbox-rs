use serde::Serialize;

#[derive(Serialize, specta::Type, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct GameOnlineRole {
    pub region: String,
    pub server: String,
    pub game_id: String,
}

#[cfg(any(windows, test))]
fn parse_title(title: &str) -> Option<GameOnlineRole> {
    let body = title.strip_prefix("梦幻西游 ONLINE - (")?.strip_suffix(')')?;
    let (realm, role) = body.split_once(" - ")?;
    let (region, server) = realm.strip_suffix(']')?.rsplit_once('[')?;
    let (name, id) = role.strip_suffix(']')?.rsplit_once('[')?;
    let id = id.trim_start_matches('0');
    if region.trim().is_empty()
        || server.trim().is_empty()
        || name.trim().is_empty()
        || id.is_empty()
        || id.len() > 20
        || !id.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    Some(GameOnlineRole {
        region: region.trim().into(),
        server: server.trim().into(),
        game_id: id.into(),
    })
}

#[tauri::command]
#[specta::specta]
pub fn game_online_roles() -> Result<Vec<GameOnlineRole>, String> {
    #[cfg(windows)]
    return windows::scan();
    #[cfg(not(windows))]
    Err("自动监听仅支持 Windows 客户端".into())
}

#[cfg(windows)]
mod windows {
    use super::{GameOnlineRole, parse_title};
    use std::collections::HashMap;
    use ::windows::Win32::Foundation::{CloseHandle, HWND, LPARAM};
    use ::windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use ::windows::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, EnumWindows, GetClassNameW, GetWindowThreadProcessId,
    };
    use ::windows::core::{BOOL, PWSTR};

    #[derive(Default)]
    struct Scan {
        roles: Vec<GameOnlineRole>,
        game_clients: HashMap<u32, Result<bool, String>>,
    }

    fn is_game_client(pid: u32) -> Result<bool, String> {
        // SAFETY: 只查询映像路径，成功打开的句柄在返回前关闭。
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                .map_err(|error| error.to_string())?;
            let mut path = [0u16; 1024];
            let mut size = path.len() as u32;
            let result = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut size,
            );
            let _ = CloseHandle(process);
            result.map_err(|error| error.to_string())?;
            Ok(String::from_utf16_lossy(&path[..size as usize])
                .rsplit('\\')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("mhmain.exe")))
        }
    }

    fn class_of(hwnd: HWND) -> String {
        let mut class = [0u16; 64];
        // SAFETY: 缓冲区在调用期间有效，失败时计数为 0。
        let len = unsafe { GetClassNameW(hwnd, &mut class) };
        String::from_utf16_lossy(&class[..len as usize])
    }

    unsafe extern "system" fn collect_role(hwnd: HWND, param: LPARAM) -> BOOL {
        // SAFETY: 枚举同步执行；param 指向 scan 中仍存活的缓冲区。
        unsafe {
            let scan = &mut *(param.0 as *mut Scan);
            if let Some(role) = parse_title(&crate::screen::title_of(hwnd)) {
                let mut pid = 0;
                if GetWindowThreadProcessId(hwnd, Some(&mut pid)) != 0
                    && matches!(
                        scan.game_clients.entry(pid).or_insert_with(|| is_game_client(pid)),
                        Ok(true)
                    )
                {
                    scan.roles.push(role);
                }
            }
        }
        BOOL(1)
    }

    unsafe extern "system" fn collect_child(hwnd: HWND, param: LPARAM) -> BOOL {
        if class_of(hwnd) == "WSGAME" {
            // SAFETY: 沿用同一同步枚举提供的参数。
            return unsafe { collect_role(hwnd, param) };
        }
        BOOL(1)
    }

    unsafe extern "system" fn collect_top(hwnd: HWND, param: LPARAM) -> BOOL {
        // SAFETY: 递归枚举不持有对 Scan 的引用，且不会把参数留到调用结束后。
        unsafe {
            match class_of(hwnd).as_str() {
                "MHXYMainFrame" => {
                    let _ = collect_role(hwnd, param);
                    // 叠放的后台角色是隐藏子窗，不能按可见性过滤。
                    let _ = EnumChildWindows(Some(hwnd), Some(collect_child), param);
                }
                "WSGAME" => return collect_role(hwnd, param),
                _ => {}
            }
        }
        BOOL(1)
    }

    pub(super) fn scan() -> Result<Vec<GameOnlineRole>, String> {
        let mut scan = Scan::default();
        // SAFETY: 缓冲区活到 EnumWindows 及其回调都返回。
        unsafe { EnumWindows(Some(collect_top), LPARAM(&mut scan as *mut Scan as isize)) }
            .map_err(|error| format!("读取游戏窗口失败：{error}"))?;
        // 权限失败不是下线。丢弃这次不完整的快照，不让计时器据此报下线。
        if let Some(error) = scan.game_clients.values().find_map(|value| value.as_ref().err()) {
            return Err(format!("读取梦幻西游进程失败：{error}"));
        }
        scan.roles.sort_unstable();
        scan.roles.dedup();
        Ok(scan.roles)
    }
}

#[cfg(test)]
mod tests {
    use super::{GameOnlineRole, parse_title};

    #[test]
    fn reads_role_id_without_relying_on_the_nickname() {
        assert_eq!(
            parse_title("梦幻西游 ONLINE - (陕西区[大雁塔] - 某-ω号[12345678])"),
            Some(GameOnlineRole {
                region: "陕西区".into(),
                server: "大雁塔".into(),
                game_id: "12345678".into(),
            }),
        );
        assert!(parse_title("梦幻西游 ONLINE").is_none());
        assert!(parse_title("梦幻西游 聊天窗口").is_none());
        assert!(parse_title("梦幻西游 ONLINE - (陕西区[大雁塔] - 某号[abc])").is_none());
    }
}
