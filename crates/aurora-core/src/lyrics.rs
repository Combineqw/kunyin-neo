//! 歌词解析（R2-2）· LRC 行级。
//!
//! 对齐目标（渲染层 vendored 引擎 src/renderer/src/lyric/kit/）：
//!   · plugin-format-lrc/parser/utils/match.ts 的 matchLyric()
//!   · plugin-format-lrc/parser/line.ts 的 processNormal()
//!   · utils/time/index.ts 的 parseTime()
//!
//! 契约见 PROJECT_STATUS.md「lyrics 模块」表。关键点：
//!   · start / end 均为**毫秒**
//!   · end 由**下一行的 start 回填**，末行保持 0（最易漏）
//!   · 毫秒规范化是 padEnd(3,'0')[..3] 截断，不是四舍五入
//!   · 纯数字时间戳按**毫秒**解释（123 → 123ms，不是 123 秒）
//!   · 只有时间戳没内容的行被丢弃（LINE_REGEX 结尾是 .+）
//!
//! 本块只做行级：不含逐字音节时序 / TTML / 翻译罗马音三路对齐。
//! 全链路只读。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AuroraError, Result};

/// 单行歌词。字段与 PROJECT_STATUS 映射表一致。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LyricLine {
    /// 行开始，毫秒
    pub start: u64,
    /// 行结束，毫秒；由下一行 start 回填，末行为 0
    pub end: u64,
    pub text: String,
}

/// 一个标签 + 其后内容，对应 Node 侧的 MatchItem。
struct MatchItem {
    raw: String,
    tag: String,
    content: String,
}

/// 去掉全部空白，对应 removeTextSpaceAll。
fn remove_space_all(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

/// 毫秒片段规范化：padEnd(3,'0') 后取前 3 位（截断语义）。
///
/// `.5` → 500，`.51` → 510，`.5140` → 514。
fn parse_milli(frac: &str) -> u64 {
    let mut s: String = frac.chars().take(3).collect();
    while s.len() < 3 {
        s.push('0');
    }
    s.parse::<u64>().unwrap_or(0)
}

/// 解析时间字符串，对齐 parseTime。返回 None 表示不合法。
///
/// 支持 hh:mm:ss(.SSS) / mm:ss(.SSS) / ss.SSS / SSS / .SSS。
/// 分支顺序与 Node 端一致（顺序敏感）。
fn parse_time(content: &str) -> Option<u64> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 分支 1：".SSS" 前缀
    if let Some(rest) = trimmed.strip_prefix('.') {
        if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        return Some(parse_milli(rest));
    }

    // 分支 2：纯数字 → 直接当毫秒（注意不是秒）
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        return trimmed.parse::<u64>().ok();
    }

    // 分支 3：(hh:)(mm:)ss(.SSS)
    // 先切出小数部分，再按 : 分段，等价于 Node 的 TIME_REGEXP
    let (main, frac) = match trimmed.split_once('.') {
        Some((m, f)) => {
            if f.is_empty() || !f.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            (m, parse_milli(f))
        }
        None => (trimmed, 0),
    };

    let parts: Vec<&str> = main.split(':').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    // 每段必须是非空纯数字
    for p in &parts {
        if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
    }

    let nums: Vec<u64> = parts
        .iter()
        .map(|p| p.parse::<u64>().unwrap_or(0))
        .collect();
    let (hour, minute, second) = match nums.len() {
        1 => (0, 0, nums[0]),
        2 => (0, nums[0], nums[1]),
        _ => (nums[0], nums[1], nums[2]),
    };

    // 分/秒越界（minute>59、second>59）钳到 59，而不是返回 None：
    // 越界值只出现在手写或工具生成的畸形 LRC 里，Node 侧 parseTime 不做越界检查；
    // 这里若返回 None，parse_lrc 的 `unwrap_or(0)` 会把该行时间戳变成 0 ——
    // 比原值更错，还会让该行排到最前面去。钳制至少保住「量级正确、不回落」。
    let minute = minute.min(59);
    let second = second.min(59);

    // 全程饱和运算：畸形标签（如 [9999999999:59:59.999]）不该 panic 或回绕
    let total_ms = hour
        .saturating_mul(60)
        .saturating_add(minute)
        .saturating_mul(60)
        .saturating_add(second)
        .saturating_mul(1000)
        .saturating_add(frac);
    Some(total_ms)
}

