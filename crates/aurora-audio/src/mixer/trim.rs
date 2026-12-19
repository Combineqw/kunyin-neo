//! Sample-accurate encoder padding trim for lossy sources.
//!
//! - MP3 (LAME/Xing `enc_delay`/`enc_padding`) and Ogg pre-skip are applied by
//!   Symphonia's demuxers through the packet `trim_start`/`trim_end` fields when
//!   the decoder runs with its default `gapless = true`; nothing extra is needed
//!   here for those containers.
//! - MP4/M4A: Symphonia's isomp4 demuxer ignores edit lists and has no
//!   `iTunSMPB` handling, so the encoder delay/padding is parsed here from the
//!   container headers and returned as sample counts to skip at the head and to
//!   drop at the tail.
//! - Opus: the `OpusHead` pre-skip is parsed from the Ogg identification header
//!   (the decoder itself lives outside this crate's dependency set; the counts
//!   are surfaced so a future Opus decoder can apply them).
//! - Lossless sources (FLAC / WAV / ALAC) need no trimming and return zeros.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Number of source frames to discard at the start / end of a track.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PaddingTrim {
    pub head_frames: u64,
    pub tail_frames: u64,
    /// Sample rate the counts refer to (for diagnostics; 0 when unknown).
    pub sample_rate: u32,
}

impl PaddingTrim {
    pub fn is_zero(&self) -> bool {
        self.head_frames == 0 && self.tail_frames == 0
    }
}

fn read_exact_at(file: &mut File, offset: u64, len: usize) -> Option<Vec<u8>> {
    let mut buffer = vec![0u8; len];
    file.seek(SeekFrom::Start(offset)).ok()?;
    file.read_exact(&mut buffer).ok()?;
    Some(buffer)
}

fn u32_be(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}

fn u64_be(b: &[u8]) -> u64 {
    u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}

/// Parse `iTunSMPB` out of an MP4 `moov` atom.
///
/// The value is a hex-encoded 32-bit field: `enc_delay`, `enc_padding`,
/// `original_samples` (or a 64-bit field when the third value is long), then
/// the remainder. Returns (delay, padding, original_samples).
pub fn parse_itunsmpb_from_mp4(bytes: &[u8]) -> Option<(u64, u64, Option<u64>)> {
    // Scan for the freeform tag name inside the buffer (only the moov region is
    // ever passed in, typically a few KiB to a couple of hundred KiB).
    let needle = b"iTunSMPB";
    let position = bytes
        .windows(needle.len())
        .position(|window| window == needle)?;
    // After the name atom, the data atom ("data" + 4-byte type + 4-byte locale + value)
    // follows within the next ~64 bytes. Find the next "data" atom header.
    let tail = &bytes[position + needle.len()..];
    let data_rel = tail.windows(4).take(128).position(|w| w == b"data")?;
    let value_start = position + needle.len() + data_rel + 16;
    if value_start >= bytes.len() {
        return None;
    }
    // The first byte of a `data` atom payload is a 4-byte type indicator; the
    // remaining bytes are an ASCII hex string.
    let text_bytes = &bytes[value_start..bytes.len().min(value_start + 160)];
    let text: String = text_bytes
        .iter()
        .take_while(|b| **b != 0 && **b != b'<')
        .map(|b| *b as char)
        .collect();
    let text = text.trim();
    let mut fields = text.split_whitespace();
    let _unknown = fields.next()?; // first hex field is zero / padding info
    let delay = u64::from_str_radix(fields.next()?.trim_start_matches("0x"), 16).ok()?;
    let padding = u64::from_str_radix(fields.next()?.trim_start_matches("0x"), 16).ok()?;
    let third = fields.next()?;
    let original = u64::from_str_radix(third.trim_start_matches("0x"), 16).ok();
    Some((delay, padding, original))
}

