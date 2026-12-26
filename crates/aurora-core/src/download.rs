//! Bounded, streaming download commit protocol.
//!
//! The host owns HTTP (and therefore Electron proxy/auth semantics). This
//! module owns the byte protocol: bounded writes, SHA-256, cancellation
//! cleanup, and the final temporary-file commit.

use std::fs::{remove_file, rename, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{AuroraError, Result};

const DEFAULT_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 备份文件名：在原名后**追加** `.bak`（`with_extension` 是替换扩展名，会把
/// `a.mp3` 和 `a.flac` 变成同一个 `a.bak`），再拼一个进程内自增序号。
///
/// 序号是必需的：两个会话同时提交同名目标时，固定 `.bak` 会互相覆盖，
/// 一方回滚就可能把另一方正在用的备份改走。
fn backup_path_for(final_path: &Path) -> PathBuf {
    static BACKUP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = BACKUP_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = final_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "download".to_string());
    final_path.with_file_name(format!("{name}.{seq}.bak"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub written_bytes: u64,
    pub max_bytes: u64,
    pub sha256: Option<String>,
}

/// A single bounded temporary-file transaction.
pub struct DownloadSession {
    temp_path: PathBuf,
    final_path: PathBuf,
    max_bytes: u64,
    written_bytes: u64,
    hasher: Sha256,
    file: File,
}

impl DownloadSession {
    pub fn create(temp_path: &Path, final_path: &Path, max_bytes: u64) -> Result<Self> {
        if temp_path.as_os_str().is_empty() || final_path.as_os_str().is_empty() {
            return Err(AuroraError::InvalidInput("下载路径不能为空".into()));
        }
        let max_bytes = if max_bytes == 0 {
            DEFAULT_MAX_BYTES
        } else {
            max_bytes
        };
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(temp_path)
            .map_err(|error| AuroraError::download(temp_path, error))?;
        Ok(Self {
            temp_path: temp_path.to_path_buf(),
            final_path: final_path.to_path_buf(),
            max_bytes,
            written_bytes: 0,
            hasher: Sha256::new(),
            file,
        })
    }

    pub fn write_chunk(&mut self, chunk: &[u8]) -> Result<DownloadProgress> {
        let chunk_len = u64::try_from(chunk.len())
            .map_err(|_| AuroraError::InvalidInput("下载块过大".into()))?;
        let next = self
            .written_bytes
            .checked_add(chunk_len)
            .ok_or_else(|| AuroraError::InvalidInput("下载大小溢出".into()))?;
        if next > self.max_bytes {
            return Err(AuroraError::InvalidInput(format!(
                "响应体超过上限 {} bytes",
                self.max_bytes
            )));
        }
        self.file
            .write_all(chunk)
            .map_err(|error| AuroraError::download(&self.temp_path, error))?;
        self.hasher.update(chunk);
        self.written_bytes = next;
        Ok(self.progress(false))
    }

    /// 提交临时文件。
    ///
    /// **任何时刻磁盘上都必须有一个完整可用的文件**：先把已存在的目标改名为备份，
    /// 再把临时文件改名成目标，最后删备份。旧实现是「先删目标、再改名」，两步之间
    /// 磁盘上既没有旧文件也没有新文件，此时崩溃/断电 = 用户既有音频永久丢失。
    pub fn commit(mut self) -> Result<DownloadProgress> {
        if let Err(error) = self.file.flush().and_then(|_| self.file.sync_all()) {
            drop(self.file);
            let _ = remove_file(&self.temp_path);
            return Err(AuroraError::download(&self.temp_path, error));
        }
        let progress = self.progress(true);
        drop(self.file);

        // 1) 目标已存在 → 先挪成备份，让「旧文件」和「新文件」在任意时刻都至少有一个在位
        let backup_path = backup_path_for(&self.final_path);
        let had_existing = self.final_path.exists();
        if had_existing {
            if let Err(error) = rename(&self.final_path, &backup_path) {
                let _ = remove_file(&self.temp_path);
                return Err(AuroraError::download(&self.final_path, error));
            }
        }

        // 2) 临时文件改名成目标（Windows 上 rename 本身就覆盖已存在文件，无需先删）
        if let Err(error) = rename(&self.temp_path, &self.final_path) {
            // 回滚：把备份改回原名。回滚失败时两个错误都要带出去，
            // 并明确指出备份还在哪 —— 用户的数据就在那个文件里，绝不能被吞掉。
            let rollback = if had_existing {
                Some((rename(&backup_path, &self.final_path), backup_path.clone()))
            } else {
                None
            };
            let temp_note = match remove_file(&self.temp_path) {
                Ok(()) => String::new(),
                Err(cleanup) => format!("；临时文件也未能清理：{cleanup}"),
            };
            return Err(AuroraError::download(
                &self.final_path,
                match rollback {
                    Some((Ok(()), _)) => {
                        format!("提交失败：{error}；原文件已回滚{temp_note}")
                    }
                    Some((Err(rollback_error), backup)) => format!(
                        "提交失败：{error}；回滚也失败：{rollback_error}；原文件仍保存在备份 {}{temp_note}",
                        backup.display()
                    ),
                    None => format!("提交失败：{error}{temp_note}"),
                },
            ));
        }

        // 3) 清理备份。这里失败不影响结果：目标文件已经就位，留一个 .bak 只是脏文件，
        //    比「为了删备份把已成功的下载判成失败」划算得多，故只忽略错误。
        if had_existing {
            let _ = remove_file(&backup_path);
        }
        Ok(progress)
    }

    pub fn abort(self) -> Result<()> {
        drop(self.file);
        if self.temp_path.exists() {
            remove_file(&self.temp_path)
                .map_err(|error| AuroraError::download(&self.temp_path, error))?;
        }
        Ok(())
    }

    fn progress(&self, complete: bool) -> DownloadProgress {
        DownloadProgress {
            written_bytes: self.written_bytes,
            max_bytes: self.max_bytes,
            sha256: complete.then(|| format!("{:x}", self.hasher.clone().finalize())),
        }
    }
}

/// Sniffs real container audio extension from raw header bytes (.ogg, .flac, .mp3).
pub fn sniff_audio_extension_bytes(header: &[u8]) -> Option<&'static str> {
    if header.len() < 4 {
        return None;
    }
    if &header[0..4] == b"OggS" {
        return Some(".ogg");
    }
    if &header[0..4] == b"fLaC" {
        return Some(".flac");
    }
    // 这里只区分 ogg / flac / mp3。ADTS AAC 的同步字同样是 0xFF 0xE?，会被当成
    // mp3 —— 可以接受，因为容器扩展名只是兜底：调用方在拿到真实扩展名之前已经
    // 按音源给的格式选过一次，这里只用来纠正明显错的容器。
    if &header[0..3] == b"ID3" || (header[0] == 0xff && (header[1] & 0xe0) == 0xe0) {
        return Some(".mp3");
    }
    None
}

/// Sniffs real container audio extension by reading the first 12 bytes of a file.
///
/// 打不开（不存在 / 无权限 / 被占用）就是「没有结果」，调用方按未知扩展名处理即可：
/// 嗅探本身是尽力而为的兜底，签名保持 `Option` 而不改成 `Result`，
/// 免得把「读不到头 12 字节」升级成整个下载失败。
pub fn sniff_audio_extension_file(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut header = [0u8; 12];
    let n = file.read(&mut header).ok()?;
    sniff_audio_extension_bytes(&header[..n]).map(|ext| ext.to_string())
}

/// 判定一段文件头是否是可识别的音频容器。
///
/// 必须与 TS 侧 `src/main/crypto/mflac.ts:273-279` 的 `looksLikeAudio` 等价：
/// 错误 ekey 也能「解密成功」——流密码只是把字节搅乱，不会报错；不校验就覆盖原文件，
/// 用户下载的原始密文将永久不可恢复。
pub fn looks_like_audio_head(head: &[u8]) -> bool {
    if head.len() < 4 {
        return false;
    }
    if &head[0..4] == b"fLaC" || &head[0..4] == b"OggS" || &head[0..4] == b"RIFF" {
        return true;
    }
    if &head[0..3] == b"ID3" {
        return true;
    }
    // MPEG 音频帧同步字：0xFF + 高 3 位全 1（覆盖 FF FB / FF F3 / FF F2 等层与版本组合）
    head[0] == 0xff && (head[1] & 0xe0) == 0xe0
}

/// 临时文件名：在原名后**追加** `.tmp-<pid>-<seq>`。
///
/// 追加而不是 `with_extension`：`a.mp3` 与 `a.flac` 用替换扩展名会撞同一个临时名。
/// 带 pid 与进程内自增序号，是为了让并发进程、并发调用各写各的文件 ——
/// 撞名时一方 rename 之后另一方还在往同一个文件里写。
fn temp_path_for(final_path: &Path) -> PathBuf {
    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut name = final_path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| std::ffi::OsString::from("audio"));
    name.push(format!(".tmp-{}-{seq}", std::process::id()));
    final_path.with_file_name(name)
}