/// 解析形如 `[1:14:514]` / `<1:14:514>` 的标签时间，对应 parseTagTime。
fn parse_tag_time(tag: &str) -> Option<u64> {
    let t = tag.trim();
    // 方括号与尖括号两种写法，取闭合符内的内容
    let inner = match t.chars().next() {
        Some('[') => t.strip_prefix('[').and_then(|x| x.strip_suffix(']'))?,
        Some('<') => t.strip_prefix('<').and_then(|x| x.strip_suffix('>'))?,
        _ => return None,
    };
    // 标签内容不得再含闭合符（对齐 ^[<\[]([^>\]]+)[>\]]$）
    if inner.is_empty() || inner.contains(']') || inner.contains('>') {
        return None;
    }
    parse_time(inner)
}

/// 判定一个 `[...]` 是否是合法时间标签（对应 LINE_REGEXP 的时间分支）。
fn is_time_tag_body(body: &str) -> bool {
    // (?:\d+:)?\d+:\d+(?:\.\d+)?  —— 至少要有一个冒号
    let (main, frac) = match body.split_once('.') {
        Some((m, f)) => (m, Some(f)),
        None => (body, None),
    };
    if let Some(f) = frac {
        if f.is_empty() || !f.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
    }
    let parts: Vec<&str> = main.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

/// 判定一个 `[...]` 是否是 meta 标签（对应 [a-zA-Z]+\s*:\s*[^\]]+）。
fn is_meta_tag_body(body: &str) -> bool {
    let Some((k, v)) = body.split_once(':') else {
        return false;
    };
    let k = k.trim();
    !k.is_empty() && k.chars().all(|c| c.is_ascii_alphabetic()) && !v.trim().is_empty()
}

/// 在一行内提取所有「标签 + 后续内容」，对应 matchLine 的 LINE_REGEXP。
///
/// 只承认 meta 或时间两类标签；其它 `[...]` 不作为切分点（留在内容里）。
fn match_line(line: &str) -> Vec<MatchItem> {
    let chars: Vec<char> = line.chars().collect();
    // 先找出所有合法标签的 [起,止) 区间
    let mut tags: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            if let Some(rel) = chars[i + 1..].iter().position(|c| *c == ']') {
                let close = i + 1 + rel;
                let body: String = chars[i + 1..close].iter().collect();
                if is_time_tag_body(&body) || is_meta_tag_body(&body) {
                    tags.push((i, close + 1));
                    i = close + 1;
                    continue;
                }
            }
        }
        i += 1;
    }

    let mut out = Vec::new();
    for (n, (s, e)) in tags.iter().enumerate() {
        // 内容延伸到下一个标签起点，或行尾
        let content_end = tags.get(n + 1).map(|(ns, _)| *ns).unwrap_or(chars.len());
        let tag: String = chars[*s..*e].iter().collect();
        let content: String = chars[*e..content_end].iter().collect();
        let raw: String = chars[*s..content_end].iter().collect();
        let tag = tag.trim().to_string();
        if tag.is_empty() {
            continue;
        }
        out.push(MatchItem {
            raw,
            tag,
            content: content.trim().to_string(),
        });
    }
    out
}

/// meta 二次判定：raw 去空白后整体形如 `[key:value]`。
fn check_is_valid_meta(raw: &str) -> bool {
    let s = remove_space_all(raw);
    let Some(inner) = s.strip_prefix('[').and_then(|x| x.strip_suffix(']')) else {
        return false;
    };
    if inner.contains(']') {
        return false;
    }
    is_meta_tag_body(inner)
}

/// 歌词行二次判定：raw 去空白后形如 `[时间]非空内容`。
///
/// 对应 LINE_REGEX = ^\[(\d+:)?\d+:\d+(\.\d+)?\].+$ —— 结尾 `.+`
/// 意味着只有时间戳、没有正文的行会被丢弃。
fn check_is_valid_line(raw: &str) -> bool {
    let s = remove_space_all(raw);
    if !s.starts_with('[') {
        return false;
    }
    let Some(close) = s.find(']') else {
        return false;
    };
    let body = &s[1..close];
    if !is_time_tag_body(body) {
        return false;
    }
    // 时间戳之后必须还有内容
    !s[close + 1..].is_empty()
}