/// Walk the top-level atoms of an MP4 stream and return the `moov` payload.
fn read_mp4_moov(file: &mut File) -> Option<Vec<u8>> {
    let length = file.metadata().ok()?.len();
    let mut offset = 0u64;
    let mut guard = 0;
    while offset + 8 <= length && guard < 64 {
        guard += 1;
        let header = read_exact_at(file, offset, 16)?;
        let mut size = u64::from(u32_be(&header[0..4]));
        let kind = &header[4..8];
        let mut header_size = 8u64;
        if size == 1 {
            // 64-bit extended size
            size = u64_be(&header[8..16]);
            header_size = 16;
        } else if size == 0 {
            size = length - offset;
        }
        if size < header_size || offset + size > length {
            break;
        }
        if kind == b"moov" {
            let payload_len = (size - header_size) as usize;
            return read_exact_at(file, offset + header_size, payload_len);
        }
        offset += size;
    }
    None
}

/// Parse the first edit-list entry's `media_time` from an MP4 buffer (moov payload),
/// which is the encoder delay in media timescale (usually equal to samples for audio).
pub fn parse_elst_media_time(bytes: &[u8]) -> Option<i64> {
    let needle = b"elst";
    let position = bytes.windows(4).position(|window| window == needle)?;
    let payload = position + 4; // skip "elst"
    if payload + 8 > bytes.len() {
        return None;
    }
    let version = bytes[payload];
    let count = u32_be(&bytes[payload + 4..payload + 8]);
    if count == 0 {
        return None;
    }
    let entry = payload + 8;
    if version == 1 {
        if entry + 16 > bytes.len() {
            return None;
        }
        let media_time = u64_be(&bytes[entry + 8..entry + 16]) as i64;
        Some(media_time)
    } else {
        if entry + 8 > bytes.len() {
            return None;
        }
        let media_time = u32_be(&bytes[entry + 4..entry + 8]) as i32 as i64;
        Some(media_time)
    }
}

/// Parse `OpusHead` pre-skip from an Ogg Opus identification packet payload
/// (the packet beginning with the "OpusHead" magic).
pub fn parse_opus_head_pre_skip(packet: &[u8]) -> Option<u64> {
    if packet.len() < 12 || &packet[0..8] != b"OpusHead" {
        return None;
    }
    let pre_skip = u16::from_le_bytes([packet[10], packet[11]]);
    Some(u64::from(pre_skip))
}

/// Inspect the first Ogg page payload for an OpusHead packet and read its pre-skip.
fn read_ogg_opus_pre_skip(file: &mut File) -> Option<u64> {
    let head = read_exact_at(file, 0, 64)?;
    if &head[0..4] != b"OggS" {
        return None;
    }
    let segments = head[26] as usize;
    let header_len = 27 + segments;
    let page = read_exact_at(file, 0, header_len + 64)?;
    let payload = &page[header_len..];
    parse_opus_head_pre_skip(payload)
}

/// Read the effective format for padding-trim purposes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerKind {
    Mp4,
    OggOpus,
    Other,
}

fn sniff(file: &mut File) -> ContainerKind {
    let Some(head) = read_exact_at(file, 0, 12) else {
        return ContainerKind::Other;
    };
    if &head[4..8] == b"ftyp" {
        return ContainerKind::Mp4;
    }
    if &head[0..4] == b"OggS" {
        let segments = head[26] as usize;
        if let Some(page) = read_exact_at(file, (27 + segments) as u64, 8) {
            if &page[0..8] == b"OpusHead" {
                return ContainerKind::OggOpus;
            }
        }
    }
    ContainerKind::Other
}

/// Parse padding trim from an MP4 byte buffer (e.g. an already-cached M4A file).
pub fn mp4_padding_trim(bytes: &[u8]) -> PaddingTrim {
    let mut trim = PaddingTrim::default();
    // `iTunSMPB` is authoritative when present.
    if let Some((delay, padding, _original)) = parse_itunsmpb_from_mp4(bytes) {
        trim.head_frames = delay;
        trim.tail_frames = padding;
        return trim;
    }
    // Fall back to the edit list (media_time = encoder delay).
    if let Some(media_time) = parse_elst_media_time(bytes) {
        if media_time > 0 {
            trim.head_frames = media_time as u64;
        }
    }
    trim
}