/// 失败路径上删掉临时文件。用 `Drop` 而不是逐处 `remove_file`，
/// 是为了让 `?` 提前返回时也一定清掉，不留垃圾文件。
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = remove_file(&self.path);
        }
    }
}

/// 用「写同目录临时文件 → 校验 → rename 覆盖」整体替换 `final_path`。
///
/// `write` 负责把完整内容写进临时文件，`validate` 在 rename 之前检查临时文件。
/// 任一步失败都会删掉临时文件并原样保留 `final_path`。
/// 直接打开原文件原地改写没有回滚点：中途失败或进程被杀之后，用户手里只剩半个文件，
/// 而原密文已经不可恢复。
pub fn replace_file_atomically<W, V>(final_path: &Path, write: W, validate: V) -> Result<()>
where
    W: FnOnce(&mut File) -> Result<()>,
    V: FnOnce(&Path) -> Result<()>,
{
    let temp_path = temp_path_for(final_path);
    let guard = TempFileGuard::new(temp_path.clone());
    {
        let mut file = File::create(&temp_path).map_err(|error| {
            AuroraError::download(final_path, format!("创建临时文件失败：{error}"))
        })?;
        write(&mut file)?;
        // 只 write 不 sync：rename 成功后掉电，留下的是「名字对、内容空」的文件。
        file.sync_all().map_err(|error| {
            AuroraError::download(final_path, format!("刷新临时文件失败：{error}"))
        })?;
    }
    validate(&temp_path)?;
    // Windows 上 rename 覆盖已存在文件是成功的（ReplaceFile 语义），与 TS 侧
    // `src/main/crypto/mflac.ts` 的「先写临时文件再 rename」一致。
    rename(&temp_path, final_path)
        .map_err(|error| AuroraError::download(final_path, format!("替换目标文件失败：{error}")))?;
    guard.disarm();
    Ok(())
}

