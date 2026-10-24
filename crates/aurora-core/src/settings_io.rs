//! 设置读写（R2-3）· 序列化层。
//!
//! 对齐目标：`src/main/store/settings.ts` 的 `deepMerge` + `persist` 的
//! 序列化部分（`JSON.stringify(settings, null, 2)`）。
//!
//! **本块范围：只做序列化层**（已与用户确认）。
//! 不做 `load()` 里内嵌的业务规则 —— v1→v2→v3 版本迁移链、字段删除、
//! `writeLyricMeta`→`embedLyric` 改名、11 处 `clampSetting` 钳制、
//! 干湿比例镜像回填、`irsProfileId` 有效性校验。
//! 那些是业务语义，双份实现后加 v4 要改两处，漏一处即数据损坏。
//!
//! 影子期只读约束 v2：本模块**有写路径**，但写只允许落沙箱临时文件。
//! 真实 settings.json 只读，由框架的防篡改校验兜底。

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::error::{AuroraError, Result};

/// 读取 JSON 文件为 Value。只读操作。
pub fn read_json(path: &Path) -> Result<Value> {
    let bytes = std::fs::read(path).map_err(|e| AuroraError::settings(path, e))?;
    // 剥 BOM：settings.json 由 Node 写出时不带，但外部编辑器可能加上
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str(text).map_err(AuroraError::from)
}

/// 序列化为 2 空格缩进的 JSON，对齐 `JSON.stringify(v, null, 2)`。
///
/// serde_json 的 pretty 格式与 V8 的 2 空格缩进一致（对象/数组换行、
/// `": "` 分隔）。数字文本格式可能有差异，由影子框架按语义等值判定，
/// 并单列「格式差异」供审查。
pub fn to_pretty_json(value: &Value) -> Result<String> {
    serde_json::to_string_pretty(value).map_err(AuroraError::from)
}

/// 深合并：以 base 为骨架，用 patch 覆盖，缺省项保留 base。
///
/// 严格对齐 settings.ts 的 `deepMerge`：
///   · 只有「两侧都是普通对象」才递归合并
///   · 数组视为标量整体替换（`isObject` 排除 Array）
///   · patch 为 undefined 时保留 base；JSON 里无 undefined，
///     故此处等价于「patch 缺该键则保留 base」
pub fn deep_merge(base: &Value, patch: &Value) -> Value {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            let mut out: Map<String, Value> = b.clone();
            for (k, pv) in p {
                let merged = match b.get(k) {
                    // 两侧都是对象才递归；数组与标量直接覆盖
                    Some(bv) if bv.is_object() && pv.is_object() => deep_merge(bv, pv),
                    _ => pv.clone(),
                };
                out.insert(k.clone(), merged);
            }
            Value::Object(out)
        }
        // 任一侧非对象 → patch 整体取代 base
        _ => patch.clone(),
    }
}

/// 按点分路径设置一个键，用于回环测试「改一个键」。
///
/// 例：`set_by_path(v, "player.volume", json!(0.5))`。
/// 中间缺失的层级会被创建为对象；遇到非对象中间节点则报错而非静默覆盖。
pub fn set_by_path(root: &mut Value, path: &str, new_value: Value) -> Result<()> {
    let parts: Vec<&str> = path.split('.').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return Err(AuroraError::InvalidInput("键路径为空".into()));
    }

    let mut cur = root;
    for (i, part) in parts.iter().enumerate() {
        let is_last = i + 1 == parts.len();
        if is_last {
            let Value::Object(map) = cur else {
                return Err(AuroraError::InvalidInput(format!(
                    "路径 {path} 的父级不是对象"
                )));
            };
            map.insert((*part).to_string(), new_value);
            return Ok(());
        }

        // 中间层：不存在则建空对象；存在但非对象则报错
        let Value::Object(map) = cur else {
            return Err(AuroraError::InvalidInput(format!(
                "路径 {path} 的中间节点 {part} 的父级不是对象"
            )));
        };
        cur = map
            .entry((*part).to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !cur.is_object() {
            return Err(AuroraError::InvalidInput(format!(
                "路径 {path} 的中间节点 {part} 不是对象"
            )));
        }
    }
    Ok(())
}

/// 临时文件路径：在完整文件名后**追加** `.tmp`，而不是替换扩展名。
///
/// `with_extension("tmp")` 会换掉扩展名，于是 `settings.json` 与
/// `settings.bak` 共用同一个 `settings.tmp`：两个写入者并发时互相截断，
/// 后写者 rename 走前者刚写好的内容，读者可能拿到半截 JSON。
fn temp_path_for(path: &Path) -> PathBuf {
    let Some(file_name) = path.file_name() else {
        return PathBuf::from(".tmp");
    };
    let mut name = file_name.to_os_string();
    name.push(".tmp");
    match path.parent() {
        Some(dir) => dir.join(name),
        None => PathBuf::from(name),
    }
}