/// Read the encoder padding trim for a local file. Best-effort: any parse error
/// yields a zero trim (lossless/no trim), never an error.
pub fn padding_trim_for_file(path: &Path) -> PaddingTrim {
    let Ok(mut file) = File::open(path) else {
        return PaddingTrim::default();
    };
    match sniff(&mut file) {
        ContainerKind::Mp4 => match read_mp4_moov(&mut file) {
            Some(moov) => mp4_padding_trim(&moov),
            None => PaddingTrim::default(),
        },
        ContainerKind::OggOpus => {
            let pre_skip = read_ogg_opus_pre_skip(&mut file).unwrap_or(0);
            PaddingTrim {
                head_frames: pre_skip,
                tail_frames: 0,
                sample_rate: 48_000,
            }
        }
        ContainerKind::Other => PaddingTrim::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_u32(value: u32) -> String {
        format!("{value:08X}")
    }

    /// Build a tiny fake `moov` payload containing a freeform iTunSMPB tag.
    fn fake_mp4_moov(delay: u32, padding: u32) -> Vec<u8> {
        let mut moov = Vec::new();
        moov.extend_from_slice(b"udta");
        moov.extend_from_slice(&[0, 0, 0, 0]);
        moov.extend_from_slice(b"meta");
        moov.extend_from_slice(&[0, 0, 0, 0]);
        moov.extend_from_slice(b"ilst");
        moov.extend_from_slice(b"----");
        moov.extend_from_slice(b"mean");
        moov.extend_from_slice(b"com.apple.iTunes");
        moov.extend_from_slice(b"name");
        moov.extend_from_slice(b"iTunSMPB");
        moov.extend_from_slice(b"\x00\x00\x00\x00");
        moov.extend_from_slice(b"data");
        moov.extend_from_slice(&[0, 0, 0, 1]);
        moov.extend_from_slice(&[0, 0, 0, 0]);
        let text = format!(
            " 00000000 {} {} {} 0000000000000000000000000000000000000000000000000000000000000000",
            hex_u32(delay),
            hex_u32(padding),
            hex_u32(44100)
        );
        moov.extend_from_slice(text.as_bytes());
        moov
    }

    #[test]
    fn parses_itunsmpb_delay_and_padding() {
        let moov = fake_mp4_moov(2112, 1024);
        let parsed = parse_itunsmpb_from_mp4(&moov).expect("iTunSMPB must parse");
        assert_eq!(parsed.0, 2112);
        assert_eq!(parsed.1, 1024);
        assert_eq!(parsed.2, Some(44100));
        let trim = mp4_padding_trim(&moov);
        assert_eq!(trim.head_frames, 2112);
        assert_eq!(trim.tail_frames, 1024);
    }

    #[test]
    fn parses_elst_media_time_as_delay_fallback() {
        let mut moov = Vec::new();
        moov.extend_from_slice(b"elst");
        moov.push(0); // version
        moov.extend_from_slice(&[0, 0, 0]);
        moov.extend_from_slice(&1u32.to_be_bytes()); // entry_count
        moov.extend_from_slice(&480_000u32.to_be_bytes()); // segment_duration
        moov.extend_from_slice(&1024u32.to_be_bytes()); // media_time = delay
        moov.extend_from_slice(&[0; 4]);
        assert_eq!(parse_elst_media_time(&moov), Some(1024));
        let trim = mp4_padding_trim(&moov);
        assert_eq!(trim.head_frames, 1024);
        assert_eq!(trim.tail_frames, 0);
    }

    #[test]
    fn parses_opus_head_pre_skip() {
        let mut packet = vec![0u8; 19];
        packet[0..8].copy_from_slice(b"OpusHead");
        packet[8] = 1;
        packet[9] = 2;
        packet[10] = 0x38;
        packet[11] = 0x01; // pre_skip = 312
        assert_eq!(parse_opus_head_pre_skip(&packet), Some(312));
        assert_eq!(parse_opus_head_pre_skip(b"not-opus"), None);
    }

    #[test]
    fn non_mp4_file_yields_zero_trim() {
        let path =
            std::env::temp_dir().join(format!("kunyin-padding-trim-{}.bin", std::process::id()));
        std::fs::write(&path, b"RIFF    WAVEfmt ").unwrap();
        let trim = padding_trim_for_file(&path);
        let _ = std::fs::remove_file(&path);
        assert!(trim.is_zero());
    }
}