/// 统一的 LRC 行切分：按 `\n` 切，并剥掉行尾的 `\r`。
///
/// 这里必须是全模块唯一的切分入口：`parse_lrc` 原来用 `split('\n')`、
/// `parse_syllables_lrc` 用 `str::lines()`，两套切分在 CRLF 文件上看到的行内容
/// 不一致（一个带 `\r` 一个不带），逐字歌词和行级歌词就会解析出不同结果。
fn split_lrc_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// 解析 LRC 全文为行级结果。
///
/// 流程严格对齐 Node：按 \n 切分 → 每行提标签 → meta/line 二次分流 →
/// 取时间与文本 → 用下一行 start 回填 end。
pub fn parse_lrc(content: &str) -> Vec<LyricLine> {
    // BOM 会让首个标签匹配失败，先剥离（Node 侧由 fs 读取时的编码处理吃掉）
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    if content.trim().is_empty() {
        return Vec::new();
    }

    let mut lines: Vec<LyricLine> = Vec::new();
    for src in split_lrc_lines(content) {
        if src.trim().is_empty() {
            continue;
        }
        for item in match_line(src) {
            // meta 先行拦截，再判歌词行；两者都不是则丢弃
            if check_is_valid_meta(&item.raw) {
                continue;
            }
            if !check_is_valid_line(&item.raw) {
                continue;
            }
            // parseTagTime 失败时 Node 用 || 0 兜底，不丢行
            let start = parse_tag_time(&item.tag).unwrap_or(0);
            lines.push(LyricLine {
                start,
                end: 0,
                text: item.content,
            });
        }
    }

    // 先按 start 稳定排序，再回填 end：
    // find_active_line 用二分查找，前置条件就是「按 start 升序」；而 LRC 允许
    // 同一行挂多个时间标签（`[00:30.00][00:10.00]词`），源文件顺序不等于时间顺序。
    // 排序必须在回填之前，否则 end 仍按源顺序取「下一行」，和排好的顺序错位。
    // 稳定排序保证同一时间戳的多行保持源文件里的先后。
    lines.sort_by_key(|line| line.start);

    // end 回填：用下一行 start 覆盖当前行 end；末行保持 0
    for i in 0..lines.len().saturating_sub(1) {
        lines[i].end = lines[i + 1].start;
    }

    lines
}

/// 按 BOM 判定编码后解码歌词文本。
///
/// 原来一律 `from_utf8_lossy`，永不失败 —— GBK 歌词整篇变成 U+FFFD 还报「成功」，
/// 用户看到满屏问号却拿不到任何错误。这里改成：有 BOM 就按 BOM 解，没有 BOM 只接受
/// 合法 UTF-8，其余明确报编码错误。
///
/// 只用标准库：UTF-16 走 `char::decode_utf16`，不引 encoding_rs
/// （本机离线，crates.io 缓存里没有这个包）。
fn decode_lyric_bytes(path: &Path, bytes: &[u8]) -> Result<String> {
    // UTF-8 BOM
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return std::str::from_utf8(rest)
            .map(str::to_string)
            .map_err(|_| AuroraError::encoding(path, "带 UTF-8 BOM 但后续字节不是合法 UTF-8"));
    }
    // UTF-16LE BOM：FF FE（Windows 记事本存 .lrc 的常见格式）
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16(path, rest, true);
    }
    // UTF-16BE BOM：FE FF
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16(path, rest, false);
    }
    std::str::from_utf8(bytes)
        .map(str::to_string)
        .map_err(|_| {
            AuroraError::encoding(path, "既不是 UTF-8 也没有 UTF-16 BOM；GBK 歌词请先转码")
        })
}

