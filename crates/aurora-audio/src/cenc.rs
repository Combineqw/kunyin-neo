//! Sample-addressable AES-CTR decryption for fragmented ISO BMFF CENC audio.
//!
//! The parser accepts one protected audio sample description using the cenc
//! scheme, a tenc default key, and in-band senc sample entries in moof
//! fragments. Every sample carries its absolute byte range and IV, so a Range
//! request or seek can initialize CTR from that sample without depending on
//! earlier reads.
//!
//! Classic and fragmented CENC audio sample tables support mp4a AAC and fLaC
//! FLAC with in-band senc metadata. The range-indexed classic parser accepts a
//! bounded complete moov plus absolute mdat payload ranges. It caps moov at
//! 16 MiB, sample tables at 2 million entries and sample size at 1 MiB.
//! Pattern encryption, key rotation through seig, external saiz/saio auxiliary
//! data, and PIFF UUID encryption boxes are not accepted.

use aes::Aes128;
use ctr::cipher::{KeyIvInit, StreamCipher};
use ctr::Ctr128BE;
use std::fmt;

type Aes128Ctr = Ctr128BE<Aes128>;

const MAX_SAMPLES_PER_RUN: usize = 100_000;
const MAX_CLASSIC_SAMPLES: usize = 2_000_000;
const MAX_CLASSIC_CHUNKS: usize = 1_000_000;
const MAX_CLASSIC_MOOV_BYTES: usize = 16 * 1024 * 1024;
const MAX_CLASSIC_SAMPLE_BYTES: u32 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CencError {
    TruncatedBox,
    InvalidBox(&'static str),
    Unsupported(&'static str),
    TrackNotFound,
    TrackNotProtected,
    KeyIdMismatch,
    MissingProtectionData,
    SampleCountMismatch,
    InvalidSampleLayout,
    InvalidIv,
    InvalidSubsampleMap,
    RangeDoesNotCoverSample,
    NotClassicMp4,
}

impl fmt::Display for CencError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TruncatedBox => formatter.write_str("truncated ISO BMFF box"),
            Self::InvalidBox(reason) => write!(formatter, "invalid ISO BMFF box: {reason}"),
            Self::Unsupported(reason) => write!(formatter, "unsupported CENC layout: {reason}"),
            Self::TrackNotFound => formatter.write_str("protected audio track not found"),
            Self::TrackNotProtected => formatter.write_str("audio track is not CENC protected"),
            Self::KeyIdMismatch => formatter.write_str("CENC content key KID does not match tenc"),
            Self::MissingProtectionData => {
                formatter.write_str("CENC track or fragment is missing protection metadata")
            }
            Self::SampleCountMismatch => {
                formatter.write_str("senc sample count does not match the protected track")
            }
            Self::InvalidSampleLayout => formatter.write_str("invalid CENC sample byte range"),
            Self::InvalidIv => formatter.write_str("invalid CENC initialization vector"),
            Self::InvalidSubsampleMap => formatter.write_str("invalid CENC subsample map"),
            Self::RangeDoesNotCoverSample => {
                formatter.write_str("provided byte range does not cover the complete CENC sample")
            }
            Self::NotClassicMp4 => formatter.write_str("file does not contain a classic MP4 track"),
        }
    }
}

impl std::error::Error for CencError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BoxHeader {
    kind: [u8; 4],
    start: usize,
    body: usize,
    end: usize,
}

impl BoxHeader {
    fn is(&self, kind: &[u8; 4]) -> bool {
        &self.kind == kind
    }
}

fn read_u16(bytes: &[u8], at: usize) -> Result<u16, CencError> {
    let end = at.checked_add(2).ok_or(CencError::TruncatedBox)?;
    let field = bytes.get(at..end).ok_or(CencError::TruncatedBox)?;
    Ok(u16::from_be_bytes(
        field.try_into().map_err(|_| CencError::TruncatedBox)?,
    ))
}

fn read_u32(bytes: &[u8], at: usize) -> Result<u32, CencError> {
    let end = at.checked_add(4).ok_or(CencError::TruncatedBox)?;
    let field = bytes.get(at..end).ok_or(CencError::TruncatedBox)?;
    Ok(u32::from_be_bytes(
        field.try_into().map_err(|_| CencError::TruncatedBox)?,
    ))
}

fn read_i32(bytes: &[u8], at: usize) -> Result<i32, CencError> {
    let end = at.checked_add(4).ok_or(CencError::TruncatedBox)?;
    let field = bytes.get(at..end).ok_or(CencError::TruncatedBox)?;
    Ok(i32::from_be_bytes(
        field.try_into().map_err(|_| CencError::TruncatedBox)?,
    ))
}

fn read_u64(bytes: &[u8], at: usize) -> Result<u64, CencError> {
    let end = at.checked_add(8).ok_or(CencError::TruncatedBox)?;
    let field = bytes.get(at..end).ok_or(CencError::TruncatedBox)?;
    Ok(u64::from_be_bytes(
        field.try_into().map_err(|_| CencError::TruncatedBox)?,
    ))
}

fn parse_box(bytes: &[u8], start: usize, limit: usize) -> Result<BoxHeader, CencError> {
    let header_end = start.checked_add(8).ok_or(CencError::InvalidSampleLayout)?;
    if header_end > limit || limit > bytes.len() {
        return Err(CencError::TruncatedBox);
    }
    let size32 = read_u32(bytes, start)?;
    let kind: [u8; 4] = bytes[start + 4..header_end]
        .try_into()
        .map_err(|_| CencError::TruncatedBox)?;
    let (header_size, size) = match size32 {
        0 => (8usize, limit - start),
        1 => {
            let wide_header_end = start.checked_add(16).ok_or(CencError::TruncatedBox)?;
            if wide_header_end > limit {
                return Err(CencError::TruncatedBox);
            }
            let wide_size = usize::try_from(read_u64(bytes, start + 8)?)
                .map_err(|_| CencError::InvalidSampleLayout)?;
            (16, wide_size)
        }
        size => (
            8,
            usize::try_from(size).map_err(|_| CencError::InvalidSampleLayout)?,
        ),
    };
    if size < header_size {
        return Err(CencError::InvalidBox("box is smaller than its header"));
    }
    let end = start
        .checked_add(size)
        .ok_or(CencError::InvalidSampleLayout)?;
    if end > limit {
        return Err(CencError::TruncatedBox);
    }
    Ok(BoxHeader {
        kind,
        start,
        body: start + header_size,
        end,
    })
}

fn children_from(
    bytes: &[u8],
    parent: BoxHeader,
    mut at: usize,
) -> Result<Vec<BoxHeader>, CencError> {
    if at < parent.body || at > parent.end {
        return Err(CencError::InvalidBox("child range is outside its parent"));
    }
    let mut result = Vec::new();
    while at < parent.end {
        if parent.end - at < 8 {
            return Err(CencError::TruncatedBox);
        }
        let child = parse_box(bytes, at, parent.end)?;
        if child.end <= at {
            return Err(CencError::InvalidBox("child does not advance"));
        }
        at = child.end;
        result.push(child);
    }
    Ok(result)
}

fn children(bytes: &[u8], parent: BoxHeader) -> Result<Vec<BoxHeader>, CencError> {
    children_from(bytes, parent, parent.body)
}

fn nested_container_start(bytes: &[u8], box_header: BoxHeader) -> Result<Option<usize>, CencError> {
    match &box_header.kind {
        b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" | b"edts" | b"dinf" | b"mvex" | b"sinf"
        | b"schi" => Ok(Some(box_header.body)),
        b"stsd" => {
            let entries_start = box_header
                .body
                .checked_add(8)
                .ok_or(CencError::TruncatedBox)?;
            if entries_start > box_header.end {
                return Err(CencError::TruncatedBox);
            }
            Ok(Some(entries_start))
        }
        b"enca" => {
            let version_at = box_header
                .body
                .checked_add(8)
                .ok_or(CencError::TruncatedBox)?;
            if version_at.checked_add(2).ok_or(CencError::TruncatedBox)? > box_header.end {
                return Err(CencError::TruncatedBox);
            }
            let version = read_u16(bytes, version_at)?;
            let fixed_header = match version {
                0 => 28usize,
                1 => 44usize,
                _ => return Err(CencError::Unsupported("audio sample-entry version")),
            };
            let child_start = box_header
                .body
                .checked_add(fixed_header)
                .ok_or(CencError::TruncatedBox)?;
            if child_start > box_header.end {
                return Err(CencError::TruncatedBox);
            }
            Ok(Some(child_start))
        }
        _ => Ok(None),
    }
}

fn find_nested(
    bytes: &[u8],
    parent: BoxHeader,
    expected: &[u8; 4],
) -> Result<Vec<BoxHeader>, CencError> {
    let mut found = Vec::new();
    let first_child = nested_container_start(bytes, parent)?
        .ok_or(CencError::InvalidBox("box is not a supported container"))?;
    for child in children_from(bytes, parent, first_child)? {
        if child.is(expected) {
            found.push(child);
        }
        if nested_container_start(bytes, child)?.is_some() {
            found.extend(find_nested(bytes, child, expected)?);
        }
    }
    Ok(found)
}

fn required_child(
    bytes: &[u8],
    parent: BoxHeader,
    expected: &[u8; 4],
) -> Result<BoxHeader, CencError> {
    let mut matches = children(bytes, parent)?
        .into_iter()
        .filter(|child| child.is(expected));
    let matched = matches.next().ok_or(CencError::MissingProtectionData)?;
    if matches.next().is_some() {
        return Err(CencError::Unsupported("duplicate CENC metadata boxes"));
    }
    Ok(matched)
}

