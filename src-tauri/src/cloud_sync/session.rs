use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize, Serialize)]
pub(super) struct Session {
    pub server: String,
    pub username: String,
    pub token: String,
    pub baseline: Option<Baseline>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Baseline {
    pub head: String,
    pub local: String,
    #[serde(default)]
    pub replacement: Option<String>,
}

impl Session {
    pub(super) fn public(&self) -> Value {
        json!({ "username": self.username })
    }
}

#[cfg(windows)]
mod platform {
    use std::io::Write;
    use std::path::PathBuf;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    use super::Session;

    pub(in crate::cloud_sync) fn require_support() -> Result<(), String> {
        Ok(())
    }

    fn path() -> Result<PathBuf, String> {
        crate::data_dir_path()
            .map(|base| base.join("sync-session.dat"))
            .ok_or_else(|| "无法定位同步凭据目录".into())
    }

    fn protect(bytes: &mut [u8], encrypt: bool) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_mut_ptr(),
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        // DPAPI 按当前 Windows 用户加密，输出由 LocalFree 释放。
        unsafe {
            if encrypt {
                CryptProtectData(
                    &input,
                    PCWSTR::null(),
                    None,
                    None,
                    None,
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    None,
                    None,
                    None,
                    None,
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
            .map_err(|_| "无法处理本机同步凭据，请清除本机登录后重新登录")?;
            if output.pbData.is_null() {
                return Err("本机同步凭据内容为空".into());
            }
            let data = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            if !encrypt {
                std::ptr::write_bytes(output.pbData, 0, output.cbData as usize);
            }
            let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
            Ok(data)
        }
    }

    pub(in crate::cloud_sync) fn load() -> Result<Option<Session>, String> {
        use std::io::Read;

        let file = match std::fs::File::open(path()?) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("无法读取本机同步凭据".into()),
        };
        let mut bytes = Vec::new();
        file.take(16 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "无法读取本机同步凭据")?;
        if bytes.len() > 16 * 1024 {
            return Err("本机同步凭据损坏，请清除本机登录后重新登录".into());
        }
        let mut clear = protect(&mut bytes, false)?;
        let session = serde_json::from_slice(&clear);
        clear.fill(0);
        session
            .map(Some)
            .map_err(|_| "本机同步凭据损坏，请清除本机登录后重新登录".into())
    }

    pub(in crate::cloud_sync) fn save(session: &Session) -> Result<(), String> {
        let path = path()?;
        let parent = path.parent().ok_or("无法定位同步凭据目录")?;
        std::fs::create_dir_all(parent).map_err(|_| "无法创建同步凭据目录")?;
        let mut clear = serde_json::to_vec(session).map_err(|_| "无法保存本机同步凭据")?;
        let encrypted = protect(&mut clear, true);
        clear.fill(0);
        let mut file =
            tempfile::NamedTempFile::new_in(parent).map_err(|_| "无法保存本机同步凭据")?;
        file.write_all(&encrypted?)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| "无法保存本机同步凭据")?;
        file.persist(path).map_err(|_| "无法保存本机同步凭据")?;
        Ok(())
    }

    pub(in crate::cloud_sync) fn clear() -> Result<(), String> {
        match std::fs::remove_file(path()?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法清除本机同步凭据".into()),
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::Session;

    pub(in crate::cloud_sync) fn require_support() -> Result<(), String> {
        Err("在线同步当前仅在 Windows 桌面版可用".into())
    }

    pub(in crate::cloud_sync) fn load() -> Result<Option<Session>, String> {
        Ok(None)
    }

    pub(in crate::cloud_sync) fn save(_session: &Session) -> Result<(), String> {
        require_support()
    }

    pub(in crate::cloud_sync) fn clear() -> Result<(), String> {
        require_support()
    }
}

pub(super) use platform::{clear, load, require_support, save};
