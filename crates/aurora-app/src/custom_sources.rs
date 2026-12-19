//! User-managed HTTP resolvers and bounded LX JavaScript sources.
//! This registry is independent of the Electron ZIP plugin repositories.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

pub const MAX_SOURCE_BYTES: usize = 1024 * 1024;
const MAX_SOURCES: usize = 32;
const MAX_REGISTRY_BYTES: u64 = 40 * 1024 * 1024;
const PLATFORMS: [&str; 4] = ["kg", "kw", "qq", "wy"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SourceKind {
    Http { endpoint: String },
    Lx { script: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomSource {
    pub id: String,
    pub name: String,
    pub version: String,
    pub sources: Vec<String>,
    pub enabled: bool,
    #[serde(flatten)]
    pub kind: SourceKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRegistry {
    pub schema_version: u32,
    #[serde(default)]
    pub revision: u64,
    pub active_id: Option<String>,
    pub items: Vec<CustomSource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HttpManifest {
    schema_version: u32,
    id: String,
    name: String,
    version: String,
    endpoint: String,
    sources: Vec<String>,
}

impl SourceRegistry {
    pub fn empty() -> Self {
        Self {
            schema_version: 1,
            ..Self::default()
        }
    }

    pub fn default_path() -> Result<PathBuf, String> {
        std::env::var_os("LOCALAPPDATA")
            .filter(|p| !p.is_empty())
            .map(|p| PathBuf::from(p).join("KunyinNeo").join("sources.json"))
            .ok_or_else(|| "无法定位本地应用数据目录，音源设置未读取".to_string())
    }

    pub fn load_default() -> Result<Self, String> {
        Self::load(&Self::default_path()?)
    }

    pub fn load(path: &Path) -> Result<Self, String> {
        let mut file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Self::empty()),
            Err(_) => return Err("无法读取音源设置，请检查文件权限".to_string()),
        };
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(MAX_REGISTRY_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "读取音源设置失败".to_string())?;
        if bytes.len() as u64 > MAX_REGISTRY_BYTES {
            return Err("音源设置文件过大".to_string());
        }
        let registry: Self = serde_json::from_slice(&bytes)
            .map_err(|_| "音源设置已损坏；请备份 sources.json 后修复，未自动重置".to_string())?;
        registry.validate()?;
        Ok(registry)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 || self.items.len() > MAX_SOURCES {
            return Err("音源设置版本不支持或音源数量超过 32 个".to_string());
        }
        let mut ids = std::collections::HashSet::new();
        for source in &self.items {
            validate_source(source)?;
            if !ids.insert(&source.id) {
                return Err("音源设置含重复 ID".to_string());
            }
        }
        if let Some(id) = &self.active_id {
            if !self.items.iter().any(|s| &s.id == id && s.enabled) {
                return Err("当前音源不存在或已停用，请在音源管理中重新选择".to_string());
            }
        }
        Ok(())
    }

    /// Write first, then replace. Failed validation or persistence leaves the old file intact.
    pub fn save(&mut self, path: &Path) -> Result<(), String> {
        self.validate()?;
        let parent = path
            .parent()
            .ok_or_else(|| "音源设置路径无效".to_string())?;
        fs::create_dir_all(parent).map_err(|_| "无法创建音源数据目录".to_string())?;
        let mut lock_options = OpenOptions::new();
        lock_options
            .read(true)
            .write(true)
            .create(true)
            .truncate(false);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            lock_options.share_mode(0);
        }
        let _lock = lock_options
            .open(parent.join("sources.lock"))
            .map_err(|_| "另一个音源窗口正在保存，请稍后重试".to_string())?;
        let latest = Self::load(path)?;
        if latest.revision != self.revision {
            return Err("音源设置已在另一个窗口更新，请关闭并重新打开音源管理后重试".to_string());
        }
        let mut next = self.clone();
        next.revision = self
            .revision
            .checked_add(1)
            .ok_or("音源设置版本计数超出范围")?;
        let bytes =
            serde_json::to_vec_pretty(&next).map_err(|_| "音源设置无法序列化".to_string())?;
        if bytes.len() as u64 > MAX_REGISTRY_BYTES {
            return Err("音源设置总大小超过 40 MiB，请先移除不用的音源".into());
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temporary = parent.join(format!(".sources-{}-{nonce}.tmp", std::process::id()));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)
                .map_err(|_| "无法创建音源设置临时文件".to_string())?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|_| "保存音源设置失败".to_string())?;
            drop(file);
            fs::rename(&temporary, path).map_err(|_| "替换音源设置失败，原设置已保留".to_string())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        if result.is_ok() {
            self.revision = next.revision;
        }
        result
    }

    pub fn import_path(&mut self, path: &Path) -> Result<String, String> {
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(extension.as_str(), "js" | "json") {
            return Err("请选择 LX .js 脚本或 HTTP 音源 .json 文件".to_string());
        }
        let file = File::open(path).map_err(|_| "无法打开音源文件".to_string())?;
        let mut bytes = Vec::new();
        file.take(MAX_SOURCE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "读取音源文件失败".to_string())?;
        self.import_bytes(&bytes, extension == "js")
    }

    pub fn import_bytes(&mut self, bytes: &[u8], is_script: bool) -> Result<String, String> {
        if bytes.len() > MAX_SOURCE_BYTES {
            return Err("音源文件不能超过 1 MiB".to_string());
        }
        let text = std::str::from_utf8(bytes)
            .map_err(|_| "音源文件必须是 UTF-8 编码".to_string())?
            .trim_start_matches('\u{feff}');
        let source = if is_script {
            let info = crate::lx_source::inspect_script(text)?;
            CustomSource {
                id: format!("lx-{}", short_digest(text.as_bytes())),
                name: info.name,
                version: if info.version.trim().is_empty() {
                    "未标注".to_string()
                } else {
                    info.version
                },
                sources: info.sources,
                enabled: false,
                kind: SourceKind::Lx {
                    script: text.to_string(),
                },
            }
        } else {
            let manifest: HttpManifest = serde_json::from_str(text)
                .map_err(|_| "HTTP 音源 JSON 无效，请核对 schemaVersion/id/name/version/endpoint/sources 字段".to_string())?;
            if manifest.schema_version != 1 {
                return Err("仅支持 schemaVersion: 1 的 HTTP 音源".to_string());
            }
            CustomSource {
                id: manifest.id,
                name: manifest.name,
                version: manifest.version,
                sources: manifest.sources,
                enabled: false,
                kind: SourceKind::Http {
                    endpoint: manifest.endpoint,
                },
            }
        };
        validate_source(&source)?;
        if self.items.iter().any(|s| s.id == source.id) {
            return Err("该音源 ID 已存在；请先移除旧版再导入".to_string());
        }
        if self.items.len() >= MAX_SOURCES {
            return Err("最多保存 32 个音源，请先移除不用的音源".to_string());
        }
        let id = source.id.clone();
        self.items.push(source);
        Ok(id)
    }

    pub fn add_http(&mut self, name: &str, endpoint: &str) -> Result<String, String> {
        let endpoint = endpoint.trim();
        let manifest = json!({"schemaVersion":1,"id":format!("http-{}",short_digest(endpoint.as_bytes())),
            "name":name.trim(),"version":"1.0.0","endpoint":endpoint,"sources":PLATFORMS});
        self.import_bytes(manifest.to_string().as_bytes(), false)
    }

    pub fn activate(&mut self, id: &str) -> Result<(), String> {
        let source = self
            .items
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or_else(|| "请选择一个音源".to_string())?;
        source.enabled = true;
        self.active_id = Some(id.to_string());
        Ok(())
    }

    pub fn disable(&mut self, id: &str) -> Result<(), String> {
        let source = self
            .items
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or_else(|| "请选择一个音源".to_string())?;
        source.enabled = false;
        if self.active_id.as_deref() == Some(id) {
            self.active_id = None;
        }
        Ok(())
    }

    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        if !self.items.iter().any(|s| s.id == id) {
            return Err("请选择一个音源".to_string());
        }
        self.items.retain(|s| s.id != id);
        if self.active_id.as_deref() == Some(id) {
            self.active_id = None;
        }
        Ok(())
    }

    pub fn active_for(&self, platform: &str) -> Result<Option<&CustomSource>, String> {
        let Some(id) = &self.active_id else {
            return Ok(None);
        };
        let source = self
            .items
            .iter()
            .find(|s| &s.id == id && s.enabled)
            .ok_or_else(|| "当前音源设置无效，请重新选择".to_string())?;
        if !source.sources.iter().any(|s| s == platform) {
            return Err(format!(
                "音源「{}」不支持 {platform}；请切换音源或使用内建音源",
                source.name
            ));
        }
        Ok(Some(source))
    }
}

