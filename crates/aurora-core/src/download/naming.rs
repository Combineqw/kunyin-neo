//! Download naming, path sanitization, album-folder template and extension rules.
//!
//! Two families live here, both ported verbatim in semantics:
//! - `sanitize_download_name` matches `src/main/modules/download/paths.ts` `sanitize`
//!   (drops `.`/`..` path segments, maps illegal chars to `_`, prefixes Windows
//!   reserved device names with `_`).
//! - Album folder / track naming / extension helpers mirror the upstream
//!   v1.1.3–1.1.4 naming module (extracted from desktop-v1.1.4 `out/main/index.js`):
//!   `{year}/{artist}/{album}/{platform}/{source}/{sampleRate}/{format}` templates,
//!   empty-bracket removal, 180-byte UTF-8 truncation, "群星" artist folding,
//!   partial-non-lossless labelling and `.flac` master extension rules.

use serde::Deserialize;
use serde_json::{json, Map, Value};

pub const DEFAULT_ALBUM_FOLDER_TEMPLATE: &str =
    "{year} {artist} - {album} WEB {platform} [{sampleRate}] {format}";
pub const PARTIAL_NON_LOSSLESS_LABEL: &str = "部分非无损";
pub const MAX_NAMED_ARTISTS: usize = 3;
pub const VARIOUS_ARTISTS_LABEL: &str = "群星";
pub const MAX_PATH_SEGMENT_BYTES: usize = 180;

const RESERVED_NAMES: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

const MP3_QUALITY_IDS: [&str; 5] = ["128", "320", "128k", "320k", "mp3"];
const MP4_QUALITY_IDS: [&str; 2] = ["dolby", "vivid"];
const LOSSY_QUALITY_IDS: [&str; 6] = ["128", "128k", "320", "320k", "mp3", "aac"];

fn is_illegal_path_char(c: char) -> bool {
    matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20
}

