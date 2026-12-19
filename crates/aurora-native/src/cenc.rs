//! Bounded native sessions for sample-addressable CENC range decryption.

use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use aurora_audio::{
    decrypt_sample_in_place, decrypt_sample_range_in_place, parse_cenc_classic_moov,
    parse_cenc_fragment, parse_cenc_track, sanitize_cenc_moov_in_place, CencByteRange,
    CencClassicMp4, CencKey, CencTrack,
};

const MAX_CENC_SESSIONS: usize = 64;
const MAX_CENC_FRAGMENT_BYTES: usize = 16 * 1024 * 1024;
const MAX_CENC_QUERY_SAMPLES: usize = 131_072;
const MAX_CENC_TOP_LEVEL_BOXES: usize = 4096;
const CENC_COPY_BUFFER_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
enum CencSession {
    Fragmented {
        track: CencTrack,
        key: CencKey,
    },
    Classic {
        index: CencClassicMp4,
        key: CencKey,
        byte_order: Vec<usize>,
    },
}

struct SessionTable {
    entries: HashMap<String, Arc<CencSession>>,
    order: VecDeque<String>,
}

impl SessionTable {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn insert(&mut self, id: String, session: CencSession) {
        self.entries.remove(&id);
        self.order.retain(|candidate| candidate != &id);
        while self.entries.len() >= MAX_CENC_SESSIONS {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
        self.entries.insert(id.clone(), Arc::new(session));
        self.order.push_back(id);
    }

    fn get(&mut self, id: &str) -> Option<Arc<CencSession>> {
        let session = self.entries.get(id).cloned()?;
        self.order.retain(|candidate| candidate != id);
        self.order.push_back(id.to_owned());
        Some(session)
    }

    fn remove(&mut self, id: &str) -> bool {
        self.order.retain(|candidate| candidate != id);
        self.entries.remove(id).is_some()
    }
}

fn sessions() -> &'static Mutex<SessionTable> {
    static SESSIONS: OnceLock<Mutex<SessionTable>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(SessionTable::new()))
}

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

/// Parse the protected init segment and retain its key in a bounded process-local session.
pub fn create_session(init_segment: &[u8], key_id: &[u8], key: &[u8]) -> Result<String, String> {
    if init_segment.len() > MAX_CENC_FRAGMENT_BYTES {
        return Err("CENC 初始化段超过 16 MiB 限制".to_owned());
    }
    let key_id: [u8; 16] = key_id
        .try_into()
        .map_err(|_| "CENC KID 必须为 16 字节".to_owned())?;
    let key: [u8; 16] = key
        .try_into()
        .map_err(|_| "CENC ClearKey 必须为 16 字节".to_owned())?;
    let track = parse_cenc_track(init_segment, &key_id).map_err(|error| error.to_string())?;
    let id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed).to_string();
    sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .insert(
            id.clone(),
            CencSession::Fragmented {
                track,
                key: CencKey { key_id, key },
            },
        );
    Ok(id)
}