/// 解 UTF-16（按字节序）。孤立的代理项用 U+FFFD 顶替，不让一条坏序列毁掉整篇歌词。
fn decode_utf16(path: &Path, bytes: &[u8], little_endian: bool) -> Result<String> {
    if bytes.len() % 2 != 0 {
        return Err(AuroraError::encoding(
            path,
            "UTF-16 字节数为奇数，文件可能被截断",
        ));
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect();
    let mut out = String::with_capacity(units.len());
    for decoded in char::decode_utf16(units) {
        out.push(decoded.unwrap_or('\u{FFFD}'));
    }
    Ok(out)
}

/// 读取 .lrc 文件并解析。只读操作。
pub fn parse_lrc_file(path: &Path) -> Result<Vec<LyricLine>> {
    let bytes = std::fs::read(path).map_err(|e| AuroraError::tag(path, e))?;
    let text = decode_lyric_bytes(path, &bytes)?;
    Ok(parse_lrc(&text))
}

/// 递归扫描目录下所有 .lrc，返回 路径 → 行数组 的映射。
///
/// 以路径为键，供影子框架按 keyField 配对。
#[derive(Debug, Serialize)]
pub struct LyricFile {
    pub path: String,
    pub lines: Vec<LyricLine>,
}

/// 扫描结果：解析成功的文件 + 失败统计。
///
/// 加这个结构是为了让「单条失败不中断整次扫描」这句话在返回值里看得见：
/// 原来只返回 `Vec<LyricFile>`，调用方无从知道目录里有多少条没读出来。
#[derive(Debug, Serialize)]
pub struct LyricScanReport {
    pub files: Vec<LyricFile>,
    pub failed_count: usize,
    /// 失败样例，最多保留 `MAX_FAILED_SAMPLES` 条，避免一个全坏目录撑爆返回值
    pub failed_samples: Vec<String>,
}

/// 失败样例上限。
const MAX_FAILED_SAMPLES: usize = 8;

/// 扫描目录内所有 .lrc 文件并解析，返回成功文件 + 失败统计。只读。
///
/// 单条文件读不出来（编码不认识、权限、被独占）只记一次失败并继续，
/// 绝不把单条失败升级成整目录失败 —— 目录里有一首坏歌词不该让整个歌词页空掉。
pub fn scan_lyrics_report(root: &Path) -> Result<LyricScanReport> {
    if !root.is_dir() {
        return Err(AuroraError::InvalidInput(format!(
            "{} 不是目录",
            root.display()
        )));
    }

    let mut out: Vec<LyricFile> = Vec::new();
    let mut failed_count = 0usize;
    let mut failed_samples: Vec<String> = Vec::new();
    for entry in walkdir::WalkDir::new(root).follow_links(false) {
        let entry = match entry {
            Ok(e) => e,
            Err(error) => {
                // 遍历器自己报错（权限、符号链接成环）也只跳过这一条
                failed_count += 1;
                if failed_samples.len() < MAX_FAILED_SAMPLES {
                    failed_samples.push(error.to_string());
                }
                continue;
            }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let is_lrc = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("lrc"))
            .unwrap_or(false);
        if !is_lrc {
            continue;
        }
        match parse_lrc_file(path) {
            Ok(lines) => out.push(LyricFile {
                path: path.display().to_string(),
                lines,
            }),
            Err(error) => {
                failed_count += 1;
                if failed_samples.len() < MAX_FAILED_SAMPLES {
                    failed_samples.push(format!("{}: {error}", path.display()));
                }
            }
        }
    }

    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(LyricScanReport {
        files: out,
        failed_count,
        failed_samples,
    })
}

/// 扫描目录内所有 .lrc 文件并解析，只要成功的那些。只读。
///
/// 保留旧签名给既有调用方（`aurora-native` 的 `scan_lyrics`）；
/// 需要失败统计的调用方用 `scan_lyrics_report`。
pub fn scan_lyrics(root: &Path) -> Result<Vec<LyricFile>> {
    Ok(scan_lyrics_report(root)?.files)
}

/// 序列化为 JSON，供 Node 侧解析。
pub fn scan_lyrics_json(root: &Path) -> Result<String> {
    Ok(serde_json::to_string(&scan_lyrics(root)?)?)
}

/// 序列化扫描报告（含失败统计）为 JSON，供 Node 侧解析。
pub fn scan_lyrics_report_json(root: &Path) -> Result<String> {
    Ok(serde_json::to_string(&scan_lyrics_report(root)?)?)
}

/// 匹配成功的歌词行及前后文窗口与进度。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LyricLineMatch {
    pub index: usize,
    pub start: u64,
    pub end: u64,
    pub text: String,
    pub progress: f64,
    pub prev_text: Option<String>,
    pub next_text: Option<String>,
}

/// 在歌词行数组中按当前播放毫秒二分查找高亮行，并计算行内进度与前后行。
///
/// **前置条件**：`lines` 必须按 `start` 升序（`parse_lrc` 已保证）。
/// 二分查找依赖单调性，乱序输入不会 panic，但会静默返回错误的行 ——
/// 所以这里用 debug_assert 在调试构建里立刻炸出来。
pub fn find_active_line(lines: &[LyricLine], time_ms: u64) -> Option<LyricLineMatch> {
    if lines.is_empty() {
        return None;
    }
    debug_assert!(
        lines.windows(2).all(|pair| pair[0].start <= pair[1].start),
        "find_active_line 要求歌词行按 start 升序，调用方需先排序"
    );

    // 若当前播放时间早于首行，返回首行但进度为 0
    if time_ms < lines[0].start {
        return Some(LyricLineMatch {
            index: 0,
            start: lines[0].start,
            end: lines[0].end,
            text: lines[0].text.clone(),
            progress: 0.0,
            prev_text: None,
            next_text: lines.get(1).map(|l| l.text.clone()),
        });
    }

    // 二分查找满足 start <= time_ms 的最大下标
    let mut low = 0;
    let mut high = lines.len() - 1;
    let mut best = 0;

    while low <= high {
        let mid = low + (high - low) / 2;
        if lines[mid].start <= time_ms {
            best = mid;
            low = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            high = mid - 1;
        }
    }

    let line = &lines[best];
    let progress = if line.end > line.start {
        ((time_ms.saturating_sub(line.start)) as f64 / (line.end - line.start) as f64)
            .clamp(0.0, 1.0)
    } else {
        1.0
    };

    Some(LyricLineMatch {
        index: best,
        start: line.start,
        end: line.end,
        text: line.text.clone(),
        progress,
        prev_text: if best > 0 {
            lines.get(best - 1).map(|l| l.text.clone())
        } else {
            None
        },
        next_text: lines.get(best + 1).map(|l| l.text.clone()),
    })
}