/// Matches `paths.ts` segment filter: replace `/[\\/:*?"<>|]/g` with `_`,
/// `.trim()`, strip trailing `[. ]+`, drop empty/`.`/`..`, prefix reserved device stems.
pub fn sanitize_download_name(name: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for segment in split_on_slashes(name) {
        let replaced: String = segment
            .chars()
            .map(|c| {
                if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let trimmed = replaced.trim();
        let stripped = trimmed.trim_end_matches(['.', ' ']);
        if stripped.is_empty() || stripped == "." || stripped == ".." {
            continue;
        }
        let stem = stripped.split('.').next().unwrap_or("");
        if RESERVED_NAMES.contains(&stem.to_ascii_lowercase().as_str()) {
            out.push(format!("_{stripped}"));
        } else {
            out.push(stripped.to_string());
        }
    }
    out.join("_")
}

fn split_on_slashes(input: &str) -> Vec<&str> {
    input.split(['\\', '/']).collect()
}

/// Upstream `sanitizeSegmentPart` (`/[\\/:*?"<>|\u0000-\u001F]/g` -> `_`, trim).
pub fn sanitize_segment_part(raw: &str) -> String {
    let mapped: String = raw
        .chars()
        .map(|c| if is_illegal_path_char(c) { '_' } else { c })
        .collect();
    mapped.trim().to_owned()
}

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

fn split_artists(raw: &str) -> Vec<String> {
    if js_trim(raw).is_empty() {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for part in raw.split(['、', ',', '，', '/', '＆', '&', ';', '；']) {
        let trimmed = js_trim(part);
        if trimmed.is_empty() || out.iter().any(|item| item == trimmed) {
            continue;
        }
        out.push(trimmed.to_owned());
    }
    out
}

pub fn normalize_artist(raw: &str) -> String {
    let parts = split_artists(raw);
    if parts.is_empty() {
        return String::new();
    }
    if parts.len() > MAX_NAMED_ARTISTS {
        return VARIOUS_ARTISTS_LABEL.to_owned();
    }
    parts.join("&")
}

pub fn collapse_track_artist_for_file_name(raw: &str) -> String {
    if js_trim(raw).is_empty() {
        return String::new();
    }
    if split_artists(raw).len() > MAX_NAMED_ARTISTS {
        return VARIOUS_ARTISTS_LABEL.to_owned();
    }
    raw.to_owned()
}

/// Truncate a string to at most `max_bytes` UTF-8 bytes (never splitting a code
/// point), then trim whitespace and trailing dots.
pub fn truncate_utf8_bytes(raw: &str, max_bytes: usize) -> String {
    if max_bytes == 0 || raw.is_empty() {
        return String::new();
    }
    let mut total = 0_usize;
    let mut end = 0_usize;
    for ch in raw.chars() {
        let len = ch.len_utf8();
        if total + len > max_bytes {
            break;
        }
        total += len;
        end += ch.len_utf8();
    }
    js_trim(&raw[..end]).trim_end_matches('.').to_owned()
}

pub fn normalize_album_folder_naming_style(key: Option<&str>, fallback: &str) -> String {
    match key {
        Some("artist_album" | "year_artist_album" | "custom") => key.unwrap_or_default().to_owned(),
        _ => fallback.to_owned(),
    }
}

pub fn platform_short_label(source: &str) -> String {
    match source.to_ascii_lowercase().as_str() {
        "wy" | "netease" => "网易".into(),
        "qq" | "qqc" => "QQ".into(),
        "kg" | "kugou" => "酷狗".into(),
        "kw" | "kuwo" => "酷我".into(),
        "am" | "apple" => "Apple".into(),
        "qs" | "qishui" => "汽水".into(),
        _ => source.to_owned(),
    }
}

/// `Number(khz.toFixed(1))` then `String(...)` — upstream rounds to one decimal
/// (`Math.round(khz * 10) / 10` on non-integers) then drops `.0`.
pub fn format_khz(sample_rate: f64) -> String {
    let khz = sample_rate / 1000.0;
    if khz.fract() == 0.0 {
        return format!("{}", khz as i64);
    }
    let rounded = (khz * 10.0).round() / 10.0;
    if rounded.fract() == 0.0 {
        format!("{}", rounded as i64)
    } else {
        let s = format!("{rounded}");
        s
    }
}

fn format_stream_info(sample_rate: f64, bits_per_sample: i64) -> String {
    format!("{}Bit-{}kHz", bits_per_sample, format_khz(sample_rate))
}

fn collapse_multi_space(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut run = 0_usize;
    for ch in input.chars() {
        if ch == ' ' || ch == '\t' {
            run += 1;
            if run <= 1 {
                out.push(' ');
            }
        } else {
            run = 0;
            out.push(ch);
        }
    }
    out
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AlbumSubDirOptions {
    #[serde(default)]
    pub year: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album_name: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub style: String,
    #[serde(default)]
    pub custom_template: Option<String>,
    #[serde(default)]
    pub sample_rate_label: Option<String>,
    #[serde(default)]
    pub format_label: Option<String>,
}

pub fn build_album_sub_dir(opts: &AlbumSubDirOptions) -> String {
    let clean_year = sanitize_segment_part(&opts.year);
    let clean_artist = sanitize_segment_part(&normalize_artist(&opts.artist));
    let clean_album = sanitize_segment_part(&opts.album_name);
    let raw_fallback = format!(
        "{}{}",
        if !clean_artist.is_empty() {
            if clean_album.is_empty() {
                clean_artist.clone()
            } else {
                format!("{clean_artist} - ")
            }
        } else {
            String::new()
        },
        clean_album
    );
    let raw_fallback = raw_fallback.trim().trim_end_matches('.').to_string();
    let fallback = if raw_fallback.is_empty() {
        "Album".to_string()
    } else {
        raw_fallback
    };
    let safe_fallback = {
        let t = truncate_utf8_bytes(&fallback, MAX_PATH_SEGMENT_BYTES);
        let t = t.trim_end_matches('.');
        if t.is_empty() {
            "Album".to_string()
        } else {
            t.to_string()
        }
    };
    let checked_fallback = if safe_fallback == "." || safe_fallback == ".." {
        "Album".to_string()
    } else {
        safe_fallback
    };

    let artist_body = |artist: &str, album: &str| -> String {
        format!(
            "{}{}",
            if !artist.is_empty() {
                if album.is_empty() {
                    artist.to_string()
                } else {
                    format!("{artist} - ")
                }
            } else {
                String::new()
            },
            album
        )
    };

    let raw = if opts.style == "artist_album" {
        artist_body(&clean_artist, &clean_album)
    } else if opts.style == "year_artist_album" {
        let head = if !clean_year.is_empty() {
            format!("{clean_year} ")
        } else {
            String::new()
        };
        format!("{head}{}", artist_body(&clean_artist, &clean_album))
    } else {
        let tpl = opts
            .custom_template
            .as_deref()
            .map(js_trim)
            .filter(|t| !t.is_empty())
            .unwrap_or(DEFAULT_ALBUM_FOLDER_TEMPLATE);
        let values: Vec<(&str, String)> = vec![
            ("year", clean_year.clone()),
            ("artist", clean_artist.clone()),
            ("album", clean_album.clone()),
            (
                "platform",
                sanitize_segment_part(&platform_short_label(&opts.source)),
            ),
            ("source", sanitize_segment_part(&opts.source)),
            (
                "sampleRate",
                sanitize_segment_part(opts.sample_rate_label.as_deref().unwrap_or("")),
            ),
            (
                "format",
                sanitize_segment_part(opts.format_label.as_deref().unwrap_or("")),
            ),
        ];
        let mut working = tpl.to_owned();
        const EMPTY_BRACKETED_BLOCKS: [(&str, &str); 4] =
            [("(", ")"), ("（", "）"), ("[", "]"), ("【", "】")];
        for (key, value) in &values {
            if value.is_empty() {
                for (open, close) in EMPTY_BRACKETED_BLOCKS {
                    // JS pattern: `[ \t]*${open}[ \t]*\{key\}[ \t]*${close}` -> ''
                    // Remove repeated blocks scanning left to right.
                    working = remove_bracketed_token(&working, open, close, key);
                }
            }
        }
        if clean_artist.is_empty() && working.contains("{artist}") {
            working = replace_dash_around_artist(&working);
        }
        let mut substituted = String::with_capacity(working.len());
        let mut rest = working.as_str();
        while let Some(open) = rest.find('{') {
            substituted.push_str(&rest[..open]);
            let after_open = &rest[open..];
            if let Some(close_rel) = after_open.find('}') {
                let inner = &after_open[1..close_rel];
                if matches!(
                    inner,
                    "year" | "artist" | "album" | "platform" | "source" | "sampleRate" | "format"
                ) {
                    if let Some((_, v)) = values.iter().find(|(k, _)| *k == inner) {
                        substituted.push_str(v);
                    }
                    rest = &after_open[close_rel + 1..];
                    continue;
                }
                // Not a known token: emit literal '{' and continue scanning after it.
                substituted.push('{');
                rest = &after_open[1..];
            } else {
                substituted.push_str(after_open);
                rest = "";
            }
        }
        substituted.push_str(rest);
        let cleaned = sanitize_segment_part(&substituted);
        js_trim(&collapse_multi_space(&cleaned)).to_owned()
    };

    let normalized = js_trim(&collapse_multi_space(&raw))
        .trim_end_matches('.')
        .to_owned();
    let truncated = truncate_utf8_bytes(&normalized, MAX_PATH_SEGMENT_BYTES);
    if truncated.is_empty() || truncated == "." || truncated == ".." {
        return checked_fallback;
    }
    truncated
}

fn remove_bracketed_token(input: &str, open: &str, close: &str, key: &str) -> String {
    // Equivalent to global non-overlapping regex `[ \t]*open[ \t]*{key}[ \t]*close`.
    let target = format!("{{{key}}}");
    let mut result = String::with_capacity(input.len());
    let chars: Vec<(usize, char)> = input.char_indices().collect();
    let mut i = 0_usize;
    while i < chars.len() {
        let mut j = i;
        while j < chars.len() && (chars[j].1 == ' ' || chars[j].1 == '\t') {
            j += 1;
        }
        if chars[j].0 <= input.len() {
            let rest_str = &input[chars[j].0..];
            if rest_str.starts_with(open) {
                let after_open_byte = chars[j].0 + open.len();
                let after_open_str = &input[after_open_byte..];
                let ws_chars = after_open_str
                    .chars()
                    .take_while(|c| *c == ' ' || *c == '\t')
                    .count();
                let ws_bytes: usize = after_open_str
                    .chars()
                    .take(ws_chars)
                    .map(|c| c.len_utf8())
                    .sum();
                let after_ws_byte = after_open_byte + ws_bytes;
                if input[after_ws_byte..].starts_with(&target) {
                    let after_tok_byte = after_ws_byte + target.len();
                    let after_tok_str = &input[after_tok_byte..];
                    let ws2_chars = after_tok_str
                        .chars()
                        .take_while(|c| *c == ' ' || *c == '\t')
                        .count();
                    let ws2_bytes: usize = after_tok_str
                        .chars()
                        .take(ws2_chars)
                        .map(|c| c.len_utf8())
                        .sum();
                    let close_byte = after_tok_byte + ws2_bytes;
                    if input[close_byte..].starts_with(close) {
                        let end_byte = close_byte + close.len();
                        i = chars.partition_point(|(idx, _)| *idx < end_byte);
                        continue;
                    }
                }
            }
        }
        result.push(chars[i].1);
        i += 1;
    }
    result
}

fn replace_dash_around_artist(input: &str) -> String {
    // JS: .replace(/\{artist\}[ \t]*-[ \t]*/g, '').replace(/[ \t]*-[ \t]*\{artist\}/g, '')
    let mut out = String::new();
    let mut rest = input;
    while let Some(pos) = rest.find("{artist}") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + "{artist}".len()..];
        let ws = after
            .chars()
            .take_while(|c| *c == ' ' || *c == '\t')
            .count();
        let ws_bytes: usize = after.chars().take(ws).map(|c| c.len_utf8()).sum();
        let after_ws = &after[ws_bytes..];
        if let Some(dash_after) = after_ws.strip_prefix('-') {
            let ws2 = dash_after
                .chars()
                .take_while(|c| *c == ' ' || *c == '\t')
                .count();
            let ws2_bytes: usize = dash_after.chars().take(ws2).map(|c| c.len_utf8()).sum();
            rest = &dash_after[ws2_bytes..];
        } else {
            out.push_str("{artist}");
            rest = after;
        }
    }
    out.push_str(rest);

    let mut second = String::new();
    let mut scan = out.as_str();
    loop {
        let Some(brace) = scan.find("{artist}") else {
            second.push_str(scan);
            break;
        };
        let before = &scan[..brace];
        // Trim trailing [ \t]*-[ \t]* immediately preceding {artist}
        let b_chars: Vec<(usize, char)> = before.char_indices().collect();
        let mut idx = b_chars.len();
        while idx > 0 && (b_chars[idx - 1].1 == ' ' || b_chars[idx - 1].1 == '\t') {
            idx -= 1;
        }
        if idx > 0 && b_chars[idx - 1].1 == '-' {
            let mut k = idx - 1;
            while k > 0 && (b_chars[k - 1].1 == ' ' || b_chars[k - 1].1 == '\t') {
                k -= 1;
            }
            second.push_str(&before[..b_chars[k].0]);
        } else {
            second.push_str(before);
        }
        scan = &scan[brace + "{artist}".len()..];
    }
    second
}

pub fn requires_audio_inspection(style: &str, custom_template: Option<&str>) -> bool {
    if style != "custom" {
        return false;
    }
    let tpl = custom_template
        .map(js_trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(DEFAULT_ALBUM_FOLDER_TEMPLATE);
    tpl.contains("{sampleRate}") || tpl.contains("{format}")
}

fn field_f64(obj: &Value, key: &str) -> f64 {
    obj.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn field_str(obj: &Value, key: &str) -> String {
    obj.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn normalized_ext(task: &Value) -> String {
    js_trim(&field_str(task, "actualExtension"))
        .to_ascii_lowercase()
        .trim_start_matches('.')
        .to_owned()
}

pub fn is_task_lossless(task: &Value) -> bool {
    let ext = normalized_ext(task);
    if !ext.is_empty() {
        if ext == "flac" {
            return true;
        }
        if ext == "m4a" {
            return field_f64(task, "actualBitsPerSample") > 0.0;
        }
        return false;
    }
    let quality = field_str(task, "qualityId").to_ascii_lowercase();
    !LOSSY_QUALITY_IDS.contains(&quality.as_str())
}

fn resolve_task_format(task: &Value, lossless: bool) -> (i32, String) {
    let ext = normalized_ext(task);
    if !ext.is_empty() {
        return match ext.as_str() {
            "flac" => (50, "FLAC".into()),
            "m4a" => {
                if lossless && !field_str(task, "source").eq_ignore_ascii_case("qs") {
                    (40, "ALAC".into())
                } else {
                    (20, "AAC".into())
                }
            }
            "ogg" => (30, "OGG".into()),
            "mp3" => (10, "MP3".into()),
            other => (5, other.to_ascii_uppercase()),
        };
    }
    let src = field_str(task, "source").to_ascii_lowercase();
    if src == "am" && lossless {
        return (40, "ALAC".into());
    }
    if src == "am" {
        return (20, "AAC".into());
    }
    if src == "qs" && !field_str(task, "qualityId").eq_ignore_ascii_case("flac") {
        return (20, "AAC".into());
    }
    if lossless {
        (50, "FLAC".into())
    } else {
        (10, "MP3".into())
    }
}

pub fn resolve_album_audio_summary(tasks: &[Value]) -> Value {
    let completed: Vec<&Value> = tasks
        .iter()
        .filter(|t| field_str(t, "status") == "completed")
        .collect();
    if completed.is_empty() {
        return json!({ "sampleRateLabel": "", "formatLabel": "" });
    }
    let mut lossless_count = 0_usize;
    let mut non_lossless_count = 0_usize;
    let mut max_bits = 0.0_f64;
    let mut max_sample_rate = 0.0_f64;
    let mut best_rank = -1_i32;
    let mut best_label = String::new();
    for task in &completed {
        let lossless = is_task_lossless(task);
        if lossless {
            lossless_count += 1;
            let bits = field_f64(task, "actualBitsPerSample");
            let sr = field_f64(task, "actualSampleRate");
            if bits > 0.0
                && sr > 0.0
                && (bits > max_bits || (bits == max_bits && sr > max_sample_rate))
            {
                max_bits = bits;
                max_sample_rate = sr;
            }
        } else {
            non_lossless_count += 1;
        }
        let (rank, label) = resolve_task_format(task, lossless);
        if rank > best_rank {
            best_rank = rank;
            best_label = label;
        }
    }
    let sample_rate_label = if lossless_count > 0 && non_lossless_count > 0 {
        PARTIAL_NON_LOSSLESS_LABEL.to_owned()
    } else if lossless_count > 0 && max_bits > 0.0 && max_sample_rate > 0.0 {
        format_stream_info(max_sample_rate, max_bits as i64)
    } else {
        String::new()
    };
    json!({ "sampleRateLabel": sample_rate_label, "formatLabel": best_label })
}

#[derive(Debug, Deserialize)]
pub struct DiscInfo {
    pub no: i64,
    #[serde(default)]
    pub name: String,
}

pub fn sanitize_disc_folder_name(disc: &DiscInfo) -> String {
    let label = if !disc.name.is_empty() {
        format!("CD{} - {}", disc.no, disc.name)
    } else {
        format!("CD{}", disc.no)
    };
    let cleaned = sanitize_segment_part(&label)
        .trim_end_matches('.')
        .to_owned();
    let safe = truncate_utf8_bytes(&cleaned, MAX_PATH_SEGMENT_BYTES);
    let safe = safe.trim_end_matches('.');
    if safe.is_empty() || safe == "." || safe == ".." {
        return format!("CD{}", disc.no);
    }
    safe.to_owned()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackFileNameOptions {
    pub naming_style: String,
    #[serde(default)]
    pub track_number_prefix: bool,
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub track_number: f64,
    #[serde(default)]
    pub fallback_id: Option<Value>,
    #[serde(default)]
    pub use_upstream_artist_collapse: bool,
}

pub fn build_track_file_name(opts: &TrackFileNameOptions) -> String {
    let fallback = opts
        .fallback_id
        .as_ref()
        .and_then(|v| match v {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) if n.as_f64().unwrap_or(0.0) != 0.0 => Some(n.to_string()),
            _ => None,
        })
        .unwrap_or_else(|| "track".to_owned());
    let raw_artist = if opts.use_upstream_artist_collapse {
        collapse_track_artist_for_file_name(&opts.artist)
    } else {
        opts.artist.clone()
    };
    let simple_sanitize = |input: &str| -> String {
        input
            .chars()
            .map(|c| {
                if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect()
    };
    let artist = if opts.use_upstream_artist_collapse {
        simple_sanitize(&raw_artist)
    } else {
        sanitize_download_name(&raw_artist)
    };
    let title = if opts.use_upstream_artist_collapse {
        simple_sanitize(&opts.title)
    } else {
        sanitize_download_name(&opts.title)
    };
    let base = if !opts.use_upstream_artist_collapse {
        // Exact legacy manager.ts buildFileName body (no trim of the combined string).
        let mut b = match opts.naming_style.as_str() {
            "title-artist" => format!("{title} - {artist}"),
            "title-only" => title.clone(),
            _ => format!("{artist} - {title}"),
        };
        if opts.track_number_prefix && opts.track_number > 0.0 {
            let no_str = crate::sync::js::number_to_string(opts.track_number);
            let prefix = if no_str.chars().count() >= 2 {
                no_str
            } else {
                format!("0{no_str}")
            };
            b = format!("{prefix}.{b}");
        }
        return b;
    } else {
        match opts.naming_style.as_str() {
            "title-artist" => {
                if !artist.is_empty() {
                    format!("{title} - {artist}")
                } else {
                    title.clone()
                }
            }
            "title-only" => title.clone(),
            _ => {
                if !artist.is_empty() {
                    format!("{artist} - {title}")
                } else {
                    title.clone()
                }
            }
        }
    };
    let mut clean_base = base.trim().trim_end_matches('.').to_owned();
    if clean_base.is_empty() {
        clean_base = if !title.is_empty() {
            title
        } else {
            fallback.clone()
        };
    }
    if opts.track_number_prefix && opts.track_number > 0.0 {
        let no_str = crate::sync::js::number_to_string(opts.track_number);
        let prefix = if no_str.chars().count() >= 2 {
            no_str
        } else {
            format!("0{no_str}")
        };
        clean_base = format!("{prefix}.{clean_base}");
    }
    let truncated = truncate_utf8_bytes(&clean_base, MAX_PATH_SEGMENT_BYTES);
    if !truncated.is_empty() && truncated != "." && truncated != ".." {
        truncated
    } else {
        fallback
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtOptions {
    #[serde(default)]
    pub qq_master_super_resolution: bool,
    #[serde(default)]
    pub apple_alac_to_flac: bool,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub hsr_mode: Option<String>,
    /// Current manager extras: apple stream present and resolved to ALAC, cenc flag, direct m4a flag.
    #[serde(default)]
    pub apple_stream: bool,
    #[serde(default)]
    pub cenc: bool,
    #[serde(default)]
    pub direct_m4a: bool,
}

pub fn ext_for_quality(quality_id: &str, source: &str, opts: &ExtOptions) -> &'static str {
    if matches!(opts.hsr_mode.as_deref(), Some("qq" | "kg")) {
        return ".flac";
    }
    if (source == "kg" && quality_id == "viper_master")
        || (source == "qq" && quality_id == "master" && opts.qq_master_super_resolution)
    {
        return ".flac";
    }
    if opts.apple_stream {
        let alac = match opts.codec.as_deref() {
            Some(codec) if !codec.is_empty() => codec.eq_ignore_ascii_case("alac"),
            _ => quality_id == "flac" || quality_id == "hires",
        };
        return if alac && opts.apple_alac_to_flac {
            ".flac"
        } else {
            ".m4a"
        };
    }
    if opts.cenc || opts.direct_m4a {
        return ".m4a";
    }
    if source == "am" {
        if quality_id == "dolby" || quality_id == "atmos" {
            return ".mp4";
        }
        let alac = match opts.codec.as_deref() {
            Some(codec) if !codec.is_empty() => codec == "alac",
            _ => quality_id == "flac" || quality_id == "hires",
        };
        return if alac && opts.apple_alac_to_flac {
            ".flac"
        } else {
            ".m4a"
        };
    }
    if source == "qs" {
        return if quality_id == "flac" {
            ".flac"
        } else {
            ".m4a"
        };
    }
    if MP3_QUALITY_IDS.contains(&quality_id) {
        return ".mp3";
    }
    if MP4_QUALITY_IDS.contains(&quality_id) {
        return ".mp4";
    }
    ".flac"
}

pub fn sanitize_json_string(input: &str) -> Result<String, String> {
    let value: Value = serde_json::from_str(input).map_err(|e| e.to_string())?;
    let text = value.as_str().unwrap_or("");
    Ok(json!(sanitize_download_name(text)).to_string())
}

pub fn map_with_kv(entries: Vec<(&str, Value)>) -> Value {
    let mut m = Map::new();
    for (k, v) in entries {
        m.insert(k.to_owned(), v);
    }
    Value::Object(m)
}