fn full_box_version_flags(
    bytes: &[u8],
    box_header: BoxHeader,
) -> Result<(u8, u32, usize), CencError> {
    let header_end = box_header
        .body
        .checked_add(4)
        .ok_or(CencError::TruncatedBox)?;
    if header_end > box_header.end {
        return Err(CencError::TruncatedBox);
    }
    let version = bytes[box_header.body];
    let flags = u32::from(bytes[box_header.body + 1]) << 16
        | u32::from(bytes[box_header.body + 2]) << 8
        | u32::from(bytes[box_header.body + 3]);
    Ok((version, flags, header_end))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CencKey {
    pub key_id: [u8; 16],
    pub key: [u8; 16],
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SampleDescription {
    sample_format: [u8; 4],
    scheme: [u8; 4],
    default_is_protected: bool,
    iv_size: u8,
    default_kid: [u8; 16],
    constant_iv: Option<Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CencTrack {
    pub track_id: u32,
    pub sample_format: [u8; 4],
    pub time_scale: u32,
    pub default_sample_size: u32,
    pub default_sample_duration: u32,
    pub default_sample_description_index: u32,
    key_id: [u8; 16],
    iv_size: u8,
    constant_iv: Option<Vec<u8>>,
}

impl CencTrack {
    pub fn key_id(&self) -> &[u8; 16] {
        &self.key_id
    }

    pub fn iv_size(&self) -> u8 {
        self.iv_size
    }

    pub fn has_constant_iv(&self) -> bool {
        self.constant_iv.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CencByteRange {
    pub offset: u64,
    pub length: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CencSubsample {
    pub clear_bytes: u16,
    pub protected_bytes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CencSample {
    pub sample_index: u64,
    pub byte_range: CencByteRange,
    pub iv: Vec<u8>,
    pub subsamples: Vec<CencSubsample>,
    pub decode_time_ticks: u64,
    pub duration_ticks: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CencFragment {
    pub track_id: u32,
    pub samples: Vec<CencSample>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CencMp4 {
    pub track: CencTrack,
    pub fragments: Vec<CencFragment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CencClassicMp4 {
    pub track: CencTrack,
    pub time_scale: u32,
    pub samples: Vec<CencSample>,
}

impl CencClassicMp4 {
    /// Return the last sample whose decode interval begins at or before the
    /// requested media time. The returned index is the vector position and
    /// matches CencSample.sample_index.
    pub fn sample_index_for_time(&self, time_ticks: u64) -> Option<usize> {
        let upper = self
            .samples
            .partition_point(|sample| sample.decode_time_ticks <= time_ticks);
        upper.checked_sub(1)
    }

    /// Return samples whose inclusive byte intervals overlap an inclusive
    /// file-range interval.
    pub fn samples_overlapping(
        &self,
        start_inclusive: u64,
        end_inclusive: u64,
    ) -> Vec<&CencSample> {
        if start_inclusive > end_inclusive {
            return Vec::new();
        }
        self.samples
            .iter()
            .filter(|sample| {
                sample.byte_range.length > 0
                    && sample.byte_range.offset <= end_inclusive
                    && sample
                        .byte_range
                        .offset
                        .checked_add(sample.byte_range.length)
                        .is_some_and(|sample_end| sample_end > start_inclusive)
            })
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ClassicSampleToChunk {
    first_chunk: u32,
    samples_per_chunk: u32,
    sample_description_index: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ClassicSampleTiming {
    count: u32,
    duration: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TrexDefaults {
    sample_description_index: u32,
    sample_size: u32,
    sample_duration: u32,
}

fn parse_sample_description(
    bytes: &[u8],
    sample_entry: BoxHeader,
) -> Result<SampleDescription, CencError> {
    if !sample_entry.is(b"enca") {
        return Err(CencError::TrackNotProtected);
    }
    let entry_children_start =
        nested_container_start(bytes, sample_entry)?.ok_or(CencError::MissingProtectionData)?;
    let sinf = children_from(bytes, sample_entry, entry_children_start)?
        .into_iter()
        .find(|child| child.is(b"sinf"))
        .ok_or(CencError::MissingProtectionData)?;
    let schm = required_child(bytes, sinf, b"schm")?;
    let (schm_version, schm_flags, schm_payload) = full_box_version_flags(bytes, schm)?;
    if schm_version != 0 || schm_flags & !1 != 0 {
        return Err(CencError::Unsupported("schm full-box version or flags"));
    }
    if schm_payload.checked_add(8).ok_or(CencError::TruncatedBox)? > schm.end {
        return Err(CencError::TruncatedBox);
    }
    let scheme: [u8; 4] = bytes[schm_payload..schm_payload + 4]
        .try_into()
        .map_err(|_| CencError::TruncatedBox)?;
    let frma = required_child(bytes, sinf, b"frma")?;
    let frma_end = frma.body.checked_add(4).ok_or(CencError::TruncatedBox)?;
    if frma_end != frma.end {
        return Err(CencError::InvalidBox(
            "frma must contain exactly one format code",
        ));
    }
    let sample_format: [u8; 4] = bytes[frma.body..frma.end]
        .try_into()
        .map_err(|_| CencError::TruncatedBox)?;
    if sample_format != *b"mp4a" && sample_format != *b"fLaC" {
        return Err(CencError::Unsupported(
            "protected codec is neither AAC nor FLAC",
        ));
    }
    if &scheme != b"cenc" {
        return Err(CencError::Unsupported("CENC scheme other than cenc"));
    }

    let schi = required_child(bytes, sinf, b"schi")?;
    let tenc = required_child(bytes, schi, b"tenc")?;
    let (version, flags, payload) = full_box_version_flags(bytes, tenc)?;
    if version > 1 || flags != 0 {
        return Err(CencError::Unsupported("tenc full-box version or flags"));
    }
    let tenc_fixed_bytes = if version == 0 { 19 } else { 20 };
    if payload
        .checked_add(tenc_fixed_bytes)
        .ok_or(CencError::TruncatedBox)?
        > tenc.end
    {
        return Err(CencError::TruncatedBox);
    }
    let (pattern, protected_at, iv_size_at, kid_at) = if version == 0 {
        (0, payload + 1, payload + 2, payload + 3)
    } else {
        (bytes[payload + 1], payload + 2, payload + 3, payload + 4)
    };
    if pattern != 0 {
        return Err(CencError::Unsupported("patterned AES-CTR encryption"));
    }
    let default_is_protected = match bytes[protected_at] {
        0 => false,
        1 => true,
        _ => {
            return Err(CencError::InvalidBox(
                "tenc isProtected must be zero or one",
            ))
        }
    };
    let iv_size = bytes[iv_size_at];
    let default_kid: [u8; 16] = bytes
        .get(kid_at..kid_at + 16)
        .ok_or(CencError::TruncatedBox)?
        .try_into()
        .map_err(|_| CencError::TruncatedBox)?;

    let constant_iv = if default_is_protected && iv_size == 0 {
        let iv_size_at = kid_at + 16;
        let iv_length = *bytes.get(iv_size_at).ok_or(CencError::TruncatedBox)?;
        if !matches!(iv_length, 8 | 16) {
            return Err(CencError::InvalidIv);
        }
        let end = iv_size_at
            .checked_add(1 + usize::from(iv_length))
            .ok_or(CencError::TruncatedBox)?;
        if end > tenc.end {
            return Err(CencError::TruncatedBox);
        }
        Some(bytes[iv_size_at + 1..end].to_vec())
    } else {
        if default_is_protected && !matches!(iv_size, 8 | 16) {
            return Err(CencError::InvalidIv);
        }
        if !default_is_protected && iv_size != 0 {
            return Err(CencError::InvalidBox(
                "unprotected tenc has a sample IV size",
            ));
        }
        None
    };
    if default_is_protected && iv_size != 0 && tenc.end != kid_at + 16 {
        return Err(CencError::InvalidBox(
            "unexpected bytes after tenc default KID",
        ));
    }

    Ok(SampleDescription {
        sample_format,
        scheme,
        default_is_protected,
        iv_size,
        default_kid,
        constant_iv,
    })
}

fn collect_cenc_moov_rewrites(
    bytes: &[u8],
    parent: BoxHeader,
    rewrites: &mut Vec<(usize, [u8; 4])>,
) -> Result<(), CencError> {
    let child_start = nested_container_start(bytes, parent)?
        .ok_or(CencError::InvalidBox("box is not a supported container"))?;
    for child in children_from(bytes, parent, child_start)? {
        if child.is(b"trak") && !is_audio_track(bytes, child)? {
            continue;
        }
        if child.is(b"enca") {
            let entry_children_start =
                nested_container_start(bytes, child)?.ok_or(CencError::MissingProtectionData)?;
            let _sinf = children_from(bytes, child, entry_children_start)?
                .into_iter()
                .find(|entry| entry.is(b"sinf"))
                .ok_or(CencError::MissingProtectionData)?;
            let description = parse_sample_description(bytes, child)?;
            if !description.default_is_protected {
                return Err(CencError::TrackNotProtected);
            }
            rewrites.push((child.start + 4, description.sample_format));
            collect_cenc_moov_rewrites(bytes, child, rewrites)?;
            continue;
        }
        if child.is(b"sgpd") || child.is(b"sbgp") {
            let grouping_type_end = child.body.checked_add(8).ok_or(CencError::TruncatedBox)?;
            if grouping_type_end > child.end {
                return Err(CencError::TruncatedBox);
            }
            if &bytes[child.body + 4..child.body + 8] == b"seig" {
                return Err(CencError::Unsupported("sample-group encryption overrides"));
            }
        }
        if child.is(b"sinf")
            || child.is(b"senc")
            || child.is(b"saiz")
            || child.is(b"saio")
            || child.is(b"pssh")
        {
            rewrites.push((child.start + 4, *b"free"));
            continue;
        }
        if nested_container_start(bytes, child)?.is_some() {
            collect_cenc_moov_rewrites(bytes, child, rewrites)?;
        }
    }
    Ok(())
}

/// Replace encrypted-entry and encryption-only fourccs in a classic CENC
/// moov without changing any box size or sample/chunk offset. The full box
/// tree and optional KID are validated before the first byte is changed.
pub fn sanitize_cenc_moov_in_place(
    moov_bytes: &mut [u8],
    expected_key_id: Option<&[u8; 16]>,
) -> Result<CencTrack, CencError> {
    if moov_bytes.len() > MAX_CLASSIC_MOOV_BYTES {
        return Err(CencError::Unsupported("classic MP4 moov exceeds 16 MiB"));
    }
    let moov = parse_box(moov_bytes, 0, moov_bytes.len())?;
    if !moov.is(b"moov") || moov.end != moov_bytes.len() {
        return Err(CencError::NotClassicMp4);
    }
    let track = parse_cenc_track_with_optional_kid(moov_bytes, expected_key_id)?;
    let mut rewrites = Vec::new();
    collect_cenc_moov_rewrites(moov_bytes, moov, &mut rewrites)?;
    for (offset, replacement) in rewrites {
        let end = offset.checked_add(4).ok_or(CencError::TruncatedBox)?;
        moov_bytes
            .get_mut(offset..end)
            .ok_or(CencError::TruncatedBox)?
            .copy_from_slice(&replacement);
    }
    Ok(track)
}

fn parse_track_id(bytes: &[u8], tkhd: BoxHeader) -> Result<u32, CencError> {
    let (version, flags, payload) = full_box_version_flags(bytes, tkhd)?;
    if flags & !0x000007 != 0 || version > 1 {
        return Err(CencError::Unsupported("tkhd version or flags"));
    }
    let track_id_at = payload
        .checked_add(if version == 0 { 8 } else { 16 })
        .ok_or(CencError::TruncatedBox)?;
    let track_id = read_u32(bytes, track_id_at)?;
    if track_id == 0 {
        return Err(CencError::InvalidBox("zero track identifier"));
    }
    Ok(track_id)
}

fn is_audio_track(bytes: &[u8], trak: BoxHeader) -> Result<bool, CencError> {
    let Some(mdia) = children(bytes, trak)?
        .into_iter()
        .find(|child| child.is(b"mdia"))
    else {
        return Ok(false);
    };
    let Some(hdlr) = children(bytes, mdia)?
        .into_iter()
        .find(|child| child.is(b"hdlr"))
    else {
        return Ok(false);
    };
    let (version, flags, payload) = full_box_version_flags(bytes, hdlr)?;
    if version != 0
        || flags != 0
        || payload.checked_add(8).ok_or(CencError::TruncatedBox)? > hdlr.end
    {
        return Err(CencError::InvalidBox("invalid hdlr full box"));
    }
    Ok(&bytes[payload + 4..payload + 8] == b"soun")
}

fn parse_trex_defaults(
    bytes: &[u8],
    moov: BoxHeader,
    track_id: u32,
) -> Result<Option<TrexDefaults>, CencError> {
    let Some(mvex) = children(bytes, moov)?
        .into_iter()
        .find(|child| child.is(b"mvex"))
    else {
        return Ok(None);
    };
    let mut matching_default = None;
    for trex in children(bytes, mvex)?
        .into_iter()
        .filter(|child| child.is(b"trex"))
    {
        let (version, flags, payload) = full_box_version_flags(bytes, trex)?;
        if version != 0
            || flags != 0
            || payload.checked_add(20).ok_or(CencError::TruncatedBox)? > trex.end
        {
            return Err(CencError::InvalidBox("invalid trex full box"));
        }
        if read_u32(bytes, payload)? == track_id {
            if matching_default.is_some() {
                return Err(CencError::Unsupported("duplicate trex for audio track"));
            }
            matching_default = Some(TrexDefaults {
                sample_description_index: read_u32(bytes, payload + 4)?,
                sample_duration: read_u32(bytes, payload + 8)?,
                sample_size: read_u32(bytes, payload + 12)?,
            });
        }
    }
    if let Some(defaults) = matching_default {
        if defaults.sample_description_index == 0 {
            return Err(CencError::InvalidBox(
                "trex sample description index is zero",
            ));
        }
        Ok(Some(defaults))
    } else {
        Ok(None)
    }
}

fn parse_media_time_scale(bytes: &[u8], trak: BoxHeader) -> Result<u32, CencError> {
    let mdhd = find_nested(bytes, trak, b"mdhd")?
        .into_iter()
        .next()
        .ok_or(CencError::MissingProtectionData)?;
    let (version, flags, payload) = full_box_version_flags(bytes, mdhd)?;
    if flags != 0 || version > 1 {
        return Err(CencError::Unsupported("mdhd version or flags"));
    }
    let timescale_at = payload
        .checked_add(if version == 0 { 8 } else { 16 })
        .ok_or(CencError::TruncatedBox)?;
    let time_scale = read_u32(bytes, timescale_at)?;
    if time_scale == 0 {
        return Err(CencError::InvalidBox("zero media timescale"));
    }
    Ok(time_scale)
}

fn verify_local_audio_data_reference(
    bytes: &[u8],
    trak: BoxHeader,
    sample_entry: BoxHeader,
) -> Result<(), CencError> {
    let data_reference_at = sample_entry
        .body
        .checked_add(6)
        .ok_or(CencError::TruncatedBox)?;
    if read_u16(bytes, data_reference_at)? != 1 {
        return Err(CencError::Unsupported("external audio data reference"));
    }
    let dinf = find_nested(bytes, trak, b"dinf")?
        .into_iter()
        .next()
        .ok_or(CencError::MissingProtectionData)?;
    let dref = required_child(bytes, dinf, b"dref")?;
    let (version, flags, payload) = full_box_version_flags(bytes, dref)?;
    if version != 0 || flags != 0 || read_u32(bytes, payload)? != 1 {
        return Err(CencError::Unsupported(
            "multiple or invalid data references",
        ));
    }
    let entry_start = payload.checked_add(4).ok_or(CencError::TruncatedBox)?;
    let entry = parse_box(bytes, entry_start, dref.end)?;
    if entry.end != dref.end || !entry.is(b"url ") {
        return Err(CencError::Unsupported(
            "audio data reference must be a local URL",
        ));
    }
    let (url_version, url_flags, url_payload) = full_box_version_flags(bytes, entry)?;
    if url_version != 0 || url_flags != 1 || url_payload != entry.end {
        return Err(CencError::Unsupported(
            "external or malformed audio data reference",
        ));
    }
    Ok(())
}

fn parse_track_metadata(
    bytes: &[u8],
    trak: BoxHeader,
    moov: BoxHeader,
    expected_key_id: Option<&[u8; 16]>,
) -> Result<CencTrack, CencError> {
    let tkhd = required_child(bytes, trak, b"tkhd")?;
    let track_id = parse_track_id(bytes, tkhd)?;
    let stsd = find_nested(bytes, trak, b"stsd")?
        .into_iter()
        .next()
        .ok_or(CencError::MissingProtectionData)?;
    let (version, flags, payload) = full_box_version_flags(bytes, stsd)?;
    if version != 0 || flags != 0 {
        return Err(CencError::Unsupported("stsd full-box version or flags"));
    }
    let entry_count = read_u32(bytes, payload)?;
    if entry_count != 1 {
        return Err(CencError::Unsupported("multiple audio sample descriptions"));
    }
    let entry = parse_box(
        bytes,
        payload.checked_add(4).ok_or(CencError::TruncatedBox)?,
        stsd.end,
    )?;
    if entry.end != stsd.end {
        return Err(CencError::InvalidBox(
            "stsd entry count does not match box contents",
        ));
    }
    verify_local_audio_data_reference(bytes, trak, entry)?;
    let description = parse_sample_description(bytes, entry)?;
    if description.scheme != *b"cenc" || !description.default_is_protected {
        return Err(CencError::TrackNotProtected);
    }
    if expected_key_id.is_some_and(|expected| &description.default_kid != expected) {
        return Err(CencError::KeyIdMismatch);
    }
    let defaults = parse_trex_defaults(bytes, moov, track_id)?;
    let sample_description_index = defaults.map_or(1, |value| value.sample_description_index);
    if sample_description_index != 1 {
        return Err(CencError::Unsupported("multiple audio sample descriptions"));
    }
    Ok(CencTrack {
        track_id,
        sample_format: description.sample_format,
        time_scale: parse_media_time_scale(bytes, trak)?,
        default_sample_size: defaults.map_or(0, |value| value.sample_size),
        default_sample_duration: defaults.map_or(0, |value| value.sample_duration),
        default_sample_description_index: sample_description_index,
        key_id: description.default_kid,
        iv_size: description.iv_size,
        constant_iv: description.constant_iv,
    })
}

/// Parse a CENC audio track and verify its tenc default KID.
pub fn parse_cenc_track(
    init_segment: &[u8],
    expected_key_id: &[u8; 16],
) -> Result<CencTrack, CencError> {
    parse_cenc_track_with_optional_kid(init_segment, Some(expected_key_id))
}

/// Parse one protected audio track and optionally check the tenc KID against
/// a caller-provided KID. The KID embedded in tenc remains available through
/// CencTrack::key_id when no expected KID is supplied.
pub fn parse_cenc_track_with_optional_kid(
    init_segment: &[u8],
    expected_key_id: Option<&[u8; 16]>,
) -> Result<CencTrack, CencError> {
    let mut top_level = Vec::new();
    let mut at = 0;
    while at < init_segment.len() {
        let current = parse_box(init_segment, at, init_segment.len())?;
        if current.end <= at {
            return Err(CencError::InvalidBox("top-level box does not advance"));
        }
        top_level.push(current);
        at = current.end;
    }
    let moov = top_level
        .iter()
        .copied()
        .find(|current| current.is(b"moov"))
        .ok_or(CencError::MissingProtectionData)?;
    let mut audio_tracks = children(init_segment, moov)?
        .into_iter()
        .filter(|child| child.is(b"trak"))
        .filter_map(|child| match is_audio_track(init_segment, child) {
            Ok(true) => Some(Ok(child)),
            Ok(false) => None,
            Err(error) => Some(Err(error)),
        });
    let trak = audio_tracks.next().ok_or(CencError::TrackNotFound)??;
    if audio_tracks.next().is_some() {
        return Err(CencError::Unsupported("multiple audio tracks"));
    }
    parse_track_metadata(init_segment, trak, moov, expected_key_id)
}

fn parse_tfhd(
    bytes: &[u8],
    tfhd: BoxHeader,
    track: &CencTrack,
    moof_offset: u64,
) -> Result<Option<(u64, u32)>, CencError> {
    let (version, flags, mut at) = full_box_version_flags(bytes, tfhd)?;
    if version != 0 || flags & !0x03003b != 0 {
        return Err(CencError::Unsupported("tfhd version or flags"));
    }
    let track_id = read_u32(bytes, at)?;
    at += 4;
    let base_data_offset = if flags & 1 != 0 {
        let offset = read_u64(bytes, at)?;
        at += 8;
        Some(offset)
    } else {
        None
    };
    let description_index = if flags & 2 != 0 {
        let index = read_u32(bytes, at)?;
        at += 4;
        index
    } else {
        track.default_sample_description_index
    };
    if flags & 8 != 0 {
        read_u32(bytes, at)?;
        at += 4;
    }
    let default_sample_size = if flags & 16 != 0 {
        let size = read_u32(bytes, at)?;
        at += 4;
        size
    } else {
        track.default_sample_size
    };
    if flags & 32 != 0 {
        read_u32(bytes, at)?;
        at += 4;
    }
    if at != tfhd.end {
        return Err(CencError::InvalidBox("unexpected bytes after tfhd fields"));
    }
    if track_id != track.track_id {
        return Ok(None);
    }
    if description_index != 1 {
        return Err(CencError::Unsupported("multiple audio sample descriptions"));
    }
    let base = match base_data_offset {
        Some(base) => base,
        None if flags & 0x020000 != 0 => moof_offset,
        None => {
            return Err(CencError::Unsupported(
                "implicit traf base without default-base-is-moof",
            ))
        }
    };
    Ok(Some((base, default_sample_size)))
}

fn parse_trun_sizes(
    bytes: &[u8],
    trun: BoxHeader,
    tfhd_sample_size: u32,
) -> Result<(Option<i32>, Vec<u32>), CencError> {
    let (version, flags, mut at) = full_box_version_flags(bytes, trun)?;
    if version > 1 || flags & !0x000f05 != 0 {
        return Err(CencError::Unsupported("trun version or flags"));
    }
    let sample_count =
        usize::try_from(read_u32(bytes, at)?).map_err(|_| CencError::InvalidSampleLayout)?;
    at += 4;
    if sample_count > MAX_SAMPLES_PER_RUN {
        return Err(CencError::Unsupported("too many samples in trun"));
    }
    let data_offset = if flags & 1 != 0 {
        let offset = read_i32(bytes, at)?;
        at += 4;
        Some(offset)
    } else {
        None
    };
    if flags & 4 != 0 {
        read_u32(bytes, at)?;
        at += 4;
    }
    let mut sizes = Vec::with_capacity(sample_count);
    for _ in 0..sample_count {
        if flags & 0x100 != 0 {
            read_u32(bytes, at)?;
            at += 4;
        }
        let size = if flags & 0x200 != 0 {
            let value = read_u32(bytes, at)?;
            at += 4;
            value
        } else {
            tfhd_sample_size
        };
        if flags & 0x400 != 0 {
            read_u32(bytes, at)?;
            at += 4;
        }
        if flags & 0x800 != 0 {
            read_u32(bytes, at)?;
            at += 4;
        }
        if size == 0 {
            return Err(CencError::InvalidSampleLayout);
        }
        sizes.push(size);
    }
    if at != trun.end {
        return Err(CencError::InvalidBox("unexpected bytes after trun samples"));
    }
    Ok((data_offset, sizes))
}

fn parse_senc(
    bytes: &[u8],
    senc: BoxHeader,
    track: &CencTrack,
    sizes: &[u32],
) -> Result<Vec<CencSample>, CencError> {
    let (version, flags, mut at) = full_box_version_flags(bytes, senc)?;
    if version != 0 || flags & !2 != 0 {
        return Err(CencError::Unsupported("senc full-box version or flags"));
    }
    let sample_count =
        usize::try_from(read_u32(bytes, at)?).map_err(|_| CencError::InvalidSampleLayout)?;
    at += 4;
    if sample_count != sizes.len() {
        return Err(CencError::SampleCountMismatch);
    }
    if sample_count > MAX_CLASSIC_SAMPLES {
        return Err(CencError::Unsupported("CENC sample table is too large"));
    }
    let mut samples = Vec::with_capacity(sample_count);
    for &sample_size in sizes {
        let iv = if track.iv_size == 0 {
            track.constant_iv.clone().ok_or(CencError::InvalidIv)?
        } else {
            let end = at
                .checked_add(usize::from(track.iv_size))
                .ok_or(CencError::TruncatedBox)?;
            let iv = bytes.get(at..end).ok_or(CencError::TruncatedBox)?.to_vec();
            at = end;
            iv
        };
        let mut subsamples = Vec::new();
        if flags & 2 != 0 {
            let pair_count = usize::from(read_u16(bytes, at)?);
            at += 2;
            for _ in 0..pair_count {
                let clear_bytes = read_u16(bytes, at)?;
                let protected_bytes = read_u32(bytes, at + 2)?;
                at = at.checked_add(6).ok_or(CencError::TruncatedBox)?;
                subsamples.push(CencSubsample {
                    clear_bytes,
                    protected_bytes,
                });
            }
        }
        samples.push(CencSample {
            sample_index: 0,
            byte_range: CencByteRange {
                offset: 0,
                length: u64::from(sample_size),
            },
            iv,
            subsamples,
            decode_time_ticks: 0,
            duration_ticks: 0,
        });
    }
    if at != senc.end {
        return Err(CencError::InvalidBox("unexpected bytes after senc samples"));
    }
    Ok(samples)
}

fn checked_add_signed(base: u64, offset: i32) -> Result<u64, CencError> {
    if offset >= 0 {
        base.checked_add(offset as u64)
    } else {
        base.checked_sub(offset.unsigned_abs() as u64)
    }
    .ok_or(CencError::InvalidSampleLayout)
}

fn parse_traf(
    bytes: &[u8],
    traf: BoxHeader,
    track: &CencTrack,
    moof_offset: u64,
    media_data_range: CencByteRange,
) -> Result<Option<CencFragment>, CencError> {
    let traf_children = children(bytes, traf)?;
    let tfhd = traf_children
        .iter()
        .copied()
        .find(|child| child.is(b"tfhd"))
        .ok_or(CencError::MissingProtectionData)?;
    let Some((base_data_offset, default_sample_size)) =
        parse_tfhd(bytes, tfhd, track, moof_offset)?
    else {
        return Ok(None);
    };
    if traf_children
        .iter()
        .any(|child| child.is(b"sgpd") || child.is(b"sbgp"))
    {
        return Err(CencError::Unsupported("sample-group encryption overrides"));
    }
    let senc = traf_children
        .iter()
        .copied()
        .find(|child| child.is(b"senc"))
        .ok_or_else(|| {
            if traf_children
                .iter()
                .any(|child| child.is(b"saiz") || child.is(b"saio"))
            {
                CencError::Unsupported("external saiz/saio auxiliary data")
            } else {
                CencError::MissingProtectionData
            }
        })?;
    let truns: Vec<_> = traf_children
        .iter()
        .copied()
        .filter(|child| child.is(b"trun"))
        .collect();
    if truns.is_empty() {
        return Err(CencError::MissingProtectionData);
    }

    let mut sample_sizes = Vec::new();
    let mut runs = Vec::with_capacity(truns.len());
    let mut next_sample_offset = None;
    for trun in truns {
        let (data_offset, sizes) = parse_trun_sizes(bytes, trun, default_sample_size)?;
        let run_offset = match data_offset {
            Some(offset) => checked_add_signed(base_data_offset, offset)?,
            None if runs.is_empty() => base_data_offset,
            None => next_sample_offset.ok_or(CencError::InvalidSampleLayout)?,
        };
        let run_size = sizes.iter().try_fold(0u64, |total, size| {
            total
                .checked_add(u64::from(*size))
                .ok_or(CencError::InvalidSampleLayout)
        })?;
        next_sample_offset = Some(
            run_offset
                .checked_add(run_size)
                .ok_or(CencError::InvalidSampleLayout)?,
        );
        sample_sizes.extend(sizes.iter().copied());
        runs.push((run_offset, sizes));
        if sample_sizes.len() > MAX_SAMPLES_PER_RUN {
            return Err(CencError::Unsupported("too many samples in traf"));
        }
    }
    let mut samples = parse_senc(bytes, senc, track, &sample_sizes)?;
    let media_end = media_data_range
        .offset
        .checked_add(media_data_range.length)
        .ok_or(CencError::InvalidSampleLayout)?;
    let mut sample_index = 0;
    for (mut offset, sizes) in runs {
        for size in sizes {
            let sample_end = offset
                .checked_add(u64::from(size))
                .ok_or(CencError::InvalidSampleLayout)?;
            if offset < media_data_range.offset || sample_end > media_end {
                return Err(CencError::InvalidSampleLayout);
            }
            let sample = samples
                .get_mut(sample_index)
                .ok_or(CencError::SampleCountMismatch)?;
            sample.byte_range.offset = offset;
            offset = sample_end;
            sample_index += 1;
        }
    }
    if sample_index != samples.len() {
        return Err(CencError::SampleCountMismatch);
    }
    Ok(Some(CencFragment {
        track_id: track.track_id,
        samples,
    }))
}

/// Parse a complete fragmented-MP4 initialization section or HTTP Range
/// buffer containing one or more moof/mdat pairs. absolute_start is the file
/// offset represented by byte zero in fragment_bytes.
pub fn parse_cenc_fragment(
    track: &CencTrack,
    fragment_bytes: &[u8],
    absolute_start: u64,
) -> Result<CencFragment, CencError> {
    let mut boxes = Vec::new();
    let mut at = 0usize;
    while at < fragment_bytes.len() {
        let current = parse_box(fragment_bytes, at, fragment_bytes.len())?;
        if current.end <= at {
            return Err(CencError::InvalidBox("top-level box does not advance"));
        }
        boxes.push(current);
        at = current.end;
    }
    let mut samples = Vec::new();
    let mut found_audio_traf = false;
    for (index, moof) in boxes
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, child)| child.is(b"moof"))
    {
        let media_data = boxes
            .iter()
            .copied()
            .skip(index + 1)
            .take_while(|child| !child.is(b"moof"))
            .find(|child| child.is(b"mdat"))
            .ok_or(CencError::MissingProtectionData)?;
        let moof_offset = absolute_start
            .checked_add(u64::try_from(moof.start).map_err(|_| CencError::InvalidSampleLayout)?)
            .ok_or(CencError::InvalidSampleLayout)?;
        let media_offset = absolute_start
            .checked_add(
                u64::try_from(media_data.body).map_err(|_| CencError::InvalidSampleLayout)?,
            )
            .ok_or(CencError::InvalidSampleLayout)?;
        let media_end = absolute_start
            .checked_add(u64::try_from(media_data.end).map_err(|_| CencError::InvalidSampleLayout)?)
            .ok_or(CencError::InvalidSampleLayout)?;
        let media_data_range = CencByteRange {
            offset: media_offset,
            length: media_end
                .checked_sub(media_offset)
                .ok_or(CencError::InvalidSampleLayout)?,
        };
        let mut found_audio_traf_in_moof = false;
        for traf in children(fragment_bytes, moof)?
            .into_iter()
            .filter(|child| child.is(b"traf"))
        {
            if let Some(fragment) =
                parse_traf(fragment_bytes, traf, track, moof_offset, media_data_range)?
            {
                if found_audio_traf_in_moof {
                    return Err(CencError::Unsupported("duplicate audio traf in moof"));
                }
                found_audio_traf_in_moof = true;
                samples.extend(fragment.samples);
            }
        }
        found_audio_traf |= found_audio_traf_in_moof;
    }
    if !found_audio_traf || samples.is_empty() {
        return Err(CencError::TrackNotFound);
    }
    Ok(CencFragment {
        track_id: track.track_id,
        samples,
    })
}

fn parse_classic_sample_sizes(bytes: &[u8], stbl: BoxHeader) -> Result<Vec<u32>, CencError> {
    let children = children(bytes, stbl)?;
    let stsz = children.iter().copied().find(|child| child.is(b"stsz"));
    let stz2 = children.iter().copied().find(|child| child.is(b"stz2"));
    match (stsz, stz2) {
        (Some(_), Some(_)) => Err(CencError::Unsupported(
            "both stsz and stz2 are present in the same stbl",
        )),
        (None, None) => Err(CencError::MissingProtectionData),
        (Some(stsz), None) => {
            let (version, flags, payload) = full_box_version_flags(bytes, stsz)?;
            if version != 0 || flags != 0 {
                return Err(CencError::Unsupported("stsz full-box version or flags"));
            }
            let default_size = read_u32(bytes, payload)?;
            let sample_count = usize::try_from(read_u32(bytes, payload + 4)?)
                .map_err(|_| CencError::InvalidSampleLayout)?;
            if sample_count > MAX_CLASSIC_SAMPLES {
                return Err(CencError::Unsupported(
                    "classic MP4 sample table is too large",
                ));
            }
            let mut sizes = Vec::with_capacity(sample_count);
            if default_size != 0 {
                if payload.checked_add(8).ok_or(CencError::TruncatedBox)? != stsz.end {
                    return Err(CencError::InvalidBox(
                        "unexpected per-sample sizes after stsz default size",
                    ));
                }
                sizes.resize(sample_count, default_size);
            } else {
                let entries_start = payload.checked_add(8).ok_or(CencError::TruncatedBox)?;
                let entries_bytes = sample_count
                    .checked_mul(4)
                    .ok_or(CencError::InvalidSampleLayout)?;
                if entries_start
                    .checked_add(entries_bytes)
                    .ok_or(CencError::TruncatedBox)?
                    != stsz.end
                {
                    return Err(CencError::TruncatedBox);
                }
                for index in 0..sample_count {
                    sizes.push(read_u32(bytes, entries_start + index * 4)?);
                }
            }
            if sizes.contains(&0) {
                return Err(CencError::InvalidSampleLayout);
            }
            Ok(sizes)
        }
        (None, Some(stz2)) => {
            let (version, flags, payload) = full_box_version_flags(bytes, stz2)?;
            if version != 0
                || flags != 0
                || payload.checked_add(8).ok_or(CencError::TruncatedBox)? > stz2.end
            {
                return Err(CencError::InvalidBox("invalid stz2 full box"));
            }
            if bytes[payload..payload + 3] != [0, 0, 0] {
                return Err(CencError::InvalidBox("stz2 reserved bytes must be zero"));
            }
            let field_size = bytes[payload + 3];
            let sample_count = usize::try_from(read_u32(bytes, payload + 4)?)
                .map_err(|_| CencError::InvalidSampleLayout)?;
            if sample_count > MAX_CLASSIC_SAMPLES {
                return Err(CencError::Unsupported(
                    "classic MP4 sample table is too large",
                ));
            }
            let values_start = payload + 8;
            let expected_values_size = match field_size {
                4 => sample_count.div_ceil(2),
                8 => sample_count,
                16 => sample_count
                    .checked_mul(2)
                    .ok_or(CencError::InvalidSampleLayout)?,
                _ => {
                    return Err(CencError::Unsupported(
                        "stz2 field size must be 4, 8, or 16",
                    ))
                }
            };
            if values_start
                .checked_add(expected_values_size)
                .ok_or(CencError::TruncatedBox)?
                != stz2.end
            {
                return Err(CencError::TruncatedBox);
            }
            let mut sizes = Vec::with_capacity(sample_count);
            for index in 0..sample_count {
                let size = match field_size {
                    4 => {
                        let packed = bytes[values_start + index / 2];
                        u32::from(if index % 2 == 0 {
                            packed >> 4
                        } else {
                            packed & 0x0f
                        })
                    }
                    8 => u32::from(bytes[values_start + index]),
                    16 => u32::from(read_u16(bytes, values_start + index * 2)?),
                    _ => unreachable!(),
                };
                if size == 0 {
                    return Err(CencError::InvalidSampleLayout);
                }
                sizes.push(size);
            }
            Ok(sizes)
        }
    }
}

fn parse_classic_chunk_offsets(bytes: &[u8], stbl: BoxHeader) -> Result<Vec<u64>, CencError> {
    let children = children(bytes, stbl)?;
    let stco = children.iter().copied().find(|child| child.is(b"stco"));
    let co64 = children.iter().copied().find(|child| child.is(b"co64"));
    let (offsets_box, wide) = match (stco, co64) {
        (Some(_), Some(_)) => {
            return Err(CencError::Unsupported("both stco and co64 are present"));
        }
        (Some(offsets_box), None) => (offsets_box, false),
        (None, Some(offsets_box)) => (offsets_box, true),
        (None, None) => return Err(CencError::MissingProtectionData),
    };
    let (version, flags, payload) = full_box_version_flags(bytes, offsets_box)?;
    if version != 0 || flags != 0 {
        return Err(CencError::Unsupported(
            "stco/co64 full-box version or flags",
        ));
    }
    let chunk_count =
        usize::try_from(read_u32(bytes, payload)?).map_err(|_| CencError::InvalidSampleLayout)?;
    if chunk_count == 0 || chunk_count > MAX_CLASSIC_CHUNKS {
        return Err(CencError::InvalidSampleLayout);
    }
    let entry_size = if wide { 8usize } else { 4usize };
    let entries_start = payload.checked_add(4).ok_or(CencError::TruncatedBox)?;
    let entries_size = chunk_count
        .checked_mul(entry_size)
        .ok_or(CencError::InvalidSampleLayout)?;
    if entries_start
        .checked_add(entries_size)
        .ok_or(CencError::TruncatedBox)?
        != offsets_box.end
    {
        return Err(CencError::TruncatedBox);
    }
    let mut offsets = Vec::with_capacity(chunk_count);
    for index in 0..chunk_count {
        let offset = if wide {
            read_u64(bytes, entries_start + index * entry_size)?
        } else {
            u64::from(read_u32(bytes, entries_start + index * entry_size)?)
        };
        offsets.push(offset);
    }
    Ok(offsets)
}

fn parse_classic_sample_to_chunk(
    bytes: &[u8],
    stbl: BoxHeader,
    chunk_count: usize,
) -> Result<Vec<ClassicSampleToChunk>, CencError> {
    let stsc = children(bytes, stbl)?
        .into_iter()
        .find(|child| child.is(b"stsc"))
        .ok_or(CencError::MissingProtectionData)?;
    let (version, flags, payload) = full_box_version_flags(bytes, stsc)?;
    if version != 0 || flags != 0 {
        return Err(CencError::Unsupported("stsc full-box version or flags"));
    }
    let entry_count =
        usize::try_from(read_u32(bytes, payload)?).map_err(|_| CencError::InvalidSampleLayout)?;
    if entry_count == 0 || entry_count > MAX_CLASSIC_CHUNKS {
        return Err(CencError::InvalidSampleLayout);
    }
    let entries_start = payload.checked_add(4).ok_or(CencError::TruncatedBox)?;
    let entries_size = entry_count
        .checked_mul(12)
        .ok_or(CencError::InvalidSampleLayout)?;
    if entries_start
        .checked_add(entries_size)
        .ok_or(CencError::TruncatedBox)?
        != stsc.end
    {
        return Err(CencError::TruncatedBox);
    }
    let mut entries = Vec::with_capacity(entry_count);
    for index in 0..entry_count {
        let at = entries_start + index * 12;
        let entry = ClassicSampleToChunk {
            first_chunk: read_u32(bytes, at)?,
            samples_per_chunk: read_u32(bytes, at + 4)?,
            sample_description_index: read_u32(bytes, at + 8)?,
        };
        if entry.first_chunk == 0
            || entry.samples_per_chunk == 0
            || entry.sample_description_index != 1
            || entries
                .last()
                .is_some_and(|previous: &ClassicSampleToChunk| {
                    previous.first_chunk >= entry.first_chunk
                })
        {
            return Err(CencError::InvalidSampleLayout);
        }
        entries.push(entry);
    }
    if entries.first().map(|entry| entry.first_chunk) != Some(1)
        || entries.last().is_some_and(|entry| {
            usize::try_from(entry.first_chunk).unwrap_or(usize::MAX) > chunk_count
        })
    {
        return Err(CencError::InvalidSampleLayout);
    }
    Ok(entries)
}

fn parse_classic_sample_timing(
    bytes: &[u8],
    stbl: BoxHeader,
    sample_count: usize,
) -> Result<Vec<(u64, u32)>, CencError> {
    let stts = children(bytes, stbl)?
        .into_iter()
        .find(|child| child.is(b"stts"))
        .ok_or(CencError::MissingProtectionData)?;
    let (version, flags, payload) = full_box_version_flags(bytes, stts)?;
    if version != 0 || flags != 0 {
        return Err(CencError::Unsupported("stts full-box version or flags"));
    }
    let entry_count =
        usize::try_from(read_u32(bytes, payload)?).map_err(|_| CencError::InvalidSampleLayout)?;
    if entry_count == 0 || entry_count > MAX_CLASSIC_SAMPLES {
        return Err(CencError::InvalidSampleLayout);
    }
    let entries_start = payload.checked_add(4).ok_or(CencError::TruncatedBox)?;
    let entries_size = entry_count
        .checked_mul(8)
        .ok_or(CencError::InvalidSampleLayout)?;
    if entries_start
        .checked_add(entries_size)
        .ok_or(CencError::TruncatedBox)?
        != stts.end
    {
        return Err(CencError::TruncatedBox);
    }
    let mut timings = Vec::with_capacity(sample_count);
    let mut decode_time = 0u64;
    for index in 0..entry_count {
        let at = entries_start + index * 8;
        let run = ClassicSampleTiming {
            count: read_u32(bytes, at)?,
            duration: read_u32(bytes, at + 4)?,
        };
        let count = usize::try_from(run.count).map_err(|_| CencError::InvalidSampleLayout)?;
        if count == 0
            || run.duration == 0
            || timings
                .len()
                .checked_add(count)
                .is_none_or(|n| n > sample_count)
        {
            return Err(CencError::InvalidSampleLayout);
        }
        for _ in 0..count {
            timings.push((decode_time, run.duration));
            decode_time = decode_time
                .checked_add(u64::from(run.duration))
                .ok_or(CencError::InvalidSampleLayout)?;
        }
    }
    if timings.len() != sample_count {
        return Err(CencError::SampleCountMismatch);
    }
    Ok(timings)
}

fn mdat_ranges_contain_sample(
    mdat_payload_ranges: &[CencByteRange],
    offset: u64,
    size: u32,
) -> Result<bool, CencError> {
    let sample_end = offset
        .checked_add(u64::from(size))
        .ok_or(CencError::InvalidSampleLayout)?;
    Ok(mdat_payload_ranges.iter().any(|range| {
        range
            .offset
            .checked_add(range.length)
            .is_some_and(|range_end| offset >= range.offset && sample_end <= range_end)
    }))
}

/// Parse a classic MP4 moov section using the file size and absolute payload
/// ranges for each top-level mdat. This supports opening only a byte range for
/// moov. KID validation is optional. Returned sample ranges remain absolute
/// offsets into the original MP4 file.
pub fn parse_cenc_classic_moov(
    moov_bytes: &[u8],
    file_size: u64,
    mdat_payload_ranges: &[CencByteRange],
    expected_key_id: Option<&[u8; 16]>,
) -> Result<CencClassicMp4, CencError> {
    if moov_bytes.len() > MAX_CLASSIC_MOOV_BYTES {
        return Err(CencError::Unsupported("classic MP4 moov exceeds 16 MiB"));
    }
    let moov = parse_box(moov_bytes, 0, moov_bytes.len())?;
    if !moov.is(b"moov") || moov.end != moov_bytes.len() {
        return Err(CencError::NotClassicMp4);
    }
    let mut previous_end = 0u64;
    for range in mdat_payload_ranges {
        if range.length == 0
            || range.offset < previous_end
            || range
                .offset
                .checked_add(range.length)
                .is_none_or(|range_end| range_end > file_size)
        {
            return Err(CencError::InvalidSampleLayout);
        }
        previous_end = range.offset + range.length;
    }
    if mdat_payload_ranges.is_empty() {
        return Err(CencError::MissingProtectionData);
    }
    let track = parse_cenc_track_with_optional_kid(moov_bytes, expected_key_id)?;
    if track.time_scale == 0 {
        return Err(CencError::InvalidBox("zero media timescale"));
    }
    let mut audio_traks = children(moov_bytes, moov)?
        .into_iter()
        .filter(|child| child.is(b"trak"))
        .filter_map(|child| match is_audio_track(moov_bytes, child) {
            Ok(true) => Some(Ok(child)),
            Ok(false) => None,
            Err(error) => Some(Err(error)),
        });
    let trak = audio_traks.next().ok_or(CencError::TrackNotFound)??;
    if audio_traks.next().is_some() {
        return Err(CencError::Unsupported("multiple audio tracks"));
    }
    let mdia = children(moov_bytes, trak)?
        .into_iter()
        .find(|child| child.is(b"mdia"))
        .ok_or(CencError::MissingProtectionData)?;
    let minf = children(moov_bytes, mdia)?
        .into_iter()
        .find(|child| child.is(b"minf"))
        .ok_or(CencError::MissingProtectionData)?;
    let stbl = children(moov_bytes, minf)?
        .into_iter()
        .find(|child| child.is(b"stbl"))
        .ok_or(CencError::MissingProtectionData)?;
    let stbl_boxes = children(moov_bytes, stbl)?;
    if stbl_boxes
        .iter()
        .any(|child| child.is(b"saiz") || child.is(b"saio"))
    {
        return Err(CencError::Unsupported("external saiz/saio auxiliary data"));
    }
    let sample_sizes = parse_classic_sample_sizes(moov_bytes, stbl)?;
    if sample_sizes.is_empty() {
        return Err(CencError::InvalidSampleLayout);
    }
    if sample_sizes
        .iter()
        .any(|size| *size > MAX_CLASSIC_SAMPLE_BYTES)
    {
        return Err(CencError::Unsupported("classic MP4 sample exceeds 1 MiB"));
    }
    let chunk_offsets = parse_classic_chunk_offsets(moov_bytes, stbl)?;
    let stsc = parse_classic_sample_to_chunk(moov_bytes, stbl, chunk_offsets.len())?;
    let timings = parse_classic_sample_timing(moov_bytes, stbl, sample_sizes.len())?;
    let senc = stbl_boxes
        .iter()
        .copied()
        .filter(|child| child.is(b"senc"))
        .collect::<Vec<_>>();
    if senc.len() != 1 {
        return Err(if senc.is_empty() {
            CencError::MissingProtectionData
        } else {
            CencError::Unsupported("multiple senc boxes in one audio stbl")
        });
    }
    let sample_sizes_u32 = sample_sizes.clone();
    let mut samples = parse_senc(moov_bytes, senc[0], &track, &sample_sizes_u32)?;

    let mut sample_index = 0usize;
    let mut stsc_index = 0usize;
    for (chunk_index, chunk_offset) in chunk_offsets.iter().copied().enumerate() {
        let chunk_number =
            u32::try_from(chunk_index + 1).map_err(|_| CencError::InvalidSampleLayout)?;
        while stsc_index + 1 < stsc.len() && stsc[stsc_index + 1].first_chunk <= chunk_number {
            stsc_index += 1;
        }
        let entry = stsc[stsc_index];
        if chunk_number < entry.first_chunk {
            return Err(CencError::InvalidSampleLayout);
        }
        let mut offset = chunk_offset;
        for _ in 0..entry.samples_per_chunk {
            let size = *sample_sizes
                .get(sample_index)
                .ok_or(CencError::SampleCountMismatch)?;
            if !mdat_ranges_contain_sample(mdat_payload_ranges, offset, size)? {
                return Err(CencError::InvalidSampleLayout);
            }
            let (decode_time_ticks, duration_ticks) = *timings
                .get(sample_index)
                .ok_or(CencError::SampleCountMismatch)?;
            let sample = samples
                .get_mut(sample_index)
                .ok_or(CencError::SampleCountMismatch)?;
            sample.sample_index =
                u64::try_from(sample_index).map_err(|_| CencError::InvalidSampleLayout)?;
            sample.byte_range.offset = offset;
            sample.decode_time_ticks = decode_time_ticks;
            sample.duration_ticks = duration_ticks;
            validate_subsamples(
                usize::try_from(size).map_err(|_| CencError::InvalidSampleLayout)?,
                &sample.subsamples,
            )?;
            offset = offset
                .checked_add(u64::from(size))
                .ok_or(CencError::InvalidSampleLayout)?;
            sample_index += 1;
        }
    }
    if sample_index != sample_sizes.len() || sample_index != samples.len() {
        return Err(CencError::SampleCountMismatch);
    }
    Ok(CencClassicMp4 {
        time_scale: track.time_scale,
        track,
        samples,
    })
}

/// Parse classic, non-fragmented CENC audio sample tables from a complete file.
pub fn parse_cenc_classic_mp4(
    file_bytes: &[u8],
    expected_key_id: &[u8; 16],
) -> Result<CencClassicMp4, CencError> {
    parse_cenc_classic_mp4_with_optional_kid(file_bytes, Some(expected_key_id))
}

/// Parse a classic MP4 sample table from a complete file and optionally
/// validate the KID embedded in its tenc sample description.
pub fn parse_cenc_classic_mp4_with_optional_kid(
    file_bytes: &[u8],
    expected_key_id: Option<&[u8; 16]>,
) -> Result<CencClassicMp4, CencError> {
    let mut moov = None;
    let mut media_data_ranges = Vec::new();
    let mut at = 0usize;
    while at < file_bytes.len() {
        let current = parse_box(file_bytes, at, file_bytes.len())?;
        if current.is(b"moof") {
            return Err(CencError::NotClassicMp4);
        }
        if current.is(b"moov") {
            if moov.is_some() {
                return Err(CencError::Unsupported("multiple top-level moov boxes"));
            }
            moov = Some(&file_bytes[current.start..current.end]);
        } else if current.is(b"mdat") {
            media_data_ranges.push(CencByteRange {
                offset: u64::try_from(current.body).map_err(|_| CencError::InvalidSampleLayout)?,
                length: u64::try_from(current.end - current.body)
                    .map_err(|_| CencError::InvalidSampleLayout)?,
            });
        }
        at = current.end;
    }
    let moov = moov.ok_or(CencError::NotClassicMp4)?;
    parse_cenc_classic_moov(
        moov,
        u64::try_from(file_bytes.len()).map_err(|_| CencError::InvalidSampleLayout)?,
        &media_data_ranges,
        expected_key_id,
    )
}

/// Parse either classic sample tables or fragmented moof/senc data and return
/// a common indexed representation. Classic files are represented by one
/// CencFragment so existing sample iteration remains uniform.
pub fn parse_cenc_mp4(file_bytes: &[u8], expected_key_id: &[u8; 16]) -> Result<CencMp4, CencError> {
    let track = parse_cenc_track(file_bytes, expected_key_id)?;
    let mut top_level = Vec::new();
    let mut at = 0usize;
    while at < file_bytes.len() {
        let current = parse_box(file_bytes, at, file_bytes.len())?;
        top_level.push(current);
        at = current.end;
    }
    if !top_level.iter().any(|current| current.is(b"moof")) {
        let classic = parse_cenc_classic_mp4(file_bytes, expected_key_id)?;
        return Ok(CencMp4 {
            track,
            fragments: vec![CencFragment {
                track_id: classic.track.track_id,
                samples: classic.samples,
            }],
        });
    }
    let mut fragments = Vec::new();
    for (index, moof) in top_level
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, current)| current.is(b"moof"))
    {
        let mdat = top_level
            .iter()
            .copied()
            .skip(index + 1)
            .take_while(|current| !current.is(b"moof"))
            .find(|current| current.is(b"mdat"))
            .ok_or(CencError::MissingProtectionData)?;
        fragments.push(parse_cenc_fragment(
            &track,
            &file_bytes[moof.start..mdat.end],
            u64::try_from(moof.start).map_err(|_| CencError::InvalidSampleLayout)?,
        )?);
    }
    if fragments.is_empty() {
        return Err(CencError::TrackNotFound);
    }
    Ok(CencMp4 { track, fragments })
}

fn normalized_counter(iv: &[u8]) -> Result<[u8; 16], CencError> {
    let mut counter = [0u8; 16];
    match iv.len() {
        8 => counter[..8].copy_from_slice(iv),
        16 => counter.copy_from_slice(iv),
        _ => return Err(CencError::InvalidIv),
    }
    Ok(counter)
}

fn validate_subsamples(sample_size: usize, subsamples: &[CencSubsample]) -> Result<(), CencError> {
    if subsamples.is_empty() {
        return Ok(());
    }
    let covered = subsamples.iter().try_fold(0usize, |total, subsample| {
        let clear = usize::from(subsample.clear_bytes);
        let protected = usize::try_from(subsample.protected_bytes)
            .map_err(|_| CencError::InvalidSubsampleMap)?;
        total
            .checked_add(clear)
            .and_then(|value| value.checked_add(protected))
            .ok_or(CencError::InvalidSubsampleMap)
    })?;
    if covered != sample_size {
        return Err(CencError::InvalidSubsampleMap);
    }
    Ok(())
}

/// Decrypt one complete sample in place. A fresh CTR state is initialized
/// from the sample IV on each call, so seek and request order do not matter.
pub fn decrypt_sample_in_place(
    track: &CencTrack,
    key: &CencKey,
    sample: &CencSample,
    sample_bytes: &mut [u8],
) -> Result<(), CencError> {
    if key.key_id != track.key_id {
        return Err(CencError::KeyIdMismatch);
    }
    if u64::try_from(sample_bytes.len()).map_err(|_| CencError::InvalidSampleLayout)?
        != sample.byte_range.length
    {
        return Err(CencError::InvalidSampleLayout);
    }
    if track.iv_size == 0 {
        if track.constant_iv.as_deref() != Some(sample.iv.as_slice()) {
            return Err(CencError::InvalidIv);
        }
    } else if sample.iv.len() != usize::from(track.iv_size) {
        return Err(CencError::InvalidIv);
    }
    validate_subsamples(sample_bytes.len(), &sample.subsamples)?;
    let counter = normalized_counter(&sample.iv)?;
    let mut cipher = Aes128Ctr::new((&key.key).into(), (&counter).into());
    if sample.subsamples.is_empty() {
        cipher.apply_keystream(sample_bytes);
        return Ok(());
    }
    let mut at = 0usize;
    for subsample in &sample.subsamples {
        at += usize::from(subsample.clear_bytes);
        let encrypted_size = usize::try_from(subsample.protected_bytes)
            .map_err(|_| CencError::InvalidSubsampleMap)?;
        let end = at
            .checked_add(encrypted_size)
            .ok_or(CencError::InvalidSubsampleMap)?;
        cipher.apply_keystream(
            sample_bytes
                .get_mut(at..end)
                .ok_or(CencError::InvalidSubsampleMap)?,
        );
        at = end;
    }
    Ok(())
}

/// Decrypt a fetched byte range in place when it contains a complete sample.
/// CTR starts from the sample IV rather than from the HTTP Range offset.
pub fn decrypt_sample_range_in_place(
    track: &CencTrack,
    key: &CencKey,
    sample: &CencSample,
    range_start: u64,
    range_bytes: &mut [u8],
) -> Result<(), CencError> {
    let range_end = range_start
        .checked_add(u64::try_from(range_bytes.len()).map_err(|_| CencError::InvalidSampleLayout)?)
        .ok_or(CencError::InvalidSampleLayout)?;
    let sample_start = sample.byte_range.offset;
    let sample_end = sample_start
        .checked_add(sample.byte_range.length)
        .ok_or(CencError::InvalidSampleLayout)?;
    if range_start > sample_start || range_end < sample_end {
        return Err(CencError::RangeDoesNotCoverSample);
    }
    let start =
        usize::try_from(sample_start - range_start).map_err(|_| CencError::InvalidSampleLayout)?;
    let length =
        usize::try_from(sample.byte_range.length).map_err(|_| CencError::InvalidSampleLayout)?;
    let end = start
        .checked_add(length)
        .ok_or(CencError::InvalidSampleLayout)?;
    let sample_bytes = range_bytes
        .get_mut(start..end)
        .ok_or(CencError::RangeDoesNotCoverSample)?;
    decrypt_sample_in_place(track, key, sample, sample_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let length = u32::try_from(body.len() + 8).unwrap();
        let mut result = Vec::with_capacity(body.len() + 8);
        result.extend_from_slice(&length.to_be_bytes());
        result.extend_from_slice(kind);
        result.extend_from_slice(body);
        result
    }

    fn full_box(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
        let mut payload = Vec::with_capacity(body.len() + 4);
        payload.push(version);
        payload.push((flags >> 16) as u8);
        payload.push((flags >> 8) as u8);
        payload.push(flags as u8);
        payload.extend_from_slice(body);
        mp4_box(kind, &payload)
    }

    fn init_segment(key_id: [u8; 16], iv_size: u8, version: u8) -> Vec<u8> {
        init_segment_with_format(key_id, iv_size, version, *b"mp4a", true)
    }

    fn init_segment_with_format(
        key_id: [u8; 16],
        iv_size: u8,
        version: u8,
        sample_format: [u8; 4],
        fragmented: bool,
    ) -> Vec<u8> {
        let mut tenc_body = vec![0];
        if version == 1 {
            tenc_body.push(0);
        }
        tenc_body.push(1);
        tenc_body.push(iv_size);
        tenc_body.extend_from_slice(&key_id);
        if iv_size == 0 {
            tenc_body.push(8);
            tenc_body.extend_from_slice(&[0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17]);
        }
        let tenc = full_box(b"tenc", version, 0, &tenc_body);
        let schi = mp4_box(b"schi", &tenc);
        let mut schm_body = b"cenc".to_vec();
        schm_body.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        let schm = full_box(b"schm", 0, 0, &schm_body);
        let frma = mp4_box(b"frma", &sample_format);
        let mut sinf_children = frma;
        sinf_children.extend_from_slice(&schm);
        sinf_children.extend_from_slice(&schi);
        let sinf = mp4_box(b"sinf", &sinf_children);

        let mut audio_sample_entry = vec![0; 28];
        audio_sample_entry[6..8].copy_from_slice(&1u16.to_be_bytes());
        audio_sample_entry.extend_from_slice(&sinf);
        let enca = mp4_box(b"enca", &audio_sample_entry);
        let mut stsd_body = 1u32.to_be_bytes().to_vec();
        stsd_body.extend_from_slice(&enca);
        let stsd = full_box(b"stsd", 0, 0, &stsd_body);

        let mut mdhd_body = 0u32.to_be_bytes().to_vec();
        mdhd_body.extend_from_slice(&0u32.to_be_bytes());
        mdhd_body.extend_from_slice(&44_100u32.to_be_bytes());
        mdhd_body.extend_from_slice(&0u32.to_be_bytes());
        mdhd_body.extend_from_slice(&0x55c4u16.to_be_bytes());
        mdhd_body.extend_from_slice(&0u16.to_be_bytes());
        let mdhd = full_box(b"mdhd", 0, 0, &mdhd_body);
        let stbl = mp4_box(b"stbl", &stsd);
        let data_reference = full_box(b"url ", 0, 1, &[]);
        let mut dref_body = 1u32.to_be_bytes().to_vec();
        dref_body.extend_from_slice(&data_reference);
        let dref = full_box(b"dref", 0, 0, &dref_body);
        let dinf = mp4_box(b"dinf", &dref);
        let mut minf_children = dinf;
        minf_children.extend_from_slice(&stbl);
        let minf = mp4_box(b"minf", &minf_children);

        let mut hdlr_body = 0u32.to_be_bytes().to_vec();
        hdlr_body.extend_from_slice(b"soun");
        hdlr_body.extend_from_slice(&[0; 12]);
        let hdlr = full_box(b"hdlr", 0, 0, &hdlr_body);
        let mut mdia_children = hdlr;
        mdia_children.extend_from_slice(&mdhd);
        mdia_children.extend_from_slice(&minf);
        let mdia = mp4_box(b"mdia", &mdia_children);

        let mut tkhd_body = [0u32, 0, 9]
            .into_iter()
            .flat_map(u32::to_be_bytes)
            .collect::<Vec<_>>();
        tkhd_body.extend_from_slice(&[0; 60]);
        let tkhd = full_box(b"tkhd", 0, 3, &tkhd_body);
        let mut trak_children = tkhd;
        trak_children.extend_from_slice(&mdia);
        let trak = mp4_box(b"trak", &trak_children);

        let mut moov_children = trak;
        if fragmented {
            let trex_body = [9u32, 1, 1024, 0, 0]
                .into_iter()
                .flat_map(u32::to_be_bytes)
                .collect::<Vec<_>>();
            let trex = full_box(b"trex", 0, 0, &trex_body);
            let mvex = mp4_box(b"mvex", &trex);
            moov_children.extend_from_slice(&mvex);
        }
        let moov = mp4_box(b"moov", &moov_children);
        let mut ftyp_body = b"M4A ".to_vec();
        ftyp_body.extend_from_slice(&0u32.to_be_bytes());
        ftyp_body.extend_from_slice(b"M4A isom");
        let ftyp = mp4_box(b"ftyp", &ftyp_body);
        let mut result = ftyp;
        result.extend_from_slice(&moov);
        result
    }

    fn make_fragment(
        init_bytes: &[u8],
        key: [u8; 16],
        key_id: [u8; 16],
        samples: &[(Vec<u8>, Vec<u8>, Vec<CencSubsample>)],
    ) -> Vec<u8> {
        let mut senc_body = u32::try_from(samples.len()).unwrap().to_be_bytes().to_vec();
        for (_, iv, subsamples) in samples {
            senc_body.extend_from_slice(iv);
            senc_body.extend_from_slice(&u16::try_from(subsamples.len()).unwrap().to_be_bytes());
            for subsample in subsamples {
                senc_body.extend_from_slice(&subsample.clear_bytes.to_be_bytes());
                senc_body.extend_from_slice(&subsample.protected_bytes.to_be_bytes());
            }
        }
        let senc = full_box(b"senc", 0, 2, &senc_body);
        let tfhd = full_box(b"tfhd", 0, 0x020000, &9u32.to_be_bytes());
        let mut trun_body = u32::try_from(samples.len()).unwrap().to_be_bytes().to_vec();
        trun_body.extend_from_slice(&[0; 4]);
        for (plain, _, _) in samples {
            trun_body.extend_from_slice(&u32::try_from(plain.len()).unwrap().to_be_bytes());
        }
        let trun = full_box(b"trun", 0, 0x000201, &trun_body);
        let mut traf_children = tfhd;
        traf_children.extend_from_slice(&trun);
        traf_children.extend_from_slice(&senc);
        let traf = mp4_box(b"traf", &traf_children);
        let mfhd = full_box(b"mfhd", 0, 0, &1u32.to_be_bytes());
        let mut moof_children = mfhd;
        moof_children.extend_from_slice(&traf);
        let mut moof = mp4_box(b"moof", &moof_children);
        let trun_header = {
            let moof_header = parse_box(&moof, 0, moof.len()).unwrap();
            let traf_header = children(&moof, moof_header).unwrap()[1];
            children(&moof, traf_header).unwrap()[1]
        };
        let data_offset = u32::try_from(moof.len() + 8).unwrap();
        moof[trun_header.body + 8..trun_header.body + 12]
            .copy_from_slice(&i32::try_from(data_offset).unwrap().to_be_bytes());

        let track = parse_cenc_track(init_bytes, &key_id).unwrap();
        let content_key = CencKey { key_id, key };
        let mut media_data = Vec::new();
        for (plain, iv, subsamples) in samples {
            let mut encrypted = plain.clone();
            let entry = CencSample {
                sample_index: 0,
                byte_range: CencByteRange {
                    offset: 0,
                    length: u64::try_from(encrypted.len()).unwrap(),
                },
                iv: iv.clone(),
                subsamples: subsamples.clone(),
                decode_time_ticks: 0,
                duration_ticks: 0,
            };
            decrypt_sample_in_place(&track, &content_key, &entry, &mut encrypted).unwrap();
            media_data.extend_from_slice(&encrypted);
        }
        let mdat = mp4_box(b"mdat", &media_data);
        let mut fragment = moof;
        fragment.extend_from_slice(&mdat);
        fragment
    }

    fn build_classic_file(fixture: ClassicFixture<'_>) -> Vec<u8> {
        let ClassicFixture {
            key,
            key_id,
            sample_format,
            iv_size,
            clear_samples,
            ivs,
            decode_durations,
            chunk_samples,
        } = fixture;
        assert_eq!(clear_samples.len(), ivs.len());
        assert_eq!(clear_samples.len(), decode_durations.len());
        assert!(matches!(iv_size, 8 | 16));
        let init = init_segment_with_format(key_id, iv_size, 0, sample_format, false);
        let moov = {
            let ftyp = parse_box(&init, 0, init.len()).unwrap();
            parse_box(&init, ftyp.end, init.len()).unwrap()
        };
        let trak = children(&init, moov)
            .unwrap()
            .into_iter()
            .find(|child| child.is(b"trak"))
            .unwrap();
        let mdia = children(&init, trak)
            .unwrap()
            .into_iter()
            .find(|child| child.is(b"mdia"))
            .unwrap();
        let minf = children(&init, mdia)
            .unwrap()
            .into_iter()
            .find(|child| child.is(b"minf"))
            .unwrap();
        let old_stbl = children(&init, minf)
            .unwrap()
            .into_iter()
            .find(|child| child.is(b"stbl"))
            .unwrap();
        let stsd = children(&init, old_stbl).unwrap()[0];
        let stsd = init[stsd.start..stsd.end].to_vec();

        let file_type = parse_box(&init, 0, init.len()).unwrap();
        let ftyp = init[..file_type.end].to_vec();
        let mdat_header_size = 8usize;

        let chunk_count = chunk_samples.len();
        assert_eq!(
            chunk_samples
                .iter()
                .map(|count| *count as usize)
                .sum::<usize>(),
            clear_samples.len()
        );
        let mut stsc_entries = Vec::new();
        for (chunk_index, &samples_per_chunk) in chunk_samples.iter().enumerate() {
            if samples_per_chunk == 0 {
                continue;
            }
            if chunk_index == 0 || chunk_samples[chunk_index - 1] != samples_per_chunk {
                stsc_entries
                    .extend_from_slice(&u32::try_from(chunk_index + 1).unwrap().to_be_bytes());
                stsc_entries.extend_from_slice(&samples_per_chunk.to_be_bytes());
                stsc_entries.extend_from_slice(&1u32.to_be_bytes());
            }
        }
        let stsc_count = u32::try_from(stsc_entries.len() / 12)
            .unwrap()
            .to_be_bytes();
        let mut stsc_body = stsc_count.to_vec();
        stsc_body.extend_from_slice(&stsc_entries);
        let stsc = full_box(b"stsc", 0, 0, &stsc_body);

        let mut sizes_body = Vec::new();
        sizes_body.extend_from_slice(&0u32.to_be_bytes());
        sizes_body.extend_from_slice(&u32::try_from(clear_samples.len()).unwrap().to_be_bytes());
        for sample in clear_samples {
            sizes_body.extend_from_slice(&u32::try_from(sample.len()).unwrap().to_be_bytes());
        }
        let stsz = full_box(b"stsz", 0, 0, &sizes_body);

        let mut time_entries: Vec<(u32, u32)> = Vec::new();
        for &duration in decode_durations {
            if duration == 0 {
                panic!("classic sample durations must be nonzero");
            }
            if let Some((count, previous_duration)) = time_entries.last_mut() {
                if *previous_duration == duration {
                    *count += 1;
                    continue;
                }
            }
            time_entries.push((1, duration));
        }
        let mut stts_body = u32::try_from(time_entries.len())
            .unwrap()
            .to_be_bytes()
            .to_vec();
        for (count, duration) in time_entries {
            stts_body.extend_from_slice(&count.to_be_bytes());
            stts_body.extend_from_slice(&duration.to_be_bytes());
        }
        let stts = full_box(b"stts", 0, 0, &stts_body);
        let mut senc_body = u32::try_from(clear_samples.len())
            .unwrap()
            .to_be_bytes()
            .to_vec();
        for iv in ivs {
            assert_eq!(iv.len(), usize::from(iv_size));
            senc_body.extend_from_slice(iv);
            senc_body.extend_from_slice(&0u16.to_be_bytes());
        }
        let senc = full_box(b"senc", 0, 2, &senc_body);
        let mut placeholder_offset_body =
            u32::try_from(chunk_count).unwrap().to_be_bytes().to_vec();
        for _ in 0..chunk_count {
            placeholder_offset_body.extend_from_slice(&0u32.to_be_bytes());
        }
        let placeholder_stco = full_box(b"stco", 0, 0, &placeholder_offset_body);
        let mut stbl_children = stsd;
        stbl_children.extend_from_slice(&stts);
        stbl_children.extend_from_slice(&stsc);
        stbl_children.extend_from_slice(&stsz);
        stbl_children.extend_from_slice(&placeholder_stco);
        stbl_children.extend_from_slice(&senc);
        let stbl = mp4_box(b"stbl", &stbl_children);
        let mut minf_children = Vec::new();
        for child in children(&init, minf).unwrap() {
            if child.is(b"stbl") {
                minf_children.extend_from_slice(&stbl);
            } else {
                minf_children.extend_from_slice(&init[child.start..child.end]);
            }
        }
        let minf = mp4_box(b"minf", &minf_children);
        let mut mdia_children = Vec::new();
        for child in children(&init, mdia).unwrap() {
            if child.is(b"minf") {
                mdia_children.extend_from_slice(&minf);
            } else {
                mdia_children.extend_from_slice(&init[child.start..child.end]);
            }
        }
        let mdia = mp4_box(b"mdia", &mdia_children);
        let mut trak_children = Vec::new();
        for child in children(&init, trak).unwrap() {
            if child.is(b"mdia") {
                trak_children.extend_from_slice(&mdia);
            } else {
                trak_children.extend_from_slice(&init[child.start..child.end]);
            }
        }
        let trak = mp4_box(b"trak", &trak_children);
        let mut moov_children = Vec::new();
        for child in children(&init, moov).unwrap() {
            if child.is(b"trak") {
                moov_children.extend_from_slice(&trak);
            }
        }
        let moov = mp4_box(b"moov", &moov_children);
        let first_sample_offset =
            u64::try_from(ftyp.len() + moov.len() + mdat_header_size).unwrap();
        let mut chunk_offsets = Vec::with_capacity(chunk_count);
        let mut sample_index = 0;
        let mut current_offset = first_sample_offset;
        for &samples_per_chunk in chunk_samples {
            chunk_offsets.push(u32::try_from(current_offset).unwrap());
            for _ in 0..samples_per_chunk {
                current_offset = current_offset
                    .checked_add(u64::try_from(clear_samples[sample_index].len()).unwrap())
                    .unwrap();
                sample_index += 1;
            }
        }
        let data_size = usize::try_from(current_offset - first_sample_offset).unwrap();
        let mdat_size = u32::try_from(mdat_header_size + data_size).unwrap();
        assert_eq!(
            usize::try_from(mdat_size).unwrap(),
            mdat_header_size + data_size
        );
        let mut moov_with_offsets = moov;
        let moov_header = parse_box(&moov_with_offsets, 0, moov_with_offsets.len()).unwrap();
        let stco = find_nested(&moov_with_offsets, moov_header, b"stco").unwrap()[0];
        for (index, offset) in chunk_offsets.iter().copied().enumerate() {
            let entry_at = stco.body + 8 + index * 4;
            moov_with_offsets[entry_at..entry_at + 4].copy_from_slice(&offset.to_be_bytes());
        }
        let mut encrypted_media = Vec::with_capacity(data_size);
        for (sample, iv) in clear_samples.iter().zip(ivs) {
            let mut encrypted = sample.clone();
            let counter = normalized_counter(iv).unwrap();
            let mut cipher = Aes128Ctr::new((&key).into(), (&counter).into());
            cipher.apply_keystream(&mut encrypted);
            encrypted_media.extend_from_slice(&encrypted);
        }
        let mdat = mp4_box(b"mdat", &encrypted_media);
        let mut file = ftyp;
        file.extend_from_slice(&moov_with_offsets);
        file.extend_from_slice(&mdat);
        file
    }

    struct ClassicFixture<'a> {
        key: [u8; 16],
        key_id: [u8; 16],
        sample_format: [u8; 4],
        iv_size: u8,
        clear_samples: &'a [Vec<u8>],
        ivs: &'a [Vec<u8>],
        decode_durations: &'a [u32],
        chunk_samples: &'a [u32],
    }

    fn known_key_and_kid() -> ([u8; 16], [u8; 16]) {
        (
            [
                0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6, 0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf,
                0x4f, 0x3c,
            ],
            [
                0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x76, 0x54, 0x32, 0x10, 0xfe, 0xdc,
                0xba, 0x98,
            ],
        )
    }

    fn extract_classic_moov_and_media_ranges(file: &[u8]) -> (Vec<u8>, Vec<CencByteRange>) {
        let mut moov = None;
        let mut mdat_ranges = Vec::new();
        let mut offset = 0;
        while offset < file.len() {
            let current = parse_box(file, offset, file.len()).unwrap();
            if current.is(b"moov") {
                moov = Some(file[current.start..current.end].to_vec());
            } else if current.is(b"mdat") {
                mdat_ranges.push(CencByteRange {
                    offset: u64::try_from(current.body).unwrap(),
                    length: u64::try_from(current.end - current.body).unwrap(),
                });
            }
            offset = current.end;
        }
        (moov.unwrap(), mdat_ranges)
    }

    #[test]
    fn classic_sample_tables_index_aac_chunks_ranges_and_timestamps() {
        let (key, key_id) = known_key_and_kid();
        let clear_samples = vec![
            b"aac packet one".to_vec(),
            b"aac packet two is longer".to_vec(),
            b"aac packet three".to_vec(),
        ];
        let ivs = vec![
            vec![1, 2, 3, 4, 5, 6, 7, 8],
            vec![9, 10, 11, 12, 13, 14, 15, 16],
            vec![17, 18, 19, 20, 21, 22, 23, 24],
        ];
        let file = build_classic_file(ClassicFixture {
            key,
            key_id,
            sample_format: *b"mp4a",
            iv_size: 8,
            clear_samples: &clear_samples,
            ivs: &ivs,
            decode_durations: &[1024, 2048, 1024],
            chunk_samples: &[2, 1],
        });
        let classic = parse_cenc_classic_mp4(&file, &key_id).unwrap();
        assert_eq!(classic.track.sample_format, *b"mp4a");
        assert_eq!(classic.time_scale, 44_100);
        assert_eq!(classic.samples.len(), 3);
        assert_eq!(classic.samples[0].sample_index, 0);
        assert_eq!(classic.samples[0].decode_time_ticks, 0);
        assert_eq!(classic.samples[0].duration_ticks, 1024);
        assert_eq!(classic.samples[1].decode_time_ticks, 1024);
        assert_eq!(classic.samples[1].duration_ticks, 2048);
        assert_eq!(classic.samples[2].decode_time_ticks, 3072);
        assert!(classic.samples[0].byte_range.offset < classic.samples[1].byte_range.offset);
        assert!(classic.samples[1].byte_range.offset < classic.samples[2].byte_range.offset);

        for (sample, clear) in classic.samples.iter().zip(clear_samples) {
            let mut encrypted = sample_payload(sample.byte_range, 0, &file).to_vec();
            decrypt_sample_range_in_place(
                &classic.track,
                &CencKey { key_id, key },
                sample,
                sample.byte_range.offset,
                &mut encrypted,
            )
            .unwrap();
            assert_eq!(encrypted, clear);
        }
        let indexed = parse_cenc_mp4(&file, &key_id).unwrap();
        assert_eq!(indexed.fragments.len(), 1);
        assert_eq!(indexed.fragments[0].samples, classic.samples);
        assert_eq!(
            classic.sample_index_for_time(1024),
            Some(1),
            "seek resolves to the matching decode-order sample"
        );
        assert_eq!(
            classic
                .samples_overlapping(
                    classic.samples[0].byte_range.offset,
                    classic.samples[1].byte_range.offset
                )
                .len(),
            2,
            "inclusive byte range contains both neighboring samples"
        );
    }

    #[test]
    fn parses_classic_samples_from_a_range_fetched_moov() {
        let (key, key_id) = known_key_and_kid();
        let clear_samples = vec![
            b"range mapped sample 0".to_vec(),
            b"range mapped sample 1".to_vec(),
        ];
        let ivs = vec![vec![1; 8], vec![2; 8]];
        let file = build_classic_file(ClassicFixture {
            key,
            key_id,
            sample_format: *b"mp4a",
            iv_size: 8,
            clear_samples: &clear_samples,
            ivs: &ivs,
            decode_durations: &[1024, 1024],
            chunk_samples: &[1, 1],
        });
        let (moov, mdat_ranges) = extract_classic_moov_and_media_ranges(&file);
        let classic = parse_cenc_classic_moov(
            &moov,
            u64::try_from(file.len()).unwrap(),
            &mdat_ranges,
            None,
        )
        .unwrap();
        assert_eq!(classic.track.key_id(), &key_id);
        assert_eq!(classic.samples.len(), 2);
        for (sample, clear) in classic.samples.iter().zip(clear_samples) {
            let mut encrypted = sample_payload(sample.byte_range, 0, &file).to_vec();
            decrypt_sample_in_place(
                &classic.track,
                &CencKey { key_id, key },
                sample,
                &mut encrypted,
            )
            .unwrap();
            assert_eq!(encrypted, clear);
        }
    }

    #[test]
    fn moov_sanitizer_preserves_size_offsets_and_requires_a_matching_kid() {
        let (key, key_id) = known_key_and_kid();
        let file = build_classic_file(ClassicFixture {
            key,
            key_id,
            sample_format: *b"mp4a",
            iv_size: 8,
            clear_samples: &[b"sanitizer fixture sample".to_vec()],
            ivs: &[vec![3; 8]],
            decode_durations: &[1024],
            chunk_samples: &[1],
        });
        let (mut moov, _) = extract_classic_moov_and_media_ranges(&file);
        let before = parse_box(&moov, 0, moov.len()).unwrap();
        let stco_before = find_nested(&moov, before, b"stco").unwrap()[0];
        let offsets_before = moov[stco_before.body..stco_before.end].to_vec();
        let original_len = moov.len();
        let track = sanitize_cenc_moov_in_place(&mut moov, None).unwrap();
        assert_eq!(moov.len(), original_len);
        assert_eq!(track.sample_format, *b"mp4a");
        assert!(moov.windows(4).any(|bytes| bytes == b"mp4a"));
        assert!(!moov.windows(4).any(|bytes| bytes == b"enca"));
        assert!(!moov.windows(4).any(|bytes| bytes == b"sinf"));
        assert!(!moov.windows(4).any(|bytes| bytes == b"senc"));
        let after = parse_box(&moov, 0, moov.len()).unwrap();
        let stco_after = find_nested(&moov, after, b"stco").unwrap()[0];
        assert_eq!(
            &moov[stco_after.body..stco_after.end],
            offsets_before,
            "moov sanitation leaves sample byte offsets unchanged"
        );

        let (mut invalid_moov, _) = extract_classic_moov_and_media_ranges(&file);
        let original = invalid_moov.clone();
        assert_eq!(
            sanitize_cenc_moov_in_place(&mut invalid_moov, Some(&[0x34; 16])),
            Err(CencError::KeyIdMismatch)
        );
        assert_eq!(invalid_moov, original, "failed validation is mutation-free");
    }

    #[test]
    fn classic_sample_tables_support_flac_and_sixteen_byte_ivs() {
        let (key, key_id) = known_key_and_kid();
        let clear = vec![b"FLAC frame with a sixteen-byte CENC IV".to_vec()];
        let ivs = vec![vec![0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]];
        let file = build_classic_file(ClassicFixture {
            key,
            key_id,
            sample_format: *b"fLaC",
            iv_size: 16,
            clear_samples: &clear,
            ivs: &ivs,
            decode_durations: &[4096],
            chunk_samples: &[1],
        });
        let classic = parse_cenc_classic_mp4(&file, &key_id).unwrap();
        assert_eq!(classic.track.sample_format, *b"fLaC");
        assert_eq!(classic.samples.len(), 1);
        assert_eq!(classic.samples[0].iv.len(), 16);
        let mut frame = sample_payload(classic.samples[0].byte_range, 0, &file).to_vec();
        decrypt_sample_in_place(
            &classic.track,
            &CencKey { key_id, key },
            &classic.samples[0],
            &mut frame,
        )
        .unwrap();
        assert_eq!(frame, clear[0]);
    }

    #[test]
    fn synthetic_init_boxes_are_found_at_each_level() {
        let (_, key_id) = known_key_and_kid();
        let init = init_segment(key_id, 8, 0);
        let ftyp = parse_box(&init, 0, init.len()).unwrap();
        let moov = parse_box(&init, ftyp.end, init.len()).unwrap();
        assert!(moov.is(b"moov"));
        let trak = children(&init, moov)
            .unwrap()
            .into_iter()
            .find(|child| child.is(b"trak"))
            .unwrap();
        assert!(is_audio_track(&init, trak).unwrap());
        let nested_stsd = find_nested(&init, trak, b"stsd").unwrap();
        assert_eq!(nested_stsd.len(), 1);
        let stsd = nested_stsd[0];
        let entry = parse_box(
            &init,
            full_box_version_flags(&init, stsd).unwrap().2 + 4,
            stsd.end,
        )
        .unwrap();
        assert_eq!(
            parse_sample_description(&init, entry).unwrap().default_kid,
            key_id
        );
        assert_eq!(
            parse_trex_defaults(&init, moov, 9).unwrap(),
            Some(TrexDefaults {
                sample_description_index: 1,
                sample_size: 0,
                sample_duration: 1024,
            })
        );
    }

    fn sample_payload(range: CencByteRange, file_start: u64, file_bytes: &[u8]) -> &[u8] {
        let start = usize::try_from(range.offset - file_start).unwrap();
        let end = start + usize::try_from(range.length).unwrap();
        &file_bytes[start..end]
    }

    #[test]
    fn decrypts_aes_128_ctr_nist_known_vector() {
        let key = [
            0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6, 0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf,
            0x4f, 0x3c,
        ];
        let iv = [
            0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd,
            0xfe, 0xff,
        ];
        let key_id = [0x12; 16];
        let track = CencTrack {
            track_id: 9,
            sample_format: *b"mp4a",
            time_scale: 44_100,
            default_sample_size: 0,
            default_sample_duration: 0,
            default_sample_description_index: 1,
            key_id,
            iv_size: 16,
            constant_iv: None,
        };
        let sample = CencSample {
            sample_index: 0,
            byte_range: CencByteRange {
                offset: 0,
                length: 16,
            },
            iv: iv.to_vec(),
            subsamples: Vec::new(),
            decode_time_ticks: 0,
            duration_ticks: 0,
        };
        let mut encrypted = [
            0x87, 0x4d, 0x61, 0x91, 0xb6, 0x20, 0xe3, 0x26, 0x1b, 0xef, 0x68, 0x64, 0x99, 0x0d,
            0xb6, 0xce,
        ];
        decrypt_sample_in_place(&track, &CencKey { key_id, key }, &sample, &mut encrypted).unwrap();
        assert_eq!(
            encrypted,
            [
                0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93,
                0x17, 0x2a,
            ]
        );
    }

    #[test]
    fn parses_tenc_kid_iv_sizes_and_constant_iv() {
        let (_, key_id) = known_key_and_kid();
        let iv8_track = parse_cenc_track(&init_segment(key_id, 8, 0), &key_id).unwrap();
        assert_eq!(iv8_track.track_id, 9);
        assert_eq!(iv8_track.iv_size(), 8);
        assert!(!iv8_track.has_constant_iv());

        let constant_iv_track = parse_cenc_track(&init_segment(key_id, 0, 1), &key_id).unwrap();
        assert_eq!(constant_iv_track.iv_size(), 0);
        assert!(constant_iv_track.has_constant_iv());
    }

    #[test]
    fn rejects_wrong_kid_invalid_iv_and_truncated_boxes() {
        let (_, key_id) = known_key_and_kid();
        let valid = init_segment(key_id, 8, 0);
        assert_eq!(
            parse_cenc_track(&valid, &[0x55; 16]),
            Err(CencError::KeyIdMismatch)
        );
        assert_eq!(
            parse_cenc_track(&init_segment(key_id, 12, 0), &key_id),
            Err(CencError::InvalidIv)
        );
        assert_eq!(
            parse_cenc_track(&[0, 0, 0, 24, b'm', b'o'], &key_id),
            Err(CencError::TruncatedBox)
        );
    }

    #[test]
    fn parses_multiple_samples_and_decrypts_in_seek_order() {
        let (key, key_id) = known_key_and_kid();
        let init = init_segment(key_id, 8, 0);
        let first = b"first protected sample with exact AES CTR bytes".to_vec();
        let second = b"second protected sample, visited by seek before the first".to_vec();
        let iv1 = vec![1, 3, 5, 7, 9, 11, 13, 15];
        let iv2 = vec![2, 4, 6, 8, 10, 12, 14, 16];
        let clear_fragment = make_fragment(
            &init,
            key,
            key_id,
            &[(first, iv1, vec![]), (second, iv2, vec![])],
        );
        let track = parse_cenc_track(&init, &key_id).unwrap();
        let combined_offset = u64::try_from(init.len()).unwrap();
        let parsed = parse_cenc_fragment(&track, &clear_fragment, combined_offset).unwrap();
        assert_eq!(parsed.samples.len(), 2);
        assert!(parsed.samples[0].byte_range.offset < parsed.samples[1].byte_range.offset);

        let mut fetched_range = clear_fragment.clone();
        let second_entry = &parsed.samples[1];
        decrypt_sample_range_in_place(
            &track,
            &CencKey { key_id, key },
            second_entry,
            combined_offset,
            &mut fetched_range,
        )
        .unwrap();
        assert_eq!(
            sample_payload(second_entry.byte_range, combined_offset, &fetched_range),
            b"second protected sample, visited by seek before the first"
        );

        let mut first_range = clear_fragment.clone();
        decrypt_sample_range_in_place(
            &track,
            &CencKey { key_id, key },
            &parsed.samples[0],
            combined_offset,
            &mut first_range,
        )
        .unwrap();
        assert_eq!(
            sample_payload(parsed.samples[0].byte_range, combined_offset, &first_range),
            b"first protected sample with exact AES CTR bytes"
        );
    }

    #[test]
    fn parses_a_nonzero_http_range_start_and_keeps_sample_offsets_absolute() {
        let (key, key_id) = known_key_and_kid();
        let init = init_segment(key_id, 8, 0);
        let iv = vec![0x40, 1, 2, 3, 4, 5, 6, 7];
        let encrypted = b"sample fetched after a seek".to_vec();
        let fragment = make_fragment(&init, key, key_id, &[(encrypted, iv, vec![])]);
        let range_start = 12_345;
        let prefix = mp4_box(b"free", &[0; 9]);
        let mut range = prefix.clone();
        range.extend_from_slice(&fragment);
        let track = parse_cenc_track(&init, &key_id).unwrap();
        let parsed = parse_cenc_fragment(&track, &range, range_start).unwrap();
        let sample = &parsed.samples[0];
        assert!(sample.byte_range.offset >= range_start + prefix.len() as u64);

        decrypt_sample_range_in_place(
            &track,
            &CencKey { key_id, key },
            sample,
            range_start,
            &mut range,
        )
        .unwrap();
        assert_eq!(
            sample_payload(sample.byte_range, range_start, &range),
            b"sample fetched after a seek"
        );
    }

    #[test]
    fn decrypts_only_subsample_protected_bytes_without_advancing_on_clear_bytes() {
        let (key, key_id) = known_key_and_kid();
        let iv = vec![0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17];
        let expected = b"HDRfirst-pass-clear-and-protected-tail".to_vec();
        let clear_prefix = 3usize;
        let first_protected = 11usize;
        let second_clear = 4usize;
        let subsamples = vec![
            CencSubsample {
                clear_bytes: u16::try_from(clear_prefix).unwrap(),
                protected_bytes: u32::try_from(first_protected).unwrap(),
            },
            CencSubsample {
                clear_bytes: u16::try_from(second_clear).unwrap(),
                protected_bytes: u32::try_from(
                    expected.len() - clear_prefix - first_protected - second_clear,
                )
                .unwrap(),
            },
        ];
        let fragment = make_fragment(
            &init_segment(key_id, 8, 0),
            key,
            key_id,
            &[(expected.clone(), iv, subsamples)],
        );
        let init = init_segment(key_id, 8, 0);
        let track = parse_cenc_track(&init, &key_id).unwrap();
        let parsed = parse_cenc_fragment(&track, &fragment, init.len() as u64).unwrap();
        assert_eq!(
            parsed.samples[0].subsamples,
            vec![
                CencSubsample {
                    clear_bytes: 3,
                    protected_bytes: 11,
                },
                CencSubsample {
                    clear_bytes: 4,
                    protected_bytes: u32::try_from(
                        expected.len() - clear_prefix - first_protected - second_clear
                    )
                    .unwrap(),
                },
            ]
        );
        let mut sample =
            sample_payload(parsed.samples[0].byte_range, init.len() as u64, &fragment).to_vec();
        decrypt_sample_in_place(
            &track,
            &CencKey { key_id, key },
            &parsed.samples[0],
            &mut sample,
        )
        .unwrap();
        assert_eq!(sample, b"HDRfirst-pass-clear-and-protected-tail");
    }

    #[test]
    fn rejects_wrong_key_id_and_malformed_subsample_sizes_before_mutation() {
        let (_, key_id) = known_key_and_kid();
        let track = CencTrack {
            track_id: 9,
            sample_format: *b"mp4a",
            time_scale: 44_100,
            default_sample_size: 0,
            default_sample_duration: 0,
            default_sample_description_index: 1,
            key_id,
            iv_size: 8,
            constant_iv: None,
        };
        let sample = CencSample {
            sample_index: 0,
            byte_range: CencByteRange {
                offset: 200,
                length: 4,
            },
            iv: vec![0; 8],
            subsamples: vec![CencSubsample {
                clear_bytes: 1,
                protected_bytes: 2,
            }],
            decode_time_ticks: 0,
            duration_ticks: 0,
        };
        let mut bytes = [0x5a; 4];
        assert_eq!(
            decrypt_sample_in_place(
                &track,
                &CencKey {
                    key_id: [0x99; 16],
                    key: [0; 16],
                },
                &sample,
                &mut bytes,
            ),
            Err(CencError::KeyIdMismatch)
        );
        assert_eq!(bytes, [0x5a; 4]);
        assert_eq!(
            decrypt_sample_in_place(
                &track,
                &CencKey {
                    key_id,
                    key: [0; 16],
                },
                &sample,
                &mut bytes,
            ),
            Err(CencError::InvalidSubsampleMap)
        );
        assert_eq!(bytes, [0x5a; 4]);
    }

    #[test]
    fn verifies_senc_sample_count_against_trun() {
        let (key, key_id) = known_key_and_kid();
        let init = init_segment(key_id, 8, 0);
        let iv = vec![0; 8];
        let encrypted = b"one sample".to_vec();
        let fragment = make_fragment(&init, key, key_id, &[(encrypted, iv, vec![])]);
        let track = parse_cenc_track(&init, &key_id).unwrap();
        let mut malformed = fragment;
        let moof = parse_box(&malformed, 0, malformed.len()).unwrap();
        let traf = children(&malformed, moof).unwrap()[1];
        let senc = children(&malformed, traf).unwrap()[2];
        malformed[senc.body + 4..senc.body + 8].copy_from_slice(&2u32.to_be_bytes());
        assert_eq!(
            parse_cenc_fragment(&track, &malformed, init.len() as u64),
            Err(CencError::SampleCountMismatch)
        );
    }

    #[test]
    fn full_mp4_parser_keeps_sample_byte_range_and_round_trips_plaintext() {
        let (key, key_id) = known_key_and_kid();
        let init = init_segment(key_id, 8, 0);
        let iv = vec![3, 8, 11, 19, 21, 23, 29, 31];
        let encrypted = b"single frame parsed from a synthetic fragmented MP4".to_vec();
        let fragment = make_fragment(&init, key, key_id, &[(encrypted, iv, vec![])]);
        let mut file = init.clone();
        file.extend_from_slice(&fragment);
        let parsed = parse_cenc_mp4(&file, &key_id).unwrap();
        let sample = &parsed.fragments[0].samples[0];
        let mut sample_bytes = sample_payload(sample.byte_range, 0, &file).to_vec();
        decrypt_sample_in_place(
            &parsed.track,
            &CencKey { key_id, key },
            sample,
            &mut sample_bytes,
        )
        .unwrap();
        assert_eq!(
            sample_bytes,
            b"single frame parsed from a synthetic fragmented MP4"
        );
    }

    #[test]
    fn indexes_multiple_fragments_without_sharing_sample_counters() {
        let (key, key_id) = known_key_and_kid();
        let init = init_segment(key_id, 8, 0);
        let first_iv = vec![1, 0, 0, 0, 0, 0, 0, 1];
        let second_iv = vec![2, 0, 0, 0, 0, 0, 0, 2];
        let first = make_fragment(
            &init,
            key,
            key_id,
            &[(
                b"first independently indexed fragment".to_vec(),
                first_iv,
                vec![],
            )],
        );
        let second = make_fragment(
            &init,
            key,
            key_id,
            &[(
                b"later fragment after an arbitrary HTTP seek".to_vec(),
                second_iv,
                vec![],
            )],
        );
        let mut file = init;
        file.extend_from_slice(&first);
        file.extend_from_slice(&second);

        let parsed = parse_cenc_mp4(&file, &key_id).unwrap();
        assert_eq!(parsed.fragments.len(), 2);
        let second_sample = &parsed.fragments[1].samples[0];
        let mut data = sample_payload(second_sample.byte_range, 0, &file).to_vec();
        decrypt_sample_in_place(
            &parsed.track,
            &CencKey { key_id, key },
            second_sample,
            &mut data,
        )
        .unwrap();
        assert_eq!(data, b"later fragment after an arbitrary HTTP seek");
    }
}
