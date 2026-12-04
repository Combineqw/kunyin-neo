//! Per-user DPAPI storage for the Rust app's provider activation credential.

use std::fmt;
#[cfg(windows)]
use std::path::{Path, PathBuf};

pub(crate) const MAX_CREDENTIAL_BYTES: usize = 16 * 1024;
const MAX_CIPHERTEXT_BYTES: u64 = (MAX_CREDENTIAL_BYTES as u64) + 4096;
const MAX_VALIDATION_RESPONSE_BYTES: usize = 32 * 1024;
const CHECK_AUTH_URL: &str = "https://c.wwwweb.top/app/checkAuth";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialStoreError {
    Unsupported,
    MissingDataDirectory,
    InvalidCredential,
    TooLarge,
    Io,
    Protection,
    InvalidData,
}

impl fmt::Display for CredentialStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unsupported => "secure credential storage is unavailable",
            Self::MissingDataDirectory => "the local application data directory is unavailable",
            Self::InvalidCredential => "the credential is empty or invalid",
            Self::TooLarge => "the credential data exceeds the supported size",
            Self::Io => "the credential store could not be accessed",
            Self::Protection => "the credential could not be protected or opened",
            Self::InvalidData => "the credential store contains invalid data",
        })
    }
}

impl std::error::Error for CredentialStoreError {}

/// Holds a decrypted credential and clears its buffer when dropped.
pub struct Credential(Vec<u8>);

pub struct SecretString(String);

impl SecretString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretString([REDACTED])")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        wipe_authst(&mut self.0);
    }
}

impl Credential {
    pub fn as_str(&self) -> &str {
        // Construction validates UTF-8 before a value can be returned.
        std::str::from_utf8(&self.0).expect("credential UTF-8 invariant")
    }

    fn from_bytes(bytes: Vec<u8>) -> Result<Self, CredentialStoreError> {
        let credential = Self(bytes);
        if credential.0.is_empty() || credential.0.len() > MAX_CREDENTIAL_BYTES {
            return Err(if credential.0.len() > MAX_CREDENTIAL_BYTES {
                CredentialStoreError::TooLarge
            } else {
                CredentialStoreError::InvalidCredential
            });
        }
        if std::str::from_utf8(&credential.0).is_err() {
            return Err(CredentialStoreError::InvalidData);
        }
        Ok(credential)
    }
}

impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Credential([REDACTED])")
    }
}