fn short_digest(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes).as_ref()[..12]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Translate the native search DTO to the common LX musicInfo field names.
/// Fields unavailable in the provider response are left absent rather than invented.
pub fn lx_music_info(track: &impl Serialize, platform: &str) -> Value {
    let mut value = serde_json::to_value(track).unwrap_or_else(|_| json!({}));
    if let Some(object) = value.as_object_mut() {
        for (to, from) in [
            ("name", "title"),
            ("singer", "artist"),
            ("albumName", "album"),
            ("songmid", "id"),
            ("musicId", "id"),
            ("strMediaMid", "mediaMid"),
        ] {
            if let Some(item) = object.get(from).cloned() {
                object.insert(to.into(), item);
            }
        }
        object.insert(
            "source".into(),
            json!(if platform == "qq" { "tx" } else { platform }),
        );
    }
    value
}

pub(crate) fn validate_endpoint(endpoint: &str) -> Result<Url, String> {
    if endpoint.len() > 4096 || endpoint.chars().any(char::is_control) {
        return Err("音源接口过长或含控制字符".to_string());
    }
    let url = Url::parse(endpoint).map_err(|_| "音源接口必须是完整 HTTPS 地址".to_string())?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("音源接口仅允许 HTTPS，不能包含内嵌账号密码或片段".to_string());
    }
    Ok(url)
}