/// 桌面歌词窗口外观合成参数（对齐 Apple Design 毛玻璃规范）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DesktopLyricAppearance {
    pub bg_opacity: f64,
    pub text_opacity: f64,
    pub font_weight: u32,
    pub background_rgba: String,
    pub text_opacity_str: String,
    pub shadow_rgba: String,
    pub stroke_width_px: u32,
}

/// 计算桌面歌词合成外观与 CSS 变量。
///
/// `text_opacity_percent` 入参是**百分数 0..100**，出参同名字段 `text_opacity`
/// 却是 **0..1 比率**（内部除以 100 并夹到 0.06..1）。同名不同单位是这里最容易
/// 读错的地方，所以入参形参显式带 `_percent` 后缀；出参字段名不能改 ——
/// `aurora-app/src/window.rs:79-85` 与 `aurora-app/src/desktop_lyric_window.rs:79-85`
/// 在消费它。
pub fn compute_desktop_lyric_appearance(
    bg_opacity: f64,
    text_opacity_percent: f64,
    font_weight: u32,
    shadow_opacity: f64,
    stroke_width: u32,
) -> DesktopLyricAppearance {
    debug_assert!(
        text_opacity_percent >= 0.0 && text_opacity_percent <= 100.0,
        "text_opacity_percent 是百分数 0..100，传 0..1 的比率进来会静默变成 6% 不透明度"
    );
    let bg_clamped = bg_opacity.clamp(0.0, 1.0);
    let text_clamped = (text_opacity_percent / 100.0).clamp(0.06, 1.0);
    let fw_clamped = font_weight.clamp(100, 900);
    let shadow_clamped = shadow_opacity.clamp(0.0, 1.0);
    let stroke_clamped = stroke_width.clamp(0, 12);

    DesktopLyricAppearance {
        bg_opacity: bg_clamped,
        text_opacity: text_clamped,
        font_weight: fw_clamped,
        background_rgba: format!("rgba(9, 12, 11, {:.2})", bg_clamped),
        text_opacity_str: format!("{:.2}", text_clamped),
        shadow_rgba: format!("rgba(0, 0, 0, {:.2})", shadow_clamped),
        stroke_width_px: stroke_clamped,
    }
}

/// 迷你播放器窗口外观合成参数。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MiniPlayerAppearance {
    pub opacity: f64,
    pub bg_rgba: String,
    pub hover_rgba: String,
    pub border_rgba: String,
}

/// 计算迷你播放器合成外观与 CSS 变量。
pub fn compute_mini_player_appearance(opacity_percent: f64) -> MiniPlayerAppearance {
    let op = (opacity_percent / 100.0).clamp(0.10, 1.0);
    // 上下都要夹住：只 `.min(1.0)` 时，op 为负会算出负的 hover 透明度，
    // 落到 CSS 里是非法值，整条 hover 规则会被浏览器丢掉。
    let hover_op = (op + 0.18).clamp(0.0, 1.0);

    MiniPlayerAppearance {
        opacity: op,
        bg_rgba: format!("rgba(31, 33, 31, {:.2})", op),
        hover_rgba: format!("rgba(35, 37, 34, {:.2})", hover_op),
        border_rgba: "rgba(255, 255, 255, 0.20)".to_string(),
    }
}

/// 逐字歌词跨度单元（支持卡拉OK逐字时间戳）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyllableSpan {
    pub text: String,
    pub start_ms: u64,
    pub duration_ms: u64,
}

/// 包含逐字时间戳的单行歌词模型。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyllableLine {
    pub start_ms: u64,
    pub end_ms: u64,
    pub raw_text: String,
    pub syllables: Vec<SyllableSpan>,
}

/// 逐字歌词推进进度切分。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyllableProgress {
    pub current_syllable_index: usize,
    pub syllable_progress: f64,
    pub line_progress: f64,
    pub sang_text: String,
    pub current_text: String,
    pub unsang_text: String,
}

/// 桌面歌词结构化排版渲染帧。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DesktopLyricRenderFrame {
    pub main_text: String,
    pub sub_text: Option<String>,
    pub highlight_ratio: f64,
    pub active_color: String,
    pub normal_color: String,
    pub background_rgba: String,
    pub font_size: u32,
    pub font_weight: u32,
    pub is_playing: bool,
}