impl Drop for Credential {
    fn drop(&mut self) {
        for byte in &mut self.0 {
            // Keep the clear operation observable to the optimizer.
            unsafe { std::ptr::write_volatile(byte, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

pub fn load_authst() -> Result<Option<Credential>, CredentialStoreError> {
    load_at(&credential_path()?)
}

/// Persists an already validated authst value using Windows DPAPI.
fn save_authst(value: &str) -> Result<(), CredentialStoreError> {
    save_at(&credential_path()?, value)
}

pub fn clear_authst() -> Result<(), CredentialStoreError> {
    clear_at(&credential_path()?)
}

pub fn wipe_authst(value: &mut String) {
    for byte in unsafe { value.as_bytes_mut() } {
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    value.clear();
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

pub fn validate_and_save_authst(authst: &str) -> Result<(), String> {
    validate_authst(authst)?;
    save_authst(authst).map_err(|error| error.to_string())
}

fn validate_authst(authst: &str) -> Result<(), String> {
    validate_authst_at_endpoint(CHECK_AUTH_URL, authst)
}

fn validate_authst_at_endpoint(endpoint: &str, authst: &str) -> Result<(), String> {
    use std::io::Read;
    use std::time::Duration;

    let authst = authst.trim();
    if authst.is_empty() {
        return Err("请输入卡密".to_string());
    }
    if authst.len() > MAX_CREDENTIAL_BYTES {
        return Err("卡密长度超出限制".to_string());
    }

    #[derive(serde::Serialize)]
    struct AuthRequest<'a> {
        authst: &'a str,
    }
    #[derive(serde::Deserialize)]
    struct AuthResponse {
        valid: Option<bool>,
    }

    let mut body = serde_json::to_vec(&AuthRequest { authst })
        .map_err(|_| "无法准备卡密验证请求".to_string())?;
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_write(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(5))
        .redirects(0)
        .build();
    let response_result = agent
        .post(endpoint)
        .set("Accept", "application/json")
        .set("Content-Type", "application/json")
        .send_bytes(&body);
    wipe_bytes(&mut body);

    let response = match response_result {
        Ok(response) => response,
        Err(ureq::Error::Status(_, _)) => return Err("卡密验证失败".to_string()),
        Err(_) => return Err("卡密验证服务暂不可用".to_string()),
    };
    let mut response_body = Vec::new();
    let read_result = response
        .into_reader()
        .take((MAX_VALIDATION_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut response_body);
    if read_result.is_err() {
        wipe_bytes(&mut response_body);
        return Err("卡密验证服务暂不可用".to_string());
    }
    if response_body.len() > MAX_VALIDATION_RESPONSE_BYTES {
        wipe_bytes(&mut response_body);
        return Err("卡密验证服务响应超出限制".to_string());
    }
    let parsed = serde_json::from_slice::<AuthResponse>(&response_body);
    wipe_bytes(&mut response_body);
    match parsed {
        Ok(AuthResponse { valid: Some(true) }) => Ok(()),
        Ok(_) => Err("卡密验证失败".to_string()),
        Err(_) => Err("卡密验证服务响应无效".to_string()),
    }
}

fn wipe_bytes(bytes: &mut [u8]) {
    for byte in bytes {
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

fn credential_path() -> Result<PathBuf, CredentialStoreError> {
    #[cfg(windows)]
    {
        let local_data = std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .ok_or(CredentialStoreError::MissingDataDirectory)?;
        Ok(local_data.join("KunyinNeo").join("authst.bin"))
    }
    #[cfg(not(windows))]
    {
        Err(CredentialStoreError::Unsupported)
    }
}

#[cfg(windows)]
fn load_at(path: &Path) -> Result<Option<Credential>, CredentialStoreError> {
    use std::io::Read;

    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CredentialStoreError::Io),
    };
    let mut encrypted = Vec::new();
    file.take(MAX_CIPHERTEXT_BYTES + 1)
        .read_to_end(&mut encrypted)
        .map_err(|_| CredentialStoreError::Io)?;
    if encrypted.is_empty() || encrypted.len() as u64 > MAX_CIPHERTEXT_BYTES {
        return Err(CredentialStoreError::InvalidData);
    }

    let plaintext = dpapi::unprotect(&encrypted)?;
    Credential::from_bytes(plaintext).map(Some)
}

#[cfg(not(windows))]
fn load_at(_path: &Path) -> Result<Option<Credential>, CredentialStoreError> {
    Err(CredentialStoreError::Unsupported)
}

#[cfg(windows)]
fn save_at(path: &Path, value: &str) -> Result<(), CredentialStoreError> {
    if value.is_empty() {
        return Err(CredentialStoreError::InvalidCredential);
    }
    if value.len() > MAX_CREDENTIAL_BYTES {
        return Err(CredentialStoreError::TooLarge);
    }

    let parent = path
        .parent()
        .ok_or(CredentialStoreError::MissingDataDirectory)?;
    std::fs::create_dir_all(parent).map_err(|_| CredentialStoreError::Io)?;
    let encrypted = dpapi::protect(value.as_bytes())?;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
        .map_err(|_| CredentialStoreError::Io)?;
    use std::io::Write;
    file.write_all(&encrypted)
        .and_then(|()| file.sync_all())
        .map_err(|_| CredentialStoreError::Io)
}

#[cfg(not(windows))]
fn save_at(_path: &Path, _value: &str) -> Result<(), CredentialStoreError> {
    Err(CredentialStoreError::Unsupported)
}

#[cfg(windows)]
fn clear_at(path: &Path) -> Result<(), CredentialStoreError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(CredentialStoreError::Io),
    }
}

#[cfg(not(windows))]
fn clear_at(_path: &Path) -> Result<(), CredentialStoreError> {
    Err(CredentialStoreError::Unsupported)
}

#[cfg(windows)]
mod dpapi {
    use super::CredentialStoreError;
    use std::ffi::c_void;
    use std::ptr;

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[repr(C)]
    struct DataBlob {
        size: u32,
        data: *mut u8,
    }

    #[link(name = "Crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            description: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            data_in: *const DataBlob,
            description_out: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    pub(super) fn protect(input: &[u8]) -> Result<Vec<u8>, CredentialStoreError> {
        transform(input, true)
    }

    pub(super) fn unprotect(input: &[u8]) -> Result<Vec<u8>, CredentialStoreError> {
        transform(input, false)
    }

    fn transform(input: &[u8], protect: bool) -> Result<Vec<u8>, CredentialStoreError> {
        if input.len() > u32::MAX as usize {
            return Err(CredentialStoreError::TooLarge);
        }
        let input_blob = DataBlob {
            size: input.len() as u32,
            data: input.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            size: 0,
            data: ptr::null_mut(),
        };

        let succeeded = unsafe {
            if protect {
                CryptProtectData(
                    &input_blob,
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input_blob,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if succeeded == 0 || output.data.is_null() {
            return Err(CredentialStoreError::Protection);
        }
        if !protect && output.size as usize > super::MAX_CREDENTIAL_BYTES {
            unsafe { wipe(output.data, output.size as usize) };
            unsafe { windows_sys::Win32::Foundation::LocalFree(output.data.cast()) };
            return Err(CredentialStoreError::TooLarge);
        }

        let result =
            unsafe { std::slice::from_raw_parts(output.data, output.size as usize).to_vec() };
        if !protect {
            unsafe { wipe(output.data, output.size as usize) };
        }
        unsafe { windows_sys::Win32::Foundation::LocalFree(output.data.cast()) };
        Ok(result)
    }

    unsafe fn wipe(data: *mut u8, size: usize) {
        for offset in 0..size {
            unsafe { ptr::write_volatile(data.add(offset), 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temporary_file() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after Unix epoch")
            .as_nanos();
        std::env::temp_dir()
            .join(format!("kunyin-authst-{}-{stamp}", std::process::id()))
            .join("authst.bin")
    }

    #[test]
    fn dpapi_roundtrip_keeps_plaintext_out_of_the_file() {
        let path = temporary_file();
        let value = "test-authst-测试";
        save_at(&path, value).expect("DPAPI save should succeed");
        let encrypted = std::fs::read(&path).expect("ciphertext should be readable");
        assert!(!encrypted
            .windows(value.len())
            .any(|window| window == value.as_bytes()));
        assert_eq!(load_at(&path).unwrap().unwrap().as_str(), value);
        clear_at(&path).expect("credential should be removable");
        assert!(load_at(&path).unwrap().is_none());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn corrupt_ciphertext_is_rejected() {
        let path = temporary_file();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"not a DPAPI blob").unwrap();
        assert!(matches!(
            load_at(&path),
            Err(CredentialStoreError::Protection)
        ));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    #[test]
    fn unsupported_platform_never_falls_back_to_plaintext() {
        assert_eq!(
            save_authst("secret"),
            Err(CredentialStoreError::Unsupported)
        );
        assert!(matches!(
            load_authst(),
            Err(CredentialStoreError::Unsupported)
        ));
        assert_eq!(clear_authst(), Err(CredentialStoreError::Unsupported));
    }
}

#[cfg(test)]
mod validation_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn mock_auth_endpoint(body: String, status: &'static str) -> (String, thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            let header_end = loop {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
                if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break index + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .unwrap_or_default();
            while request.len() - header_end < content_length {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
            }
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            request[header_end..header_end + content_length].to_vec()
        });
        (format!("http://{address}/check"), worker)
    }

    #[test]
    fn validation_posts_authst_and_accepts_only_valid_true() {
        let (endpoint, worker) = mock_auth_endpoint(r#"{"valid":true}"#.to_string(), "200 OK");
        validate_authst_at_endpoint(&endpoint, "  secret-test  ").unwrap();
        let request_body = worker.join().unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&request_body).unwrap();
        assert_eq!(parsed["authst"], "secret-test");
    }

    #[test]
    fn validation_rejection_does_not_echo_the_credential() {
        let (endpoint, worker) =
            mock_auth_endpoint(r#"{"valid":false,"message":"secret-test denied"}"#.to_string(), "200 OK");
        let error = validate_authst_at_endpoint(&endpoint, "secret-test").unwrap_err();
        let _ = worker.join().unwrap();
        assert_eq!(error, "卡密验证失败");
        assert!(!error.contains("secret-test"));
    }

    #[test]
    fn validation_rejects_oversized_response() {
        let large = format!("{{\"valid\":true,\"padding\":\"{}\"}}", "x".repeat(MAX_VALIDATION_RESPONSE_BYTES));
        let (endpoint, worker) = mock_auth_endpoint(large, "200 OK");
        let error = validate_authst_at_endpoint(&endpoint, "secret-test").unwrap_err();
        let _ = worker.join().unwrap();
        assert_eq!(error, "卡密验证服务响应超出限制");
    }
}