fn validate_source(source: &CustomSource) -> Result<(), String> {
    if source.id.is_empty()
        || source.id.len() > 80
        || !source
            .id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("音源 ID 需为 1–80 位字母、数字、横线或下划线".to_string());
    }
    if source.name.trim().is_empty()
        || source.name.chars().count() > 80
        || source.name.chars().any(char::is_control)
        || source.version.is_empty()
        || source.version.len() > 40
        || source.version.chars().any(char::is_control)
    {
        return Err("音源名称或版本无效（名称最多 80 字，版本最多 40 字节）".to_string());
    }
    if source.sources.is_empty()
        || source.sources.len() > 4
        || source
            .sources
            .iter()
            .any(|s| !PLATFORMS.contains(&s.as_str()))
        || source
            .sources
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != source.sources.len()
    {
        return Err("音源 sources 必须从 kg/kw/qq/wy 中选择，且至少支持一个平台".to_string());
    }
    match &source.kind {
        SourceKind::Http { endpoint } => {
            validate_endpoint(endpoint)?;
        }
        SourceKind::Lx { script }
            if script.len() > MAX_SOURCE_BYTES || script.trim().is_empty() =>
        {
            return Err("LX 脚本为空或超过 1 MiB".to_string());
        }
        _ => {}
    }
    Ok(())
}

/// Called on playback workers. The built-in closure is lazy: custom sources never read authst.
pub fn resolve_preferred_url(
    platform: &str,
    music_info: &Value,
    quality: &str,
    built_in: impl FnOnce() -> Result<crate::remote_audio::ResolvedRemoteUrl, String>,
) -> Result<crate::remote_audio::ResolvedRemoteUrl, String> {
    let registry = SourceRegistry::load_default()?;
    resolve_with_registry(&registry, platform, music_info, quality, built_in)
}