/// 解析单个逐字标签体（`<...>` 之间的内容），返回 (起点毫秒, 时长毫秒)。
///
/// 三个兜底值都不是随手写的，改之前先看清楚它们的来源：
/// · 起点解析失败 → 沿用 `current_offset`（上一段的结束位置）。有些源只写时长不写
///   起点，沿用游标这一句才能紧接上一句，而不是跳回 0 让整行从头上色；
/// · 起点是分秒格式（`<00:12.34>`）时，时长取 350ms —— 逐字跨度的常见中位数，
///   Node 侧同一分支用的也是 350，两边必须一致；
/// · 两种都解析不出来时，起点沿用游标、时长 300ms，与 Node 侧的 `|| 300` 对齐。
fn parse_syllable_tag(tag: &str, current_offset: u64) -> (u64, u64) {
    if let Some((st, dur)) = tag.split_once(',') {
        let start_ms = st.trim().parse::<u64>().unwrap_or(current_offset);
        let duration_ms = dur.trim().parse::<u64>().unwrap_or(300);
        (start_ms, duration_ms)
    } else if let Some(parsed) = parse_time(tag) {
        (parsed, 350)
    } else {
        (current_offset, 300)
    }
}

/// 解析单行逐字时间标签歌词。
///
/// 支持格式：
/// 1. 毫秒绝对时间戳：`[00:12.34]<12340,300>你<12640,400>好`
/// 2. 分秒时间戳：`[00:12.34]<00:12.34>你<00:12.74>好`
/// 3. 普通非逐字行：按字符长度均分行时长。
pub fn parse_syllable_line(raw: &str) -> Option<SyllableLine> {
    let line_str = raw.trim();
    if line_str.is_empty() {
        return None;
    }

    // 提取行首时间标签，如 [00:12.34]
    let (line_start_ms, body) = if let Some(stripped) = line_str.strip_prefix('[') {
        if let Some((tag, rest)) = stripped.split_once(']') {
            let start = parse_time(tag)?;
            (start, rest.trim())
        } else {
            return None;
        }
    } else {
        return None;
    };

    if body.is_empty() {
        return Some(SyllableLine {
            start_ms: line_start_ms,
            end_ms: line_start_ms,
            raw_text: String::new(),
            syllables: Vec::new(),
        });
    }

    let mut syllables = Vec::new();
    let chars: Vec<char> = body.chars().collect();
    let mut current_offset = line_start_ms;
    let mut i = 0;

    while i < chars.len() {
        if chars[i] == '<' {
            // 先确认后面确实有闭合 '>' 再消费：未闭合的 '<' 若按标签处理，
            // 会把整行剩余文本全吞进标签缓冲，用户看到这句歌词凭空消失。
            if let Some(rel) = chars[i + 1..].iter().position(|c| *c == '>') {
                let close = i + 1 + rel;
                let tag_buf: String = chars[i + 1..close].iter().collect();
                let (span_start, span_duration) = parse_syllable_tag(&tag_buf, current_offset);

                // 提取紧随其后的字词内容直到下一个 '<' 或行尾
                let text_end = chars[close + 1..]
                    .iter()
                    .position(|c| *c == '<')
                    .map(|rel| close + 1 + rel)
                    .unwrap_or(chars.len());
                let text_buf: String = chars[close + 1..text_end].iter().collect();
                i = text_end;

                if !text_buf.is_empty() {
                    syllables.push(SyllableSpan {
                        text: text_buf,
                        start_ms: span_start,
                        duration_ms: span_duration,
                    });
                    current_offset = span_start.saturating_add(span_duration);
                }
                continue;
            }
            // 未闭合：落到下面的普通文本分支，'<' 作为字面字符保留下来
        }

        // 普通无标签字词，整段提取。从 i 之后开始找下一个 '<'，
        // 保证未闭合的 '<' 至少消费掉自己，不会原地打转。
        let scan_from = if chars[i] == '<' { i + 1 } else { i };
        let text_end = chars[scan_from..]
            .iter()
            .position(|c| *c == '<')
            .map(|rel| scan_from + rel)
            .unwrap_or(chars.len());
        let text_buf: String = chars[i..text_end].iter().collect();
        i = text_end;

        let dur = (text_buf.chars().count() as u64)
            .saturating_mul(280)
            .max(1000);
        syllables.push(SyllableSpan {
            text: text_buf,
            start_ms: current_offset,
            duration_ms: dur,
        });
        current_offset = current_offset.saturating_add(dur);
    }

    let end_ms = syllables
        .last()
        .map(|s| s.start_ms.saturating_add(s.duration_ms))
        .unwrap_or(line_start_ms);

    let raw_text = syllables
        .iter()
        .map(|s| s.text.as_str())
        .collect::<Vec<_>>()
        .join("");

    Some(SyllableLine {
        start_ms: line_start_ms,
        end_ms,
        raw_text,
        syllables,
    })
}