/// 临时文件守卫：`write_json_atomic` 中途任何一步失败都会 `?` 提前返回，
/// 这个守卫在 drop 时把临时文件删掉，不留下 `settings.json.tmp` 这种半截文件
/// （半截 JSON 留在盘上，下次有人按名字扫到它就会当成有效数据读）。
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    /// rename 成功后调用：临时文件已经不在了，解除武装，避免误删同名的他人文件。
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 原子写：临时文件 + rename，对齐 settings.ts 的 `persist`。
///
/// **影子期约束**：调用方只允许传沙箱临时目录下的路径。
/// 这里不做路径白名单校验（那是调用方的责任），但函数本身不接触任何
/// 默认路径 —— 目标路径必须显式传入，杜绝「忘了改路径就写到真实文件」。
pub fn write_json_atomic(path: &Path, value: &Value) -> Result<()> {
    let text = to_pretty_json(value)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AuroraError::settings(dir, e))?;
    }

    let tmp = temp_path_for(path);
    // 从这里开始，任何 `?` 提前返回都会让守卫删掉临时文件
    let guard = TempFileGuard::new(tmp.clone());
    {
        use std::io::Write;
        // 先写临时文件并 fsync 再 rename：只 write 不 sync 时，掉电后 rename 可能
        // 先于数据落盘，留下「文件名对、内容空」的设置文件 —— 下次启动会把它当成
        // 合法设置读进来，比丢一次写入更难查。
        let mut file = std::fs::File::create(&tmp).map_err(|e| AuroraError::settings(&tmp, e))?;
        file.write_all(text.as_bytes())
            .map_err(|e| AuroraError::settings(&tmp, e))?;
        file.sync_all().map_err(|e| AuroraError::settings(&tmp, e))?;
    }

    std::fs::rename(&tmp, path).map_err(|e| AuroraError::settings(path, e))?;
    guard.disarm();

    // 目录项本身也要落盘，否则 rename 可能只停留在缓存里。这里尽力而为：
    // Windows 上以普通句柄打开目录会失败，那不该让一次成功的写入变成报错。
    if let Some(dir) = path.parent() {
        let dir = if dir.as_os_str().is_empty() {
            Path::new(".")
        } else {
            dir
        };
        if let Ok(handle) = std::fs::File::open(dir) {
            let _ = handle.sync_all();
        }
    }
    Ok(())
}

/// 回环测试：读 → 改一个键 → 序列化 → 读回。
///
/// 返回读回后的完整结构（JSON 字符串），供双引擎比对语义一致性。
/// `sandbox_path` 必须是沙箱临时文件路径；真实文件全程只读。
pub fn roundtrip(
    source: &Path,
    sandbox_path: &Path,
    key_path: &str,
    new_value: &str,
) -> Result<String> {
    // 1. 读真实文件（只读）
    let mut value = read_json(source)?;

    // 2. 改一个键。new_value 按 JSON 解析，解析失败则当字符串字面量
    let parsed: Value =
        serde_json::from_str(new_value).unwrap_or_else(|_| Value::String(new_value.to_string()));
    set_by_path(&mut value, key_path, parsed)?;

    // 3. 序列化并写入沙箱（绝不写 source）
    write_json_atomic(sandbox_path, &value)?;

    // 4. 读回
    let back = read_json(sandbox_path)?;
    to_pretty_json(&back)
}

/// 只读解析真实设置并回吐 pretty JSON，供「读路径」对答案。
pub fn read_settings_json(path: &Path) -> Result<String> {
    to_pretty_json(&read_json(path)?)
}

/// Parse and atomically persist a complete settings JSON document.
///
/// The Electron adapter still owns migrations and validation, but the final
/// serialization and filesystem write now share this Rust implementation with
/// the Tauri adapter.  Keeping parsing here prevents malformed payloads from
/// reaching the atomic writer while preserving the adapter's fallback path.
pub fn write_settings_json(path: &Path, json: &str) -> Result<()> {
    let value: Value = serde_json::from_str(json)?;
    write_json_atomic(path, &value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aurora-settings-io-{}-{name}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("sandbox");
        dir
    }

    #[test]
    fn temp_path_appends_tmp_and_keeps_original_extension() {
        // 追加式命名：settings.json 与 settings.bak 不能落到同一个临时文件
        assert_eq!(
            temp_path_for(Path::new("dir/settings.json")),
            PathBuf::from("dir/settings.json.tmp")
        );
        assert_ne!(
            temp_path_for(Path::new("dir/settings.json")),
            temp_path_for(Path::new("dir/settings.bak"))
        );
    }

    #[test]
    fn write_json_atomic_replaces_target_and_leaves_no_temp_file() {
        let dir = sandbox("atomic");
        let target = dir.join("settings.json");
        std::fs::write(&target, b"{\"old\":true}").expect("seed");
        write_json_atomic(&target, &json!({ "volume": 0.5 })).expect("write");

        let back = read_json(&target).expect("read back");
        assert_eq!(back["volume"], json!(0.5));
        assert!(!temp_path_for(&target).exists(), "临时文件必须被 rename 掉");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_write_never_leaves_temp_file() {
        let dir = sandbox("tmp-cleanup");
        // 目标路径是个目录 → rename 必然失败，此时临时文件已经写出来了，必须被清掉
        let target = dir.join("settings.json");
        std::fs::create_dir_all(&target).expect("target as dir");

        let error = write_json_atomic(&target, &json!({ "volume": 0.5 }))
            .expect_err("rename onto a directory must fail");
        assert!(
            error.to_string().starts_with("设置文件读写失败："),
            "got: {error}"
        );
        assert!(
            !temp_path_for(&target).exists(),
            "写入失败后不许残留临时文件"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_io_errors_are_not_reported_as_tag_parsing() {
        let missing = Path::new("no-such-dir/definitely-missing-settings.json");
        let err = read_json(missing).expect_err("read must fail");
        assert!(
            err.to_string().starts_with("设置文件读写失败："),
            "got: {err}"
        );
    }
}
