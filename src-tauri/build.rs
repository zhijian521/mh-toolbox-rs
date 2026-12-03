use std::{env, fs, path::Path};
use url::Url;

const SYNC_URL: &str = "MH_SYNC_SERVER_URL";

fn sync_url_from_file(contents: &str) -> Option<&str> {
    contents
        .trim_start_matches('\u{feff}')
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(key, _)| key.trim() == SYNC_URL)
        .map(|(_, value)| {
            let value = value.trim();
            match value.as_bytes().first() {
                Some(b'"' | b'\'') => value[1..]
                    .split_once(char::from(value.as_bytes()[0]))
                    .map_or(value, |(address, _)| address),
                _ => value.split_once('#').map_or(value, |(address, _)| address),
            }
        })
        .next_back()
}

fn server_url(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.len() > 512 {
        return Err("同步服务器地址过长".into());
    }
    let url = Url::parse(value).map_err(|_| "请输入有效的 HTTPS 服务器地址")?;
    if url.scheme() != "https"
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("请输入独立 HTTPS 服务器地址，可带端口".into());
    }
    Ok(url.origin().ascii_serialization())
}

fn main() {
    let env_file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.env");
    println!("cargo:rerun-if-changed={}", env_file.display());
    println!("cargo:rerun-if-env-changed={SYNC_URL}");
    let address = env::var(SYNC_URL)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| match fs::read_to_string(&env_file) {
            Ok(contents) => sync_url_from_file(&contents).map(str::to_owned),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => panic!("无法读取项目根目录的 .env: {error}"),
        });
    let origin = match address
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(address) => {
            assert!(
                !address.contains(['\r', '\n']),
                "同步服务器地址必须在同一行"
            );
            server_url(address).unwrap_or_else(|error| panic!("{SYNC_URL}: {error}"))
        }
        None => String::new(),
    };
    println!("cargo:rustc-env=MH_SYNC_SERVER_ORIGIN={origin}");
    tauri_build::build()
}