/// 解析全篇 LRC 为包含逐字时间戳的 SyllableLine 列表。
pub fn parse_syllables_lrc(lrc_text: &str) -> Vec<SyllableLine> {
    // 与 parse_lrc 共用同一个切分入口，CRLF 文件下两套解析才不会看到不同的行
    split_lrc_lines(lrc_text)
        .into_iter()
        .filter_map(parse_syllable_line)
        .filter(|l| !l.raw_text.is_empty())
        .collect()
}

/// 计算当前时间戳在单行逐字歌词中的详细推进进度。
pub fn compute_syllable_progress(line: &SyllableLine, time_ms: u64) -> SyllableProgress {
    if line.syllables.is_empty() {
        return SyllableProgress {
            current_syllable_index: 0,
            syllable_progress: 0.0,
            line_progress: 0.0,
            sang_text: String::new(),
            current_text: String::new(),
            unsang_text: String::new(),
        };
    }

    let line_dur = (line.end_ms.saturating_sub(line.start_ms)).max(1);
    let line_prog = ((time_ms.saturating_sub(line.start_ms)) as f64 / line_dur as f64).clamp(0.0, 1.0);

    if time_ms < line.start_ms {
        return SyllableProgress {
            current_syllable_index: 0,
            syllable_progress: 0.0,
            // 用算出来的 line_prog 而不是写死 0：行时长本身异常（end <= start）时
            // 两者不相等，写死会让「行进度」和「音节进度」互相矛盾。
            line_progress: line_prog,
            sang_text: String::new(),
            current_text: String::new(),
            unsang_text: line.raw_text.clone(),
        };
    }

    if time_ms >= line.end_ms {
        return SyllableProgress {
            current_syllable_index: line.syllables.len().saturating_sub(1),
            syllable_progress: 1.0,
            line_progress: line_prog,
            sang_text: line.raw_text.clone(),
            current_text: String::new(),
            unsang_text: String::new(),
        };
    }

    let mut sang_acc = String::new();
    let mut current_idx = 0;
    let mut curr_prog = 0.0;
    let mut current_txt = String::new();
    let mut unsang_acc = String::new();

    // 第一个命中的跨度就是「正在唱」的那个，命中后不再改 current_idx：
    // 跨度起点不保证单调（逐字标签可以乱序），不加这个锁的话，后面一个
    // 起点更晚但已经唱完的跨度会把 current_idx 覆盖成一个已完成的字符，
    // 进度条于是往回跳。
    let mut found_current = false;
    for (idx, span) in line.syllables.iter().enumerate() {
        let span_end = span.start_ms.saturating_add(span.duration_ms);
        if !found_current && time_ms >= span_end {
            sang_acc.push_str(&span.text);
        } else if !found_current && time_ms >= span.start_ms {
            found_current = true;
            current_idx = idx;
            let span_dur = span.duration_ms.max(1);
            curr_prog = ((time_ms - span.start_ms) as f64 / span_dur as f64).clamp(0.0, 1.0);
            current_txt = span.text.clone();
        } else {
            unsang_acc.push_str(&span.text);
        }
    }

    SyllableProgress {
        current_syllable_index: current_idx,
        syllable_progress: curr_prog,
        line_progress: line_prog,
        sang_text: sang_acc,
        current_text: current_txt,
        unsang_text: unsang_acc,
    }
}