/// Parses FLAC sample rate and bit depth from STREAMINFO block (42 bytes).
/// Formats as `[bitsPerSample]Bit-[kHz]kHz`, e.g. `[16Bit-44.1kHz]`, `[24Bit-96kHz]`.
///
/// 必须校验元数据块头 `buf[4..8]`：FLAC 规范要求 STREAMINFO 是第一个元数据块，
/// 块头为「1 bit 末块标志 + 7 bit 类型(=0)」加 24 bit 长度(=34)。不校验的话，
/// 任何以 `fLaC` 开头、偏移 18..21 恰好有值的载荷都会被当成采样率读出来。
///
/// 块头校验必须与 TS 兜底实现 `src/main/modules/download/manager.ts` 的
/// `flacQualityTag` 保持一致，否则原生可用与否会给出不同的音质标签。
pub fn parse_flac_streaminfo_tag_bytes(buf: &[u8]) -> Option<String> {
    if buf.len() < 42 || &buf[0..4] != b"fLaC" {
        return None;
    }
    // 末块标志位（0x80）可有可无，类型必须是 0（STREAMINFO），长度必须是 34
    if buf[4] & 0x7f != 0 || u32::from_be_bytes([0, buf[5], buf[6], buf[7]]) != 34 {
        return None;
    }
    let sample_rate =
        (((buf[18] as u32) << 12) | ((buf[19] as u32) << 4) | ((buf[20] as u32) >> 4)) & 0xfffff;
    let bits_per_sample = (((buf[20] & 0x01) << 4) | (buf[21] >> 4)) + 1;
    if sample_rate == 0 {
        return None;
    }
    let khz = (sample_rate as f64) / 1000.0;
    let khz_formatted = format!("{:.1}", khz);
    let khz_str = khz_formatted.strip_suffix(".0").unwrap_or(&khz_formatted);
    Some(format!("[{}Bit-{}kHz]", bits_per_sample, khz_str))
}