/// Decrypt all complete protected samples represented by one moof/mdat range.
pub fn decrypt_range(id: &str, range_start: u64, bytes: &mut [u8]) -> Result<(), String> {
    if bytes.len() > MAX_CENC_FRAGMENT_BYTES {
        return Err("CENC 分片超过 16 MiB 限制".to_owned());
    }
    let session = sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .get(id)
        .ok_or_else(|| "CENC 解密会话已失效".to_owned())?;
    let CencSession::Fragmented { track, key } = session.as_ref() else {
        return Err("会话不支持分片 CENC 数据".to_owned());
    };
    let fragment =
        parse_cenc_fragment(track, bytes, range_start).map_err(|error| error.to_string())?;
    for sample in &fragment.samples {
        decrypt_sample_range_in_place(track, key, sample, range_start, bytes)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Parse a range-fetched classic MP4 `moov` and retain a bounded sample index.
pub fn create_classic_session(
    moov: &[u8],
    file_size: u64,
    mdat_payload_ranges: &[CencByteRange],
    expected_key_id: Option<&[u8]>,
    key_bytes: &[u8],
) -> Result<String, String> {
    if moov.len() > MAX_CENC_FRAGMENT_BYTES {
        return Err("CENC moov 超过 16 MiB 限制".to_owned());
    }
    let key_id = expected_key_id
        .map(|bytes| {
            bytes
                .try_into()
                .map_err(|_| "CENC KID 必须为 16 字节".to_owned())
        })
        .transpose()?;
    let key: [u8; 16] = key_bytes
        .try_into()
        .map_err(|_| "CENC ClearKey 必须为 16 字节".to_owned())?;
    let index = parse_cenc_classic_moov(moov, file_size, mdat_payload_ranges, key_id.as_ref())
        .map_err(|error| error.to_string())?;
    let key = CencKey {
        key_id: *index.track.key_id(),
        key,
    };
    let mut byte_order = (0..index.samples.len()).collect::<Vec<_>>();
    byte_order.sort_unstable_by_key(|&sample_index| index.samples[sample_index].byte_range.offset);
    let mut previous_end = None;
    for &sample_index in &byte_order {
        let sample = &index.samples[sample_index];
        let end = sample
            .byte_range
            .offset
            .checked_add(sample.byte_range.length)
            .ok_or_else(|| "CENC sample byte range overflow".to_owned())?;
        if previous_end.is_some_and(|previous| sample.byte_range.offset < previous) {
            return Err("CENC sample byte ranges overlap".to_owned());
        }
        previous_end = Some(end);
    }
    let id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed).to_string();
    sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .insert(
            id.clone(),
            CencSession::Classic {
                index,
                key,
                byte_order,
            },
        );
    Ok(id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClassicSampleRange {
    pub sample_index: u64,
    pub offset: u64,
    pub length: u64,
    pub decode_time_ticks: u64,
    pub duration_ticks: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassicSessionInfo {
    pub sample_format: String,
    pub time_scale: u32,
    pub sample_count: u64,
    pub duration_ticks: u64,
}

pub fn classic_session_info(id: &str) -> Result<ClassicSessionInfo, String> {
    let session = sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .get(id)
        .ok_or_else(|| "CENC 解密会话已失效".to_owned())?;
    let CencSession::Classic { index, .. } = session.as_ref() else {
        return Err("会话不是经典 MP4 CENC".to_owned());
    };
    let duration_ticks = index
        .samples
        .iter()
        .filter_map(|sample| {
            sample
                .decode_time_ticks
                .checked_add(u64::from(sample.duration_ticks))
        })
        .max()
        .ok_or_else(|| "CENC 曲目没有有效样本".to_owned())?;
    let sample_count =
        u64::try_from(index.samples.len()).map_err(|_| "CENC 样本数量无效".to_owned())?;
    let sample_format = std::str::from_utf8(&index.track.sample_format)
        .map_err(|_| "CENC 音频编码标识无效".to_owned())?
        .to_owned();
    Ok(ClassicSessionInfo {
        sample_format,
        time_scale: index.time_scale,
        sample_count,
        duration_ticks,
    })
}

pub fn classic_samples_for_range(
    id: &str,
    start: u64,
    length: u64,
) -> Result<Vec<ClassicSampleRange>, String> {
    if length == 0 {
        return Ok(Vec::new());
    }
    let end = start
        .checked_add(length)
        .ok_or_else(|| "CENC 请求范围溢出".to_owned())?;
    let session = sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .get(id)
        .ok_or_else(|| "CENC 解密会话已失效".to_owned())?;
    let CencSession::Classic {
        index, byte_order, ..
    } = session.as_ref()
    else {
        return Err("会话不是经典 MP4 CENC".to_owned());
    };
    let mut position = byte_order.partition_point(|&sample_index| {
        let sample = &index.samples[sample_index];
        sample
            .byte_range
            .offset
            .checked_add(sample.byte_range.length)
            .is_some_and(|sample_end| sample_end <= start)
    });
    let mut result = Vec::new();
    while let Some(&sample_index) = byte_order.get(position) {
        let sample = &index.samples[sample_index];
        if sample.byte_range.offset >= end {
            break;
        }
        let sample_end = sample
            .byte_range
            .offset
            .checked_add(sample.byte_range.length)
            .ok_or_else(|| "CENC 样本范围溢出".to_owned())?;
        if sample_end > start && sample.byte_range.offset < end {
            if result.len() >= MAX_CENC_QUERY_SAMPLES {
                return Err("CENC 范围命中样本数量超过限制".to_owned());
            }
            result.push(ClassicSampleRange {
                sample_index: sample.sample_index,
                offset: sample.byte_range.offset,
                length: sample.byte_range.length,
                decode_time_ticks: sample.decode_time_ticks,
                duration_ticks: sample.duration_ticks,
            });
        }
        position += 1;
    }
    Ok(result)
}

pub fn decrypt_classic_range(id: &str, range_start: u64, bytes: &mut [u8]) -> Result<(), String> {
    let range_length = u64::try_from(bytes.len()).map_err(|_| "CENC 数据块过大".to_owned())?;
    let range_end = range_start
        .checked_add(range_length)
        .ok_or_else(|| "CENC 请求范围溢出".to_owned())?;
    let session = sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .get(id)
        .ok_or_else(|| "CENC 解密会话已失效".to_owned())?;
    let CencSession::Classic {
        index,
        byte_order,
        key,
    } = session.as_ref()
    else {
        return Err("会话不是经典 MP4 CENC".to_owned());
    };
    let mut position = byte_order.partition_point(|&sample_index| {
        let sample = &index.samples[sample_index];
        sample
            .byte_range
            .offset
            .checked_add(sample.byte_range.length)
            .is_some_and(|sample_end| sample_end <= range_start)
    });
    while let Some(&sample_index) = byte_order.get(position) {
        let sample = &index.samples[sample_index];
        if sample.byte_range.offset >= range_end {
            break;
        }
        let sample_end = sample
            .byte_range
            .offset
            .checked_add(sample.byte_range.length)
            .ok_or_else(|| "CENC 样本范围溢出".to_owned())?;
        if sample_end > range_start && sample.byte_range.offset < range_end {
            if sample.byte_range.offset < range_start || sample_end > range_end {
                return Err("请求范围必须包含完整的 CENC 样本".to_owned());
            }
            decrypt_sample_range_in_place(&index.track, key, sample, range_start, bytes)
                .map_err(|error| error.to_string())?;
        }
        position += 1;
    }
    Ok(())
}

pub fn decrypt_classic_sample(id: &str, sample_index: u64, bytes: &mut [u8]) -> Result<(), String> {
    let session = sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .get(id)
        .ok_or_else(|| "CENC 解密会话已失效".to_owned())?;
    let CencSession::Classic { index, key, .. } = session.as_ref() else {
        return Err("会话不是经典 MP4 CENC".to_owned());
    };
    let sample_index = usize::try_from(sample_index).map_err(|_| "CENC 样本索引无效".to_owned())?;
    let sample = index
        .samples
        .get(sample_index)
        .filter(|sample| sample.sample_index == sample_index as u64)
        .ok_or_else(|| "CENC 样本索引越界".to_owned())?;
    decrypt_sample_in_place(&index.track, key, sample, bytes).map_err(|error| error.to_string())
}

pub fn clear_classic_moov(id: &str, moov: &mut [u8]) -> Result<(), String> {
    let session = sessions()
        .lock()
        .map_err(|_| "CENC 会话锁不可用".to_owned())?
        .get(id)
        .ok_or_else(|| "CENC 解密会话已失效".to_owned())?;
    let CencSession::Classic { index, key, .. } = session.as_ref() else {
        return Err("会话不是经典 MP4 CENC".to_owned());
    };
    let sanitized_track =
        sanitize_cenc_moov_in_place(moov, Some(&key.key_id)).map_err(|error| error.to_string())?;
    if sanitized_track.track_id != index.track.track_id
        || sanitized_track.sample_format != index.track.sample_format
        || sanitized_track.time_scale != index.track.time_scale
        || sanitized_track.key_id() != index.track.key_id()
    {
        return Err("CENC moov 与当前解密会话不匹配".to_owned());
    }
    Ok(())
}

struct ClearKeyGuard(CencKey);

impl Drop for ClearKeyGuard {
    fn drop(&mut self) {
        self.0.key.fill(0);
        self.0.key_id.fill(0);
    }
}

struct ClearSampleBuffer(Vec<u8>);

impl Drop for ClearSampleBuffer {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

fn parse_hex_key(value: &str, label: &str) -> Result<[u8; 16], String> {
    let value = value.trim();
    let value = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
        .unwrap_or(value);
    let value = value.replace('-', "");
    if value.len() != 32 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(format!("{label} 必须是 128 位十六进制值"));
    }
    let mut bytes = [0u8; 16];
    for (index, pair) in value.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let high = (pair[0] as char)
            .to_digit(16)
            .ok_or_else(|| format!("{label} 格式无效"))?;
        let low = (pair[1] as char)
            .to_digit(16)
            .ok_or_else(|| format!("{label} 格式无效"))?;
        bytes[index] = ((high << 4) | low) as u8;
    }
    Ok(bytes)
}

fn output_path_is_input(input: &Path, output: &Path) -> Result<bool, String> {
    let input_canonical =
        fs::canonicalize(input).map_err(|_| "无法定位 CENC 输入文件".to_owned())?;
    if output.exists() {
        let output_canonical =
            fs::canonicalize(output).map_err(|_| "无法定位 CENC 输出文件".to_owned())?;
        return Ok(input_canonical == output_canonical);
    }
    let parent = output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = fs::canonicalize(parent).map_err(|_| "CENC 输出目录不存在".to_owned())?;
    let file_name = output
        .file_name()
        .ok_or_else(|| "CENC 输出路径无效".to_owned())?;
    Ok(input_canonical == parent.join(file_name))
}

fn read_box_header_at(
    input: &mut File,
    offset: u64,
    file_size: u64,
) -> Result<([u8; 4], u64, u64), String> {
    let mut header = [0u8; 16];
    input
        .seek(SeekFrom::Start(offset))
        .and_then(|_| input.read_exact(&mut header[..8]))
        .map_err(|_| "读取 CENC MP4 box 头失败".to_owned())?;
    let size32 = u32::from_be_bytes(header[..4].try_into().map_err(|_| "CENC box 头无效")?);
    let kind = header[4..8]
        .try_into()
        .map_err(|_| "CENC box 类型无效".to_owned())?;
    let (header_size, size) = match size32 {
        0 => (
            8u64,
            file_size
                .checked_sub(offset)
                .ok_or_else(|| "CENC box 范围无效".to_owned())?,
        ),
        1 => {
            input
                .read_exact(&mut header[8..16])
                .map_err(|_| "读取 CENC 扩展 box 头失败".to_owned())?;
            let extended = u64::from_be_bytes(
                header[8..16]
                    .try_into()
                    .map_err(|_| "CENC 扩展 box 头无效".to_owned())?,
            );
            (16, extended)
        }
        size => (8, u64::from(size)),
    };
    let end = offset
        .checked_add(size)
        .ok_or_else(|| "CENC box 范围溢出".to_owned())?;
    if size < header_size || end > file_size {
        return Err("CENC MP4 box 范围无效".to_owned());
    }
    Ok((kind, header_size, size))
}

fn scan_classic_layout(
    input: &mut File,
    file_size: u64,
) -> Result<(u64, Vec<CencByteRange>, Vec<u8>), String> {
    let mut offset = 0u64;
    let mut boxes = 0usize;
    let mut moov_offset = None;
    let mut moov_bytes = None;
    let mut mdat_ranges = Vec::new();
    while offset < file_size {
        boxes += 1;
        if boxes > MAX_CENC_TOP_LEVEL_BOXES {
            return Err("CENC MP4 box 数量超过限制".to_owned());
        }
        let (kind, header_size, size) = read_box_header_at(input, offset, file_size)?;
        let end = offset
            .checked_add(size)
            .ok_or_else(|| "CENC MP4 box 范围溢出".to_owned())?;
        if &kind == b"moof" || &kind == b"mfra" {
            return Err("当前仅支持经典非分片 CENC MP4".to_owned());
        }
        if &kind == b"moov" {
            if moov_bytes.is_some() {
                return Err("CENC MP4 包含多个 moov box".to_owned());
            }
            if size > MAX_CENC_FRAGMENT_BYTES as u64 {
                return Err("CENC moov 超过 16 MiB 限制".to_owned());
            }
            let length = usize::try_from(size).map_err(|_| "CENC moov 长度无效".to_owned())?;
            let mut bytes = vec![0; length];
            input
                .seek(SeekFrom::Start(offset))
                .and_then(|_| input.read_exact(&mut bytes))
                .map_err(|_| "读取 CENC moov 失败".to_owned())?;
            moov_offset = Some(offset);
            moov_bytes = Some(bytes);
        } else if &kind == b"mdat" {
            mdat_ranges.push(CencByteRange {
                offset: offset
                    .checked_add(header_size)
                    .ok_or_else(|| "CENC mdat 偏移溢出".to_owned())?,
                length: size
                    .checked_sub(header_size)
                    .ok_or_else(|| "CENC mdat 长度无效".to_owned())?,
            });
        }
        offset = end;
    }
    let moov_offset = moov_offset.ok_or_else(|| "CENC MP4 缺少 moov box".to_owned())?;
    let moov_bytes = moov_bytes.ok_or_else(|| "CENC MP4 缺少 moov box".to_owned())?;
    if mdat_ranges.is_empty() {
        return Err("CENC MP4 缺少 mdat box".to_owned());
    }
    Ok((moov_offset, mdat_ranges, moov_bytes))
}

fn copy_bounded(input: &mut File, output: &mut File, file_size: u64) -> Result<(), String> {
    input
        .seek(SeekFrom::Start(0))
        .map_err(|_| "定位 CENC 输入文件失败".to_owned())?;
    output
        .seek(SeekFrom::Start(0))
        .map_err(|_| "定位 CENC 输出文件失败".to_owned())?;
    let mut remaining = file_size;
    let mut buffer = vec![0; CENC_COPY_BUFFER_BYTES];
    while remaining > 0 {
        let wanted = usize::try_from(remaining.min(buffer.len() as u64))
            .map_err(|_| "CENC 复制块长度无效".to_owned())?;
        input
            .read_exact(&mut buffer[..wanted])
            .map_err(|_| "复制 CENC 输入文件失败".to_owned())?;
        output
            .write_all(&buffer[..wanted])
            .map_err(|_| "写入 CENC 输出文件失败".to_owned())?;
        remaining -= wanted as u64;
    }
    Ok(())
}

fn write_at(file: &mut File, offset: u64, bytes: &[u8]) -> Result<(), String> {
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.write_all(bytes))
        .map_err(|_| "写入 CENC 解密数据失败".to_owned())
}

pub fn clear_classic_mp4_file(
    input_path: &str,
    output_path: &str,
    key_hex: &str,
    expected_kid_hex: Option<&str>,
) -> Result<ClassicSessionInfo, String> {
    if input_path.len() > 32_768 || output_path.len() > 32_768 {
        return Err("CENC 文件路径超过长度限制".to_owned());
    }
    let input_path = PathBuf::from(input_path);
    let output_path = PathBuf::from(output_path);
    if output_path_is_input(&input_path, &output_path)? {
        return Err("CENC 输入与输出路径必须不同".to_owned());
    }
    let mut key_bytes = parse_hex_key(key_hex, "ClearKey")?;
    let mut key = ClearKeyGuard(CencKey {
        key_id: [0; 16],
        key: key_bytes,
    });
    key_bytes.fill(0);
    let expected_key_id = expected_kid_hex
        .map(|value| parse_hex_key(value, "KID"))
        .transpose()?;
    let mut input = File::open(&input_path).map_err(|_| "无法打开 CENC 输入文件".to_owned())?;
    let file_size = input
        .metadata()
        .map_err(|_| "无法读取 CENC 输入文件大小".to_owned())?
        .len();
    let (moov_offset, mdat_ranges, mut moov) = scan_classic_layout(&mut input, file_size)?;
    let index = parse_cenc_classic_moov(&moov, file_size, &mdat_ranges, expected_key_id.as_ref())
        .map_err(|error| error.to_string())?;
    let mut clear_moov = moov.clone();
    sanitize_cenc_moov_in_place(&mut clear_moov, Some(index.track.key_id()))
        .map_err(|error| error.to_string())?;
    moov.fill(0);
    key.0.key_id = *index.track.key_id();
    let mut output = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&output_path)
        .map_err(|_| "无法创建 CENC 输出文件".to_owned())?;
    let result = (|| {
        copy_bounded(&mut input, &mut output, file_size)?;
        if input
            .metadata()
            .map_err(|_| "无法再次检查 CENC 输入文件".to_owned())?
            .len()
            != file_size
        {
            return Err("CENC 输入文件在复制期间发生变化".to_owned());
        }
        write_at(&mut output, moov_offset, &clear_moov)?;
        let mut sample_buffer = ClearSampleBuffer(Vec::new());
        for sample in &index.samples {
            let sample_length = usize::try_from(sample.byte_range.length)
                .map_err(|_| "CENC 样本长度无效".to_owned())?;
            if sample_length > 1024 * 1024 {
                return Err("CENC 样本超过 1 MiB 限制".to_owned());
            }
            sample_buffer.0.resize(sample_length, 0);
            output
                .seek(SeekFrom::Start(sample.byte_range.offset))
                .and_then(|_| output.read_exact(&mut sample_buffer.0))
                .map_err(|_| "读取待解密 CENC 样本失败".to_owned())?;
            decrypt_sample_in_place(&index.track, &key.0, sample, &mut sample_buffer.0)
                .map_err(|error| error.to_string())?;
            write_at(&mut output, sample.byte_range.offset, &sample_buffer.0)?;
            sample_buffer.0.fill(0);
        }
        output
            .flush()
            .map_err(|_| "刷新 CENC 输出文件失败".to_owned())?;
        let duration_ticks = index
            .samples
            .iter()
            .filter_map(|sample| {
                sample
                    .decode_time_ticks
                    .checked_add(u64::from(sample.duration_ticks))
            })
            .max()
            .ok_or_else(|| "CENC 曲目没有有效样本".to_owned())?;
        let sample_format = std::str::from_utf8(&index.track.sample_format)
            .map_err(|_| "CENC 音频编码标识无效".to_owned())?
            .to_owned();
        Ok(ClassicSessionInfo {
            sample_format,
            time_scale: index.time_scale,
            sample_count: u64::try_from(index.samples.len())
                .map_err(|_| "CENC 样本数量无效".to_owned())?,
            duration_ticks,
        })
    })();
    drop(output);
    if let Err(error) = result {
        return match fs::remove_file(&output_path) {
            Ok(()) => Err(error),
            Err(cleanup_error) => Err(format!("{error}，且无法清理部分输出文件：{cleanup_error}")),
        };
    }
    result
}
pub fn close_session(id: &str) -> Result<bool, String> {
    sessions()
        .lock()
        .map(|mut table| table.remove(id))
        .map_err(|_| "CENC 会话锁不可用".to_owned())
}

#[cfg(test)]
mod file_clear_tests {
    use super::{clear_classic_mp4_file, output_path_is_input, parse_hex_key};
    use aurora_audio::{decrypt_sample_in_place, parse_cenc_classic_moov, CencByteRange, CencKey};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn box_bytes(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(body.len() + 8);
        bytes.extend_from_slice(
            &u32::try_from(body.len() + 8)
                .expect("cenc fixture")
                .to_be_bytes(),
        );
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(body);
        bytes
    }

    fn full_box(kind: &[u8; 4], flags: u32, body: &[u8]) -> Vec<u8> {
        let mut content = Vec::with_capacity(body.len() + 4);
        content.push(0);
        content.push((flags >> 16) as u8);
        content.push((flags >> 8) as u8);
        content.push(flags as u8);
        content.extend_from_slice(body);
        box_bytes(kind, &content)
    }

    fn classic_moov(sample_size: usize, kid: &[u8; 16], sample_offset: u32) -> Vec<u8> {
        let mut tenc_body = vec![0, 1, 8];
        tenc_body.extend_from_slice(kid);
        let tenc = full_box(b"tenc", 0, &tenc_body);
        let schi = box_bytes(b"schi", &tenc);
        let mut schm_body = b"cenc".to_vec();
        schm_body.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        let schm = full_box(b"schm", 0, &schm_body);
        let frma = box_bytes(b"frma", b"mp4a");
        let sinf = box_bytes(b"sinf", &[frma, schm, schi].concat());
        let mut audio_entry_header = vec![0; 28];
        audio_entry_header[6..8].copy_from_slice(&1u16.to_be_bytes());
        audio_entry_header.extend_from_slice(&sinf);
        let enca = box_bytes(b"enca", &audio_entry_header);
        let mut stsd_body = 1u32.to_be_bytes().to_vec();
        stsd_body.extend_from_slice(&enca);
        let stsd = full_box(b"stsd", 0, &stsd_body);

        let mut stts_body = 1u32.to_be_bytes().to_vec();
        stts_body.extend_from_slice(&1u32.to_be_bytes());
        stts_body.extend_from_slice(&1024u32.to_be_bytes());
        let stts = full_box(b"stts", 0, &stts_body);
        let mut stsc_body = 1u32.to_be_bytes().to_vec();
        stsc_body.extend_from_slice(&1u32.to_be_bytes());
        stsc_body.extend_from_slice(&1u32.to_be_bytes());
        stsc_body.extend_from_slice(&1u32.to_be_bytes());
        let stsc = full_box(b"stsc", 0, &stsc_body);
        let mut stsz_body = 0u32.to_be_bytes().to_vec();
        stsz_body.extend_from_slice(&1u32.to_be_bytes());
        stsz_body.extend_from_slice(
            &u32::try_from(sample_size)
                .expect("cenc fixture")
                .to_be_bytes(),
        );
        let stsz = full_box(b"stsz", 0, &stsz_body);
        let mut stco_body = 1u32.to_be_bytes().to_vec();
        stco_body.extend_from_slice(&sample_offset.to_be_bytes());
        let stco = full_box(b"stco", 0, &stco_body);
        let iv = [1, 2, 3, 4, 5, 6, 7, 8];
        let mut senc_body = 1u32.to_be_bytes().to_vec();
        senc_body.extend_from_slice(&iv);
        senc_body.extend_from_slice(&0u16.to_be_bytes());
        let senc = full_box(b"senc", 2, &senc_body);
        let stbl = box_bytes(b"stbl", &[stsd, stts, stsc, stsz, stco, senc].concat());

        let url = full_box(b"url ", 1, &[]);
        let mut dref_body = 1u32.to_be_bytes().to_vec();
        dref_body.extend_from_slice(&url);
        let dref = full_box(b"dref", 0, &dref_body);
        let dinf = box_bytes(b"dinf", &dref);
        let minf = box_bytes(b"minf", &[dinf, stbl].concat());

        let mut hdlr_body = 0u32.to_be_bytes().to_vec();
        hdlr_body.extend_from_slice(b"soun");
        hdlr_body.extend_from_slice(&[0; 12]);
        let hdlr = full_box(b"hdlr", 0, &hdlr_body);
        let mut mdhd_body = 0u32.to_be_bytes().to_vec();
        mdhd_body.extend_from_slice(&0u32.to_be_bytes());
        mdhd_body.extend_from_slice(&44_100u32.to_be_bytes());
        mdhd_body.extend_from_slice(&1024u32.to_be_bytes());
        mdhd_body.extend_from_slice(&[0x55, 0xc4, 0, 0]);
        let mdhd = full_box(b"mdhd", 0, &mdhd_body);
        let mdia = box_bytes(b"mdia", &[hdlr, mdhd, minf].concat());

        let mut tkhd_body = [0u32, 0, 9]
            .into_iter()
            .flat_map(u32::to_be_bytes)
            .collect::<Vec<_>>();
        tkhd_body.extend_from_slice(&[0; 60]);
        let tkhd = full_box(b"tkhd", 3, &tkhd_body);
        let trak = box_bytes(b"trak", &[tkhd, mdia].concat());
        box_bytes(b"moov", &trak)
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn test_path(label: &str) -> std::path::PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "kunyin-cenc-{label}-{}-{nonce}.mp4",
            std::process::id()
        ))
    }

    #[test]
    fn parses_only_a_128_bit_clear_key() {
        assert_eq!(
            parse_hex_key("0x00112233-44556677-8899aabb-ccddeeff", "ClearKey")
                .expect("cenc fixture"),
            [
                0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
                0xee, 0xff
            ]
        );
        assert!(parse_hex_key("not-a-key", "ClearKey").is_err());
    }

    #[test]
    fn rejects_input_alias_and_does_not_remove_existing_input() {
        let input = test_path("same-path");
        fs::write(&input, b"source bytes").expect("cenc fixture");
        let path = input.to_string_lossy().into_owned();
        assert!(output_path_is_input(&input, &input).expect("cenc fixture"));
        assert!(
            clear_classic_mp4_file(&path, &path, "00112233445566778899aabbccddeeff", None).is_err()
        );
        assert_eq!(fs::read(&input).expect("cenc fixture"), b"source bytes");
        fs::remove_file(input).expect("cenc fixture");
    }

    #[test]
    fn malformed_source_fails_before_creating_output() {
        let input = test_path("malformed-input");
        let output = test_path("malformed-output");
        fs::write(&input, [0u8; 8]).expect("cenc fixture");
        let result = clear_classic_mp4_file(
            &input.to_string_lossy(),
            &output.to_string_lossy(),
            "00112233445566778899aabbccddeeff",
            None,
        );
        assert!(result.is_err());
        assert!(!output.exists());
        assert_eq!(fs::read(&input).expect("cenc fixture"), [0u8; 8]);
        fs::remove_file(input).expect("cenc fixture");
    }

    #[test]
    fn clears_a_synthetic_classic_aac_sample_and_preserves_mp4_layout() {
        let key_id = [
            0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22,
            0x11, 0x00,
        ];
        let key_bytes = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        let clear_sample = b"synthetic classic AAC frame".to_vec();
        let mut ftyp_body = b"M4A ".to_vec();
        ftyp_body.extend_from_slice(&0u32.to_be_bytes());
        ftyp_body.extend_from_slice(b"M4A isom");
        let ftyp = box_bytes(b"ftyp", &ftyp_body);
        let first_moov = classic_moov(clear_sample.len(), &key_id, 0);
        let sample_offset = u32::try_from(ftyp.len() + first_moov.len() + 8).expect("cenc fixture");
        let moov = classic_moov(clear_sample.len(), &key_id, sample_offset);
        let mdat_payload_range = CencByteRange {
            offset: u64::from(sample_offset),
            length: clear_sample.len() as u64,
        };
        let file_size = (ftyp.len() + moov.len() + 8 + clear_sample.len()) as u64;
        let index = parse_cenc_classic_moov(&moov, file_size, &[mdat_payload_range], Some(&key_id))
            .expect("cenc fixture");
        let cenc_key = CencKey {
            key_id,
            key: key_bytes,
        };
        let mut encrypted_sample = clear_sample.clone();
        decrypt_sample_in_place(
            &index.track,
            &cenc_key,
            &index.samples[0],
            &mut encrypted_sample,
        )
        .expect("cenc fixture");
        let mut encrypted_file = ftyp;
        encrypted_file.extend_from_slice(&moov);
        encrypted_file.extend_from_slice(&box_bytes(b"mdat", &encrypted_sample));

        let input = test_path("encrypted-classic");
        let output = test_path("clear-classic");
        fs::write(&input, &encrypted_file).expect("cenc fixture");
        let metadata = clear_classic_mp4_file(
            &input.to_string_lossy(),
            &output.to_string_lossy(),
            &hex(&key_bytes),
            Some(&hex(&key_id)),
        )
        .expect("cenc fixture");

        let clear_file = fs::read(&output).expect("cenc fixture");
        assert_eq!(clear_file.len(), encrypted_file.len());
        assert_eq!(
            &clear_file[sample_offset as usize..sample_offset as usize + clear_sample.len()],
            clear_sample
        );
        assert!(clear_file.windows(4).any(|fourcc| fourcc == b"mp4a"));
        assert!(!clear_file.windows(4).any(|fourcc| fourcc == b"enca"));
        assert!(!clear_file.windows(4).any(|fourcc| fourcc == b"senc"));
        assert_eq!(metadata.sample_format, "mp4a");
        assert_eq!(metadata.sample_count, 1);
        assert_eq!(metadata.time_scale, 44_100);
        assert_eq!(metadata.duration_ticks, 1024);
        fs::remove_file(input).expect("cenc fixture");
        fs::remove_file(output).expect("cenc fixture");
    }
}