/// 生成桌面歌词排版渲染帧，整合进度比例、外观色彩与文字排印。
pub fn render_desktop_lyric_frame(
    main_line: &str,
    sub_line: Option<&str>,
    progress: f64,
    active_color: &str,
    normal_color: &str,
    appearance: &DesktopLyricAppearance,
    font_size: u32,
    is_playing: bool,
) -> DesktopLyricRenderFrame {
    DesktopLyricRenderFrame {
        main_text: main_line.to_string(),
        sub_text: sub_line.map(str::to_string),
        highlight_ratio: progress.clamp(0.0, 1.0),
        active_color: active_color.to_string(),
        normal_color: normal_color.to_string(),
        background_rgba: appearance.background_rgba.clone(),
        font_size: font_size.clamp(14, 72),
        font_weight: appearance.font_weight,
        is_playing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aurora-lyrics-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("sandbox");
        dir
    }

    fn utf16le_bytes(text: &str) -> Vec<u8> {
        let mut out = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    #[test]
    fn utf8_bom_is_stripped_before_parsing() {
        let dir = sandbox("bom-utf8");
        let file = dir.join("a.lrc");
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("[00:01.00]Hello".as_bytes());
        std::fs::write(&file, &bytes).expect("write");

        let lines = parse_lrc_file(&file).expect("parse");
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "Hello");
        assert_eq!(lines[0].start, 1000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn utf16le_bom_is_decoded_instead_of_mojibake() {
        let dir = sandbox("bom-utf16");
        let file = dir.join("b.lrc");
        std::fs::write(&file, utf16le_bytes("[00:02.50]中文歌词")).expect("write");

        let lines = parse_lrc_file(&file).expect("parse");
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "中文歌词");
        assert_eq!(lines[0].start, 2500);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gbk_without_bom_reports_encoding_error() {
        let dir = sandbox("gbk");
        let file = dir.join("c.lrc");
        // GBK 的「中文」：D6 D0 CE C4，不是合法 UTF-8，也没有 UTF-16 BOM
        std::fs::write(&file, [0xD6u8, 0xD0, 0xCE, 0xC4]).expect("write");

        let error = parse_lrc_file(&file).expect_err("必须报编码错误，不能静默变问号");
        assert!(
            error.to_string().starts_with("文本编码无法识别："),
            "got: {error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_lyrics_keeps_good_files_and_counts_failures() {
        let dir = sandbox("scan");
        std::fs::write(dir.join("good.lrc"), "[00:01.00]Good").expect("good");
        std::fs::write(dir.join("bad.lrc"), [0xD6u8, 0xD0, 0xCE, 0xC4]).expect("bad");

        let report = scan_lyrics_report(&dir).expect("scan");
        assert_eq!(report.files.len(), 1, "一条坏文件不该毁掉整次扫描");
        assert_eq!(report.failed_count, 1);
        assert!(report.failed_samples[0].contains("bad.lrc"), "{:?}", report.failed_samples);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_lrc_sorts_lines_by_start_before_backfilling_end() {
        // 源文件顺序与时间顺序相反：排序必须在 end 回填之前，否则 end 会错位
        let lines = parse_lrc("[00:30.00]B\n[00:10.00]A");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "A");
        assert_eq!(lines[0].start, 10000);
        assert_eq!(lines[0].end, 30000, "end 必须是排序后的下一行 start");
        assert_eq!(lines[1].text, "B");
        assert_eq!(lines[1].end, 0);
    }

    #[test]
    fn parse_time_saturates_instead_of_overflowing() {
        // hour 取 u64 上限：不饱和会 panic（debug）或回绕（release）
        assert_eq!(parse_time("18446744073709551615:00:00"), Some(u64::MAX));
        // 秒越界钳到 59：1 分 75.5 秒 → 1:59.5 = 119500ms
        assert_eq!(parse_time("1:75.5"), Some(119500));
    }

    #[test]
    fn unclosed_syllable_tag_keeps_remaining_text() {
        let line = parse_syllable_line("[00:01.00]你好<12").expect("parse");
        assert_eq!(line.raw_text, "你好<12", "未闭合的 '<' 必须按字面保留");
    }

    #[test]
    fn syllable_progress_keeps_first_matching_span() {
        // 两个跨度都覆盖 time_ms：后面那个起点更晚，不能把 current_idx 抢走
        let line = SyllableLine {
            start_ms: 0,
            end_ms: 5000,
            raw_text: "ab".to_string(),
            syllables: vec![
                SyllableSpan {
                    text: "a".to_string(),
                    start_ms: 0,
                    duration_ms: 1000,
                },
                SyllableSpan {
                    text: "b".to_string(),
                    start_ms: 50,
                    duration_ms: 2000,
                },
            ],
        };
        let progress = compute_syllable_progress(&line, 100);
        assert_eq!(progress.current_syllable_index, 0);
        assert_eq!(progress.current_text, "a");
    }

    #[test]
    fn mini_player_hover_opacity_stays_in_range() {
        // 下限输入：op 被夹到 0.10，hover 必须是 0.28 而不是负值
        let appearance = compute_mini_player_appearance(0.0);
        assert_eq!(appearance.hover_rgba, "rgba(35, 37, 34, 0.28)");
    }

    #[test]
    fn crlf_lines_are_split_identically_for_both_parsers() {
        // 行级与逐字级共用同一个切分入口，CRLF 下不能一个带 \r 一个不带
        let lines = parse_lrc("[00:01.00]A\r\n[00:02.00]B\r\n");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "A");
        assert_eq!(lines[1].text, "B");

        let syllables = parse_syllables_lrc("[00:01.00]A\r\n[00:02.00]B\r\n");
        assert_eq!(syllables.len(), 2);
        assert_eq!(syllables[0].raw_text, "A");
    }

    #[test]
    #[should_panic(expected = "升序")]
    fn find_active_line_debug_asserts_sorted_input() {
        let unsorted = vec![
            LyricLine {
                start: 5000,
                end: 0,
                text: "late".to_string(),
            },
            LyricLine {
                start: 1000,
                end: 0,
                text: "early".to_string(),
            },
        ];
        let _ = find_active_line(&unsorted, 6000);
    }
}