/// Parses FLAC sample rate and bit depth tag directly from file header.
pub fn parse_flac_streaminfo_tag_file(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut buf = [0u8; 42];
    let n = file.read(&mut buf).ok()?;
    if n < 42 {
        return None;
    }
    parse_flac_streaminfo_tag_bytes(&buf)
}

/// Normalizes song title for alternative download source matching.
/// Removes spaces, punctuation, brackets, quotes and converts to lowercase.
///
/// 字符集必须与 TS 兜底实现 `src/main/native/bridge.ts` 的
/// `nativeDownloadNormalizeTitle` 正则**完全一致**：原生可用与否决定走哪一份，
/// 两边差一个字符就会出现「装了原生匹配得到、没装匹配不到」。
/// 斜杠必须剔除：歌名里的 `/` 会被当成路径分隔符，落盘时直接跑到别的目录去。
pub fn normalize_download_title(s: &str) -> String {
    let chars_to_remove = " ()（）【】—-—_·,.，。'\"?!:：;；/\\";
    s.to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !chars_to_remove.contains(*c))
        .collect()
}

/// Searches candidate list for first match with normalized title matching target_title.
pub fn select_alternative_candidate(target_title: &str, candidates_json: &str) -> Option<String> {
    let target = normalize_download_title(target_title);
    if target.is_empty() {
        return None;
    }
    let list: Vec<serde_json::Value> = serde_json::from_str(candidates_json).ok()?;
    for item in list {
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if normalize_download_title(title) == target {
            // 这里只把已解析出来的 Value 再序列化回字符串交给 TS，失败只可能是
            // 该 Value 本身不可序列化（例如含非字符串键的对象），而 candidates_json
            // 是 serde_json 解析出来的，必然可再序列化 —— 所以 .ok() 不会静默吞掉真实故障。
            return serde_json::to_string(&item).ok();
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn paths(label: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let root =
            std::env::temp_dir().join(format!("aurora-download-{label}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("temp root");
        (root.join("part.tmp"), root.join("done.bin"))
    }

    #[test]
    fn bounded_commit_hashes_without_buffering() {
        let (temp, final_path) = paths("commit");
        let mut session = DownloadSession::create(&temp, &final_path, 16).expect("create");
        session.write_chunk(b"abc").expect("chunk");
        let progress = session.commit().expect("commit");
        assert_eq!(progress.written_bytes, 3);
        assert_eq!(
            progress.sha256.as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(fs::read(final_path).expect("read"), b"abc");
    }

    #[test]
    fn limit_failure_and_abort_remove_temp_file() {
        let (temp, final_path) = paths("abort");
        let mut session = DownloadSession::create(&temp, &final_path, 2).expect("create");
        assert!(session.write_chunk(b"123").is_err());
        session.abort().expect("abort");
        assert!(!temp.exists());
        assert!(!final_path.exists());
    }

    #[test]
    fn test_sniff_audio_extension_bytes() {
        assert_eq!(sniff_audio_extension_bytes(b"OggS\x00\x02"), Some(".ogg"));
        assert_eq!(sniff_audio_extension_bytes(b"fLaC\x00\x00"), Some(".flac"));
        assert_eq!(sniff_audio_extension_bytes(b"ID3\x03\x00"), Some(".mp3"));
        assert_eq!(
            sniff_audio_extension_bytes(&[0xff, 0xfb, 0x90, 0x64]),
            Some(".mp3")
        );
        assert_eq!(sniff_audio_extension_bytes(b"RIFF\x00\x00"), None);
    }

    #[test]
    fn test_parse_flac_streaminfo_tag_bytes() {
        // Construct a synthetic 42-byte FLAC header:
        // magic: "fLaC" (4 bytes)
        // block header: 4 bytes (8..18 is block body)
        // offset 18: sample rate 44100 (0x0AC44) and bits per sample 16 (15 + 1)
        // 44100 = 0b0000 1010 1100 0100 0100 (20 bits)
        // b[18] = 0x0a (upper 8 bits: 0000 1010)
        // b[19] = 0xc4 (mid 8 bits: 1100 0100)
        // b[20] = 0x40 | ((16 - 1) << 4)...
        let mut buf = [0u8; 42];
        buf[0..4].copy_from_slice(b"fLaC");
        // 元数据块头：末块标志 0x00 | 类型 0（STREAMINFO），长度 34
        buf[4] = 0x00;
        buf[5..8].copy_from_slice(&[0x00, 0x00, 0x22]);
        // sample_rate = 44100 (0xAC44):
        // high 8 bits = (44100 >> 12) = 10 (0x0A)
        // mid 8 bits = (44100 >> 4) & 0xff = 196 (0xC4)
        // low 4 bits = 44100 & 0x0f = 4 (0x04)
        // bits_per_sample = 16 -> (16 - 1) = 15 = 0x0F (5 bits: 1 bit in b[20], 4 bits in b[21])
        buf[18] = 10;
        buf[19] = 196;
        buf[20] = 4 << 4; // low 4 bits of sample rate, high bit of bits_per_sample (0)
        buf[21] = 0xF0; // lower 4 bits of bits_per_sample = 0x0F (so bits_per_sample = 16)
        let tag = parse_flac_streaminfo_tag_bytes(&buf);
        assert_eq!(tag.as_deref(), Some("[16Bit-44.1kHz]"));
    }

    #[test]
    fn commit_replaces_existing_file_without_losing_or_leaving_backup() {
        let (temp, final_path) = paths("overwrite");
        fs::write(&final_path, b"OLD").expect("seed existing file");
        let mut session = DownloadSession::create(&temp, &final_path, 16).expect("create");
        session.write_chunk(b"NEW").expect("chunk");
        session.commit().expect("commit");

        assert_eq!(fs::read(&final_path).expect("read final"), b"NEW");
        assert!(!temp.exists(), "临时文件提交后必须消失");
        let leftovers: Vec<String> = fs::read_dir(final_path.parent().expect("parent"))
            .expect("read dir")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".bak"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "提交成功后不应残留备份：{leftovers:?}"
        );
    }

    #[test]
    fn backup_path_appends_bak_and_stays_unique() {
        let final_path = std::path::Path::new("dir/song.mp3");
        let first = backup_path_for(final_path);
        let second = backup_path_for(final_path);
        // 追加语义：原名与扩展名都要留着，否则 a.mp3 / a.flac 会撞同一个备份名
        assert!(first.to_string_lossy().contains("song.mp3."));
        assert!(first.to_string_lossy().ends_with(".bak"));
        assert_ne!(first, second, "并发提交同名目标时备份名不能相同");
    }

    #[test]
    fn flac_tag_requires_valid_streaminfo_block_header() {
        let mut buf = [0u8; 42];
        buf[0..4].copy_from_slice(b"fLaC");
        buf[18] = 10;
        buf[19] = 196;
        buf[20] = 4 << 4;
        buf[21] = 0xF0;
        // 块头全 0：长度字段为 0，不是 STREAMINFO 的 34 → 拒绝
        assert_eq!(parse_flac_streaminfo_tag_bytes(&buf), None);
        // 类型不是 0（这里当成 PADDING=1）→ 拒绝
        buf[4] = 0x01;
        buf[5..8].copy_from_slice(&[0x00, 0x00, 0x22]);
        assert_eq!(parse_flac_streaminfo_tag_bytes(&buf), None);
        // 长度不是 34 → 拒绝
        buf[4] = 0x00;
        buf[5..8].copy_from_slice(&[0x00, 0x00, 0x23]);
        assert_eq!(parse_flac_streaminfo_tag_bytes(&buf), None);
        // 末块标志 0x80 可接受，类型 0 + 长度 34 → 通过
        buf[4] = 0x80;
        buf[5..8].copy_from_slice(&[0x00, 0x00, 0x22]);
        assert_eq!(
            parse_flac_streaminfo_tag_bytes(&buf).as_deref(),
            Some("[16Bit-44.1kHz]")
        );
    }

    #[test]
    fn normalize_download_title_strips_path_separators() {
        // 歌名里的斜杠必须剔除，否则落盘时会跑到别的目录去
        assert_eq!(normalize_download_title("A/B\\C"), "abc");
        assert_eq!(
            normalize_download_title("七里香 (Live) - 周杰伦"),
            "七里香live周杰伦"
        );
    }

    #[test]
    fn download_and_settings_errors_never_report_tag_parsing() {
        assert_eq!(
            AuroraError::download("/tmp/a.mp3", "磁盘已满").to_string(),
            "下载失败：/tmp/a.mp3（磁盘已满）"
        );
        assert_eq!(
            AuroraError::settings("/tmp/settings.json", "拒绝访问").to_string(),
            "设置文件读写失败：/tmp/settings.json（拒绝访问）"
        );
        assert_eq!(
            AuroraError::encoding("/tmp/a.lrc", "GBK").to_string(),
            "文本编码无法识别：/tmp/a.lrc（GBK）"
        );
    }

    #[test]
    fn test_normalize_download_title_and_select_alternative() {
        assert_eq!(
            normalize_download_title("七里香 (Live) - 周杰伦"),
            "七里香live周杰伦"
        );
        let candidates = r#"[
            {"title": "七里香", "artist": "周杰伦", "id": 1},
            {"title": "七里香 (Live)", "artist": "周杰伦", "id": 2}
        ]"#;
        let selected = select_alternative_candidate("七里香", candidates);
        assert!(selected.is_some());
        assert!(selected.unwrap().contains("\"id\":1"));
    }

    /// 目录里不许残留本次替换用的临时文件。
    fn no_temp_left(dir: &Path) -> bool {
        fs::read_dir(dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok())
            .all(|entry| !entry.file_name().to_string_lossy().contains(".tmp-"))
    }

    #[test]
    fn replace_file_atomically_keeps_original_when_write_fails() {
        let (_, final_path) = paths("atomic-write-fail");
        fs::write(&final_path, b"original").expect("seed");
        let result = replace_file_atomically(
            &final_path,
            |file| {
                use std::io::Write;
                file.write_all(b"partial")
                    .map_err(|error| AuroraError::download(&final_path, error.to_string()))?;
                Err(AuroraError::download(&final_path, "模拟解密中途失败"))
            },
            |_| Ok(()),
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&final_path).expect("read"), b"original");
        assert!(no_temp_left(final_path.parent().expect("parent")));
    }

    #[test]
    fn replace_file_atomically_keeps_original_when_validation_rejects() {
        let (_, final_path) = paths("atomic-validate-fail");
        fs::write(&final_path, b"original").expect("seed");
        let result = replace_file_atomically(
            &final_path,
            |file| {
                use std::io::Write;
                file.write_all(b"garbage")
                    .map_err(|error| AuroraError::download(&final_path, error.to_string()))
            },
            |temp| {
                let head = fs::read(temp).expect("read temp");
                if looks_like_audio_head(&head) {
                    Ok(())
                } else {
                    Err(AuroraError::download(
                        &final_path,
                        "解密结果不是可识别的音频容器",
                    ))
                }
            },
        );
        assert!(result.is_err());
        assert_eq!(fs::read(&final_path).expect("read"), b"original");
        assert!(no_temp_left(final_path.parent().expect("parent")));
    }

    #[test]
    fn replace_file_atomically_swaps_in_valid_result_and_leaves_no_temp() {
        let (_, final_path) = paths("atomic-ok");
        fs::write(&final_path, b"ciphertext").expect("seed");
        replace_file_atomically(
            &final_path,
            |file| {
                use std::io::Write;
                file.write_all(b"fLaC\x00\x00\x00\x22")
                    .map_err(|error| AuroraError::download(&final_path, error.to_string()))
            },
            |temp| {
                let head = fs::read(temp).expect("read temp");
                if looks_like_audio_head(&head) {
                    Ok(())
                } else {
                    Err(AuroraError::download(
                        &final_path,
                        "解密结果不是可识别的音频容器",
                    ))
                }
            },
        )
        .expect("replace");
        assert_eq!(
            fs::read(&final_path).expect("read"),
            b"fLaC\x00\x00\x00\x22"
        );
        assert!(no_temp_left(final_path.parent().expect("parent")));
    }

    #[test]
    fn looks_like_audio_head_matches_ts_container_contract() {
        assert!(looks_like_audio_head(b"fLaC\x00\x00"));
        assert!(looks_like_audio_head(b"OggS\x00\x02"));
        assert!(looks_like_audio_head(b"RIFF\x00\x00"));
        assert!(looks_like_audio_head(b"ID3\x04"));
        assert!(looks_like_audio_head(&[0xff, 0xfb, 0x90, 0x00]));
        assert!(!looks_like_audio_head(b"fLa"));
        assert!(!looks_like_audio_head(&[0x00, 0x00, 0x00, 0x00]));
        assert!(!looks_like_audio_head(&[0xff, 0x00, 0x00, 0x00]));
    }
}

pub mod naming;
pub mod queue;

#[cfg(test)]
mod naming_queue_tests {
    use super::naming::*;
    use super::queue::*;
    use serde_json::json;

    #[test]
    fn sanitize_matches_legacy_paths_rules() {
        assert_eq!(sanitize_download_name("a/b"), "a_b");
        assert_eq!(sanitize_download_name(".."), "");
        assert_eq!(sanitize_download_name("../../etc"), "etc");
        assert_eq!(sanitize_download_name("专辑/../2024"), "专辑_2024");
        assert_eq!(sanitize_download_name("  name.  "), "name");
        assert_eq!(
            sanitize_download_name("a:b*c?d\"e<f>g|h"),
            "a_b_c_d_e_f_g_h"
        );
        assert_eq!(sanitize_download_name("AUX"), "_AUX");
        assert_eq!(sanitize_download_name("con.mp3"), "_con.mp3");
        assert_eq!(sanitize_download_name("COM10"), "COM10");
        assert_eq!(sanitize_download_name("CONSOLE"), "CONSOLE");
    }

    #[test]
    fn album_folder_templates_and_fallbacks() {
        let opts = AlbumSubDirOptions {
            year: "2024".into(),
            artist: "周杰伦、方文山,林夕,黄俊郎".into(),
            album_name: "范特西/特别版".into(),
            source: "qq".into(),
            style: "year_artist_album".into(),
            custom_template: None,
            sample_rate_label: None,
            format_label: None,
        };
        assert_eq!(build_album_sub_dir(&opts), "2024 群星 - 范特西_特别版");

        let custom = AlbumSubDirOptions {
            year: "".into(),
            artist: "".into(),
            album_name: "Demo".into(),
            source: "kg".into(),
            style: "custom".into(),
            custom_template: Some("{year} {artist} - {album} [{sampleRate}]".into()),
            sample_rate_label: None,
            format_label: None,
        };
        assert_eq!(build_album_sub_dir(&custom), "Demo");
        assert!(requires_audio_inspection("custom", Some("{format}")));
        assert!(!requires_audio_inspection("artist_album", Some("{format}")));
    }

    #[test]
    fn album_summary_marks_partial_lossy_and_best_format() {
        let tasks = json!([
            { "status": "completed", "qualityId": "flac", "actualExtension": ".flac", "actualBitsPerSample": 24, "actualSampleRate": 96000, "source": "qq" },
            { "status": "completed", "qualityId": "320k", "actualExtension": ".mp3", "source": "qq" },
            { "status": "failed", "qualityId": "flac", "actualExtension": ".flac", "source": "qq" }
        ]);
        let summary = resolve_album_audio_summary(tasks.as_array().unwrap());
        assert_eq!(summary["sampleRateLabel"], "部分非无损");
        assert_eq!(summary["formatLabel"], "FLAC");

        let all_lossless = json!([
            { "status": "completed", "qualityId": "flac", "actualExtension": "flac", "actualBitsPerSample": 24, "actualSampleRate": 96000, "source": "qq" },
            { "status": "completed", "qualityId": "hires", "actualExtension": "flac", "actualBitsPerSample": 24, "actualSampleRate": 192000, "source": "qq" }
        ]);
        let s2 = resolve_album_audio_summary(all_lossless.as_array().unwrap());
        assert_eq!(s2["sampleRateLabel"], "24Bit-192kHz");
    }

    #[test]
    fn master_and_quality_extensions() {
        let base = ExtOptions {
            qq_master_super_resolution: false,
            apple_alac_to_flac: true,
            codec: None,
            hsr_mode: None,
            apple_stream: false,
            cenc: false,
            direct_m4a: false,
        };
        assert_eq!(ext_for_quality("viper_master", "kg", &base), ".flac");
        assert_eq!(ext_for_quality("dolby", "qq", &base), ".mp4");
        assert_eq!(ext_for_quality("320k", "wy", &base), ".mp3");
        assert_eq!(ext_for_quality("flac", "wy", &base), ".flac");
        assert_eq!(ext_for_quality("flac", "qs", &base), ".flac");
        assert_eq!(ext_for_quality("320k", "qs", &base), ".m4a");
    }

    #[test]
    fn queue_schedule_and_transitions() {
        let input = ScheduleInput {
            tasks: vec![
                QueueTaskInfo {
                    task_key: "a".into(),
                    status: "downloading".into(),
                    has_controller: true,
                },
                QueueTaskInfo {
                    task_key: "b".into(),
                    status: "waiting".into(),
                    has_controller: false,
                },
                QueueTaskInfo {
                    task_key: "c".into(),
                    status: "waiting".into(),
                    has_controller: true,
                },
                QueueTaskInfo {
                    task_key: "d".into(),
                    status: "waiting".into(),
                    has_controller: false,
                },
            ],
            max_concurrent: 2,
        };
        assert_eq!(plan_queue_schedule(&input), json!({ "start": ["b"] }));
        assert_eq!(
            plan_task_transition("downloading", "pause")["patch"]["status"],
            "paused"
        );
        assert_eq!(plan_task_transition("completed", "pause")["changed"], false);
        assert_eq!(
            plan_task_transition("failed", "retry")["patch"]["errorMessage"],
            ""
        );
    }

    #[test]
    fn segment_ranges_and_threshold() {
        let plan = plan_segment_ranges(&SegmentPlanInput {
            total_bytes: 3.0 * 1024.0 * 1024.0 + 100.0,
            segment_bytes: None,
        });
        assert_eq!(plan["ranges"][0], json!([0, 1024 * 1024 - 1]));
        assert_eq!(
            plan["ranges"][3],
            json!([3 * 1024 * 1024, 3 * 1024 * 1024 + 99])
        );
        assert!(should_try_segmented(&ShouldSegmentInput {
            resume_from: 0.0,
            fallback_total: 2.0 * 1024.0 * 1024.0,
            probe_unknown_size: false,
            max_bytes: None
        }));
        assert!(!should_try_segmented(&ShouldSegmentInput {
            resume_from: 10.0,
            fallback_total: 4.0 * 1024.0 * 1024.0,
            probe_unknown_size: false,
            max_bytes: None
        }));
    }
}