fn resolve_with_registry(
    registry: &SourceRegistry,
    platform: &str,
    music_info: &Value,
    quality: &str,
    built_in: impl FnOnce() -> Result<crate::remote_audio::ResolvedRemoteUrl, String>,
) -> Result<crate::remote_audio::ResolvedRemoteUrl, String> {
    let Some(source) = registry.active_for(platform)? else {
        return built_in();
    };
    let label = match platform {
        "kg" => "酷狗",
        "kw" => "酷我",
        "qq" => "QQ音乐",
        "wy" => "网易云",
        _ => return Err("不支持的平台".into()),
    };
    let result = match &source.kind {
        SourceKind::Http { endpoint } => {
            let music_id = music_info
                .get("hash")
                .filter(|_| platform == "kg")
                .or_else(|| music_info.get("id"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            crate::remote_audio::resolve_custom_http_url(
                endpoint, platform, music_id, quality, label,
            )
        }
        SourceKind::Lx { script } => {
            crate::lx_source::resolve_script(script, platform, music_info, quality)
                .and_then(|url| crate::remote_audio::resolved_custom_url(&url, quality, label))
        }
    };
    result.map_err(|error| format!("音源「{}」：{error}", source.name))
}

/// Import links are fetched explicitly; no auto-updates and no imported script runs on the UI thread.
pub fn fetch_source_file(address: &str) -> Result<(Vec<u8>, bool), String> {
    let url = validate_endpoint(address.trim())?;
    let is_script = match Path::new(url.path()).extension().and_then(|s| s.to_str()) {
        Some("js") => true,
        Some("json") => false,
        _ => return Err("导入链接必须指向 .js 或 .json 文件".to_string()),
    };
    let response = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(12))
        .build()
        .get(url.as_str())
        .call()
        .map_err(|_| "音源文件下载失败（仅支持 HTTPS 直链，不跟随重定向）".to_string())?;
    if response.status() != 200 {
        return Err("音源文件下载未返回 HTTP 200".to_string());
    }
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_SOURCE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取音源文件失败".to_string())?;
    if bytes.len() > MAX_SOURCE_BYTES {
        return Err("音源文件不能超过 1 MiB".to_string());
    }
    Ok((bytes, is_script))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> Value {
        json!({"schemaVersion":1,"id":"fixture","name":"测试源","version":"1.0","endpoint":"https://example.com/resolve","sources":["kw","kg"]})
    }
    fn registry() -> SourceRegistry {
        let mut r = SourceRegistry::empty();
        r.import_bytes(manifest().to_string().as_bytes(), false)
            .unwrap();
        r
    }
    fn temp_path() -> PathBuf {
        std::env::temp_dir()
            .join(format!(
                "kunyin-sources-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
            .join("sources.json")
    }

    #[test]
    fn m95_http_import_is_inactive_until_selected_and_persists() {
        let path = temp_path();
        let mut r = registry();
        assert_eq!(r.active_id, None);
        assert!(!r.items[0].enabled);
        r.activate("fixture").unwrap();
        r.save(&path).unwrap();
        assert_eq!(SourceRegistry::load(&path).unwrap(), r);
        r.disable("fixture").unwrap();
        r.save(&path).unwrap();
        assert_eq!(SourceRegistry::load(&path).unwrap().active_id, None);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn m95_import_validation_is_atomic() {
        let mut r = registry();
        let old = r.clone();
        assert!(r
            .import_bytes(manifest().to_string().as_bytes(), false)
            .is_err());
        for (key, value) in [
            ("schemaVersion", json!(2)),
            ("endpoint", json!("http://example.com")),
            ("sources", json!(["tx"])),
            ("id", json!("../bad")),
            ("name", json!("")),
        ] {
            let mut m = manifest();
            m[key] = value;
            assert!(r.import_bytes(m.to_string().as_bytes(), false).is_err());
            assert_eq!(r, old);
        }
        assert!(r
            .import_bytes(&vec![b'a'; MAX_SOURCE_BYTES + 1], true)
            .is_err());
        assert!(r.import_bytes(b"{broken}", false).is_err());
        assert!(r.import_bytes(&[255, 254], true).is_err());
    }

    #[test]
    fn m95_selection_disable_remove_and_platform_boundary() {
        let mut r = registry();
        r.activate("fixture").unwrap();
        assert!(r.active_for("qq").is_err());
        assert!(r.active_for("kg").unwrap().is_some());
        r.remove("fixture").unwrap();
        assert_eq!(r.active_id, None);
        assert!(r.items.is_empty());
        assert!(r.active_for("kg").unwrap().is_none());
        assert!(r.activate("missing").is_err());
    }

    #[test]
    fn m95_invalid_registry_does_not_silently_reset() {
        let path = temp_path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{broken}").unwrap();
        assert!(SourceRegistry::load(&path).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{broken}");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn m95_stale_registry_cannot_overwrite_newer_settings() {
        let path = temp_path();
        let mut first = registry();
        let mut stale = first.clone();
        first.activate("fixture").unwrap();
        first.save(&path).unwrap();
        stale.remove("fixture").unwrap();
        assert!(stale.save(&path).unwrap_err().contains("另一个窗口"));
        assert_eq!(SourceRegistry::load(&path).unwrap(), first);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn m95_lx_import_routes_to_real_script_without_builtin_credentials() {
        let script = r#"/** @name Fixture LX
         * @version 1.0 */
        lx.on(lx.EVENT_NAMES.request, ({source,action,info}) => { if(source!=='kw'||action!=='musicUrl'||info.musicInfo.id!=='123') throw Error('bad mapping'); return Promise.resolve('https://example.com/'+info.type+'.mp3'); });
        lx.send(lx.EVENT_NAMES.inited,{status:true,sources:{kw:{type:'music',actions:['musicUrl'],qualitys:['128k']}}});"#;
        let mut r = SourceRegistry::empty();
        let id = r.import_bytes(script.as_bytes(), true).unwrap();
        r.activate(&id).unwrap();
        let result = resolve_with_registry(&r, "kw", &json!({"id":"123"}), "128k", || {
            panic!("custom source must never read builtin credential")
        })
        .unwrap();
        assert_eq!(result.url.as_str(), "https://example.com/128k.mp3");
    }
}
