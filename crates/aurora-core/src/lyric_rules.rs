//! 歌词净化规则（上游 v1.1.3+ `/app/lyricRules`）的解析、规则编译与清洗管线，全部在 Rust 内完成。
//!
//! 与上游 1.1.4 渲染层 `logger-DbLkdbgA.js` / `useLyricPlayer-*.js` 同口径：
//! - 规则文档分 `clean` / `creator` / `text` 三段（fuzzy/exact 关键字与正则、角色正则、噪声/制作信息/占位正则）；
//! - `compile_*` 跳过非法正则（对应上游 `compilePatterns` 的 try/catch）；默认规则表零跳过由单测保证；
//! - 清洗函数：`strip_meta_lines(lrc, drop_credits)`、`strip_placeholder_lines`、`clean_annotation_track`、
//!   `is_noise_content`、`is_credit_content`（中文间空白折叠后匹配）。

pub mod defaults {
    include!("lyric_rules_defaults.rs");
}

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanRules {
    pub mode: String,
    pub exact_check: u8,
    pub first_line_with_music_info: bool,
    pub fuzzy_keywords: Vec<String>,
    pub exact_keywords: Vec<String>,
    pub patterns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatorRules {
    pub mode: String,
    pub exact_check: u8,
    pub split: String,
    pub replace: bool,
    pub fuzzy_patterns: Vec<String>,
    pub zh_patterns: Vec<String>,
    pub en_patterns: Vec<String>,
    pub extra_patterns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRules {
    pub noise_patterns: Vec<String>,
    pub credit_patterns: Vec<String>,
    pub credit_prefix_patterns: Vec<String>,
    pub placeholder_patterns: Vec<String>,
}

/// 规则文档（`/app/lyricRules` 响应的 `data`，也是本地缓存的 `data`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricRuleSet {
    pub clean: CleanRules,
    pub creator: CreatorRules,
    pub text: TextRules,
}

fn as_mode(value: Option<&str>) -> String {
    match value {
        Some(v) if v.trim().eq_ignore_ascii_case("fuzzy") => "fuzzy".to_string(),
        _ => "exact".to_string(),
    }
}

fn as_percent(value: Option<f64>, fallback: u8) -> u8 {
    match value {
        Some(v) if v.is_finite() => v.round().clamp(0.0, 100.0) as u8,
        _ => fallback,
    }
}

/// 对应上游 `asStringArray`：非字符串条目跳过，trim 后丢弃空串。
fn strings(value: Option<&serde_json::Value>) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn field<'a>(
    record: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Option<&'a serde_json::Value> {
    record.get(key)
}

/// 线上 `/app/lyricRules` 的 `data` 是蛇形字段（`fuzzy_keywords`、`exact_check`…），上游主进程
/// `parseLyricRulesData` 把它归一化成驼峰快照；本函数同时接受两种写法（蛇形优先），
/// 使原始响应、归一化快照与本地默认文档都能直接喂给 Rust。
fn field_any<'a>(
    record: &'a serde_json::Map<String, serde_json::Value>,
    snake: &str,
    camel: &str,
) -> Option<&'a serde_json::Value> {
    record.get(snake).or_else(|| record.get(camel))
}

/// 解析规则文档（与上游 `parseLyricRulesData` 同校验：clean/creator/text 三段都必须是对象，否则 Err）。
pub fn parse_rule_set_json(data_json: &str) -> Result<LyricRuleSet, String> {
    let value: serde_json::Value = if data_json.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(data_json).map_err(|e| format!("歌词净化规则不是有效 JSON: {e}"))?
    };
    let root = value
        .as_object()
        .ok_or_else(|| "歌词净化规则缺少 clean/creator/text 对象".to_string())?;
    let mut sections = Vec::new();
    for key in ["clean", "creator", "text"] {
        match root.get(key).and_then(|v| v.as_object()) {
            Some(obj) => sections.push(obj),
            None => return Err(format!("歌词净化规则缺少 {key} 对象")),
        }
    }
    let clean = &sections[0];
    let creator = &sections[1];
    let text = &sections[2];
    let split = field(creator, "split")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/".to_string());
    Ok(LyricRuleSet {
        clean: CleanRules {
            mode: as_mode(field(clean, "mode").and_then(|v| v.as_str())),
            exact_check: as_percent(
                field_any(clean, "exact_check", "exactCheck").and_then(|v| v.as_f64()),
                40,
            ),
            first_line_with_music_info: field_any(
                clean,
                "first_line_with_music_info",
                "firstLineWithMusicInfo",
            )
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
            fuzzy_keywords: strings(field_any(clean, "fuzzy_keywords", "fuzzyKeywords")),
            exact_keywords: strings(field_any(clean, "exact_keywords", "exactKeywords")),
            patterns: strings(field(clean, "patterns")),
        },
        creator: CreatorRules {
            mode: as_mode(field(creator, "mode").and_then(|v| v.as_str())),
            exact_check: as_percent(
                field_any(creator, "exact_check", "exactCheck").and_then(|v| v.as_f64()),
                50,
            ),
            split,
            replace: field(creator, "replace")
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
            fuzzy_patterns: strings(field_any(creator, "fuzzy_patterns", "fuzzyPatterns")),
            zh_patterns: strings(field_any(creator, "zh_patterns", "zhPatterns")),
            en_patterns: strings(field_any(creator, "en_patterns", "enPatterns")),
            extra_patterns: strings(field_any(creator, "extra_patterns", "extraPatterns")),
        },
        text: TextRules {
            noise_patterns: strings(field_any(text, "noise_patterns", "noisePatterns")),
            credit_patterns: strings(field_any(text, "credit_patterns", "creditPatterns")),
            credit_prefix_patterns: strings(field_any(
                text,
                "credit_prefix_patterns",
                "creditPrefixPatterns",
            )),
            placeholder_patterns: strings(field_any(
                text,
                "placeholder_patterns",
                "placeholderPatterns",
            )),
        },
    })
}

fn to_strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

/// 上游内置默认规则（等价于 1.1.4 渲染层 `DEFAULT_COMPILED_RULES`）。
///
/// 注意：上游 `DEFAULT_EXACT_RULES` 已把 6 条 fuzzy 关键字展开在前，而远端规则编译时
/// `cleanExactRules = fuzzyKeywords + exactKeywords + patterns`；为让默认路径得到与上游
/// 完全相同的 17 条精确规则，这里把 `exact_keywords` 设为去掉前 6 条后的余下条目。
pub fn default_rule_set() -> LyricRuleSet {
    let fuzzy_src = defaults::DEFAULT_FUZZY_RULES;
    let exact_all = defaults::DEFAULT_EXACT_RULES;
    let rest = if exact_all.len() >= fuzzy_src.len() && &exact_all[..fuzzy_src.len()] == fuzzy_src {
        &exact_all[fuzzy_src.len()..]
    } else {
        exact_all
    };
    LyricRuleSet {
        clean: CleanRules {
            mode: "exact".to_string(),
            exact_check: 40,
            first_line_with_music_info: true,
            fuzzy_keywords: to_strings(fuzzy_src),
            exact_keywords: to_strings(rest),
            patterns: Vec::new(),
        },
        creator: CreatorRules {
            mode: "exact".to_string(),
            exact_check: 50,
            split: "/".to_string(),
            replace: true,
            fuzzy_patterns: to_strings(defaults::DEFAULT_CREATOR_FUZZY),
            zh_patterns: to_strings(defaults::DEFAULT_CREATOR_ZH),
            en_patterns: to_strings(defaults::DEFAULT_CREATOR_EN),
            extra_patterns: Vec::new(),
        },
        text: TextRules {
            noise_patterns: to_strings(defaults::DEFAULT_NOISE_PATTERNS),
            credit_patterns: to_strings(defaults::DEFAULT_CREDIT_PATTERNS),
            credit_prefix_patterns: to_strings(defaults::DEFAULT_CREDIT_PREFIX_PATTERNS),
            placeholder_patterns: to_strings(defaults::DEFAULT_PLACEHOLDER_PATTERNS),
        },
    }
}

#[derive(Debug, Clone)]
pub struct RuleError {
    pub index: usize,
    pub pattern: String,
    pub error: String,
}

/// 编译后的规则集：所有正则已编译（大小写不敏感），失败的条目跳过并记录。
pub struct CompiledRules {
    pub clean_fuzzy_rules: Vec<Regex>,
    pub clean_exact_rules: Vec<Regex>,
    pub clean_exact_check: u8,
    pub first_line_with_music_info: bool,
    pub creator_fuzzy_rules: Vec<Regex>,
    pub creator_exact_rules: Vec<Regex>,
    pub creator_exact_check: u8,
    pub creator_split: String,
    pub creator_replace: bool,
    pub noise_patterns: Vec<Regex>,
    pub credit_patterns: Vec<Regex>,
    pub credit_prefix_patterns: Vec<Regex>,
    pub placeholder_patterns: Vec<Regex>,
    pub skipped: Vec<RuleError>,
}

fn escape_regex_literal(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    for ch in text.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn compile_patterns(patterns: &[String], group: &str, skipped: &mut Vec<RuleError>) -> Vec<Regex> {
    let mut compiled = Vec::new();
    for (index, raw) in patterns.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        match Regex::new(&format!("(?i){trimmed}")) {
            Ok(regex) => compiled.push(regex),
            Err(error) => skipped.push(RuleError {
                index,
                pattern: format!("{group}: {trimmed}"),
                error: error.to_string(),
            }),
        }
    }
    compiled
}

fn compile_keywords(keywords: &[String], group: &str, skipped: &mut Vec<RuleError>) -> Vec<Regex> {
    let mut compiled = Vec::new();
    for (index, keyword) in keywords.iter().enumerate() {
        let trimmed = keyword.trim();
        if trimmed.is_empty() {
            continue;
        }
        match Regex::new(&format!("(?i){}", escape_regex_literal(trimmed))) {
            Ok(regex) => compiled.push(regex),
            Err(error) => skipped.push(RuleError {
                index,
                pattern: format!("{group}: {trimmed}"),
                error: error.to_string(),
            }),
        }
    }
    compiled
}

/// 把规则文档（JSON）编译为可执行匹配器；空串等同默认文档（缺段报错）。
pub fn compile_rules_json(data_json: &str) -> Result<CompiledRules, String> {
    let rule_set = parse_rule_set_json(data_json)?;
    Ok(compile_rule_set(&rule_set))
}

pub fn compile_default_rules() -> CompiledRules {
    compile_rule_set(&default_rule_set())
}

pub fn compile_rule_set(rule_set: &LyricRuleSet) -> CompiledRules {
    let mut skipped = Vec::new();
    let clean_fuzzy_keywords = compile_keywords(
        &rule_set.clean.fuzzy_keywords,
        "clean.fuzzyKeywords",
        &mut skipped,
    );
    let clean_exact_keywords = compile_keywords(
        &rule_set.clean.exact_keywords,
        "clean.exactKeywords",
        &mut skipped,
    );
    let clean_patterns = compile_patterns(&rule_set.clean.patterns, "clean.patterns", &mut skipped);
    let clean_fuzzy_rules = clean_fuzzy_keywords
        .iter()
        .cloned()
        .chain(clean_patterns.iter().cloned())
        .collect();
    let clean_exact_rules = clean_fuzzy_keywords
        .iter()
        .cloned()
        .chain(clean_exact_keywords.iter().cloned())
        .chain(clean_patterns.iter().cloned())
        .collect();

    let creator_fuzzy = compile_patterns(
        &rule_set.creator.fuzzy_patterns,
        "creator.fuzzyPatterns",
        &mut skipped,
    );
    let creator_zh = compile_patterns(
        &rule_set.creator.zh_patterns,
        "creator.zhPatterns",
        &mut skipped,
    );
    let creator_en = compile_patterns(
        &rule_set.creator.en_patterns,
        "creator.enPatterns",
        &mut skipped,
    );
    let creator_extra = compile_patterns(
        &rule_set.creator.extra_patterns,
        "creator.extraPatterns",
        &mut skipped,
    );
    let creator_fuzzy_rules = creator_fuzzy
        .iter()
        .cloned()
        .chain(creator_extra.iter().cloned())
        .collect();
    let creator_exact_rules = creator_fuzzy
        .iter()
        .cloned()
        .chain(creator_zh.iter().cloned())
        .chain(creator_en.iter().cloned())
        .chain(creator_extra.iter().cloned())
        .collect();

    CompiledRules {
        clean_fuzzy_rules,
        clean_exact_rules,
        clean_exact_check: rule_set.clean.exact_check,
        first_line_with_music_info: rule_set.clean.first_line_with_music_info,
        creator_fuzzy_rules,
        creator_exact_rules,
        creator_exact_check: rule_set.creator.exact_check,
        creator_split: rule_set.creator.split.clone(),
        creator_replace: rule_set.creator.replace,
        noise_patterns: compile_patterns(
            &rule_set.text.noise_patterns,
            "text.noisePatterns",
            &mut skipped,
        ),
        credit_patterns: compile_patterns(
            &rule_set.text.credit_patterns,
            "text.creditPatterns",
            &mut skipped,
        ),
        credit_prefix_patterns: compile_patterns(
            &rule_set.text.credit_prefix_patterns,
            "text.creditPrefixPatterns",
            &mut skipped,
        ),
        placeholder_patterns: compile_patterns(
            &rule_set.text.placeholder_patterns,
            "text.placeholderPatterns",
            &mut skipped,
        ),
        skipped,
    }
}

fn test_any(patterns: &[Regex], text: &str) -> bool {
    patterns.iter().any(|rx| rx.is_match(text))
}

/// 去掉逐字 `<...>` 标签（`<` 与 `>` 之间至少一个字符才视为标签，未闭合的 `<` 原样保留），
/// 再把连续空白折叠为一个空格并 trim（对应上游 `plainLyricBody`）。
pub fn plain_lyric_body(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut stripped = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            if let Some(rel) = chars[i + 1..].iter().position(|&c| c == '>') {
                if rel >= 1 {
                    i = i + 1 + rel + 1;
                    continue;
                }
            }
        }
        stripped.push(chars[i]);
        i += 1;
    }
    let mut out = String::with_capacity(stripped.len());
    let mut pending_space = false;
    for ch in stripped.chars() {
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out
}

/// 把行拆成 (前缀 = 行首空白之后连续的 `[...]` 标签, 其余正文)。无标签时前缀为空串、正文为去掉行首空白的整行。
/// 对应上游 `LINE_PREFIX_RE = /^\s*((?:\[[^\]]+\])*)(.*)$/`。
pub fn split_line_prefix(line: &str) -> (&str, &str) {
    let trimmed = line.trim_start();
    let bytes = trimmed.as_bytes();
    let mut end = 0;
    let mut i = 0;
    while i < bytes.len() && bytes[i] == b'[' {
        match trimmed[i + 1..].find(']') {
            Some(rel) if rel >= 1 => {
                i = i + 1 + rel + 1;
                end = i;
            }
            _ => break,
        }
    }
    if end == 0 {
        ("", trimmed)
    } else {
        (&trimmed[..end], &trimmed[end..])
    }
}

/// 折叠 CJK 统一表意文字之间的空白（对应上游 `isCreditContent` 的 compact 预处理）。
pub fn compact_cjk_spaces(text: &str) -> String {
    let is_cjk =
        |c: char| ('\u{3400}'..='\u{4dbf}').contains(&c) || ('\u{4e00}'..='\u{9fff}').contains(&c);
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        out.push(c);
        if is_cjk(c) {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j > i + 1 && j < chars.len() && is_cjk(chars[j]) {
                i = j;
                continue;
            }
        }
        i += 1;
    }
    out
}

impl CompiledRules {
    pub fn is_noise_content(&self, text: &str) -> bool {
        test_any(&self.noise_patterns, text)
    }

    pub fn is_credit_content(&self, text: &str) -> bool {
        let compact = compact_cjk_spaces(text);
        test_any(&self.credit_patterns, &compact)
            || test_any(&self.credit_prefix_patterns, &compact)
    }

    /// 正文是否属于噪声行；`drop_credits` 为真时制作信息行也算（用于翻译/音译轨）。
    pub fn is_meta_content(&self, text: &str, drop_credits: bool) -> bool {
        self.is_noise_content(text) || (drop_credits && self.is_credit_content(text))
    }

    /// 与上游 `stripMetaLines(lrc, dropCredits)` 同语义：命中行只保留时间标签前缀，其余行原样。
    pub fn strip_meta_lines(&self, lrc: &str, drop_credits: bool) -> String {
        if lrc.trim().is_empty() {
            return lrc.to_string();
        }
        lrc.split('\n')
            .map(|raw| {
                let line = raw.strip_suffix('\r').unwrap_or(raw);
                let (prefix, content) = split_line_prefix(line);
                let text = plain_lyric_body(content);
                if !text.is_empty() && self.is_meta_content(&text, drop_credits) {
                    prefix.to_string()
                } else {
                    line.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// 与上游 `stripPlaceholderLines` 同语义：有前缀且正文命中占位正则的行，正文置空只留前缀。
    pub fn strip_placeholder_lines(&self, text: &str) -> String {
        if text.trim().is_empty() {
            return text.to_string();
        }
        text.split('\n')
            .map(|raw| {
                let line = raw.strip_suffix('\r').unwrap_or(raw);
                let (prefix, content) = split_line_prefix(line);
                if prefix.is_empty() {
                    return line.to_string();
                }
                let body = plain_lyric_body(content);
                if !body.is_empty() && test_any(&self.placeholder_patterns, &body) {
                    prefix.to_string()
                } else {
                    line.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn is_annotation_empty(&self, text: &str) -> bool {
        if text.trim().is_empty() {
            return true;
        }
        text.split('\n').all(|raw| {
            let line = raw.strip_suffix('\r').unwrap_or(raw);
            plain_lyric_body(split_line_prefix(line).1).is_empty()
        })
    }

    /// 翻译/音译轨：剥噪声与制作信息行 → 占位行置空 → 整轨实质为空则返回空串。
    pub fn clean_annotation_track(&self, text: &str) -> String {
        if text.trim().is_empty() {
            return String::new();
        }
        let cleaned = self.strip_placeholder_lines(&self.strip_meta_lines(text, true));
        if self.is_annotation_empty(&cleaned) {
            String::new()
        } else {
            cleaned
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_rules_compile_without_skips() {
        let compiled = compile_default_rules();
        assert!(
            compiled.skipped.is_empty(),
            "默认规则存在无法编译的正则: {:?}",
            compiled
                .skipped
                .iter()
                .map(|e| (&e.pattern, &e.error))
                .collect::<Vec<_>>()
        );
        assert_eq!(compiled.clean_exact_rules.len(), 17);
        assert_eq!(compiled.clean_fuzzy_rules.len(), 6);
        assert_eq!(compiled.creator_fuzzy_rules.len(), 22);
        assert_eq!(compiled.creator_exact_rules.len(), 22 + 240 + 229);
        assert_eq!(compiled.noise_patterns.len(), 1);
        assert_eq!(compiled.credit_patterns.len(), 1);
        assert_eq!(compiled.credit_prefix_patterns.len(), 1);
        assert_eq!(compiled.placeholder_patterns.len(), 1);
        assert_eq!(compiled.clean_exact_check, 40);
        assert_eq!(compiled.creator_exact_check, 50);
        assert_eq!(compiled.creator_split, "/");
        assert!(compiled.creator_replace);
    }

    #[test]
    fn parse_rule_set_validates_sections_and_normalizes_fields() {
        let good = r##"{
          "clean": {"mode":"Fuzzy","exactCheck":140.4,"firstLineWithMusicInfo":false,"fuzzyKeywords":[" a ",3,"", "b"],"exactKeywords":["c"],"patterns":["x+"]},
          "creator": {"mode":"exact","exactCheck":-3,"split":"  ","replace":false,"fuzzyPatterns":["f"],"zhPatterns":["z"],"enPatterns":["e"],"extraPatterns":[" x "]},
          "text": {"noisePatterns":["n"],"creditPatterns":["c"],"creditPrefixPatterns":["p"],"placeholderPatterns":["q"]}
        }"##;
        let set = parse_rule_set_json(good).expect("valid");
        assert_eq!(set.clean.mode, "fuzzy");
        assert_eq!(set.clean.exact_check, 100);
        assert!(!set.clean.first_line_with_music_info);
        assert_eq!(set.clean.fuzzy_keywords, vec!["a", "b"]);
        assert_eq!(set.creator.exact_check, 0);
        assert_eq!(set.creator.split, "/");
        assert!(!set.creator.replace);
        assert_eq!(set.creator.extra_patterns, vec!["x"]);
        assert!(parse_rule_set_json(r#"{"clean":{},"creator":{}}"#).is_err());
        assert!(parse_rule_set_json(r#"{"clean":[],"creator":{},"text":{}}"#).is_err());
        assert!(parse_rule_set_json("not json").is_err());
        let sparse = parse_rule_set_json(r#"{"clean":{},"creator":{},"text":{}}"#).expect("sparse");
        assert_eq!(sparse.clean.mode, "exact");
        assert_eq!(sparse.clean.exact_check, 40);
        assert!(sparse.clean.first_line_with_music_info);
        assert_eq!(sparse.creator.split, "/");
        assert!(sparse.creator.replace);
    }

    #[test]
    fn strip_meta_lines_keeps_time_tags_and_drops_noise_then_credits_when_asked() {
        let rules = compile_default_rules();
        let lrc = "[00:01.00]作词 : 方文山\n[00:02.00]爱你孤身走暗巷\n[00:03.00]由 AI 工具生成\n[00:04.00]PGM：某团队\n[00:05.00]和声Backing Vocals：张三\n[00:06.00]作曲：周杰伦\n[00:07.00]OP：某公司\nplain noise line AI生成";
        // 主歌词轨（dropCredits=false）：只清噪声行，制作信息留给 ExtractCreator 插件处理
        let cleaned = rules.strip_meta_lines(lrc, false);
        let lines: Vec<&str> = cleaned.split('\n').collect();
        assert_eq!(lines[0], "[00:01.00]作词 : 方文山");
        assert_eq!(lines[1], "[00:02.00]爱你孤身走暗巷");
        assert_eq!(lines[2], "[00:03.00]");
        assert_eq!(lines[3], "[00:04.00]PGM：某团队");
        assert_eq!(lines[7], "");
        // 翻译/音译轨（dropCredits=true）：噪声 + 制作信息（含 PGM 前缀）一并清空正文，只留时间标签
        let strict = rules.strip_meta_lines(lrc, true);
        let s: Vec<&str> = strict.split('\n').collect();
        assert_eq!(s[0], "[00:01.00]");
        assert_eq!(s[1], "[00:02.00]爱你孤身走暗巷");
        assert_eq!(s[2], "[00:03.00]");
        assert_eq!(s[3], "[00:04.00]");
        assert_eq!(s[4], "[00:05.00]");
        assert_eq!(s[5], "[00:06.00]");
        assert_eq!(s[6], "[00:07.00]");
        let credit_only = "[00:01.00]制作人：李四\n[00:02.00]Hello";
        assert_eq!(rules.strip_meta_lines(credit_only, false), credit_only);
        assert_eq!(
            rules.strip_meta_lines(credit_only, true),
            "[00:01.00]\n[00:02.00]Hello"
        );
        // 增强 LRC 的逐字标签先剥掉再匹配
        assert_eq!(
            rules.strip_meta_lines("[00:01.00]<00:01.00>由<00:01.50> AI 工具生成", false),
            "[00:01.00]"
        );
    }

    #[test]
    fn credit_detection_folds_spaces_between_cjk_and_prefix_variants() {
        let rules = compile_default_rules();
        assert!(rules.is_credit_content("作 词 : 方文山"));
        assert!(rules.is_credit_content("PGM: 某团队"));
        assert!(rules.is_credit_content("Lyricist: Someone"));
        assert!(rules.is_credit_content("母带后期混音师：张三"));
        assert!(rules.is_credit_content("题名：某人"));
        assert!(!rules.is_credit_content("爱你孤身走暗巷"));
        assert!(!rules.is_credit_content("OP is a song title without colon"));
        assert!(rules.is_noise_content("以下内容由AI生成"));
        assert!(!rules.is_noise_content("爱你孤身走暗巷"));
    }

    #[test]
    fn placeholder_and_annotation_track_cleaning_match_upstream() {
        let rules = compile_default_rules();
        let trans = "[00:01.00]//\n[00:02.00]英文翻译\n[00:03.00]作词 : 方文山\n[00:04.00]/";
        assert_eq!(
            rules.strip_placeholder_lines(trans),
            "[00:01.00]\n[00:02.00]英文翻译\n[00:03.00]作词 : 方文山\n[00:04.00]"
        );
        assert_eq!(
            rules.clean_annotation_track(trans),
            "[00:01.00]\n[00:02.00]英文翻译\n[00:03.00]\n[00:04.00]"
        );
        assert_eq!(
            rules.clean_annotation_track("[00:01.00]//\n[00:02.00]作曲：某人"),
            ""
        );
        assert_eq!(rules.clean_annotation_track("  "), "");
        // 没有前缀的占位行不处理
        assert_eq!(rules.strip_placeholder_lines("//\n正文"), "//\n正文");
    }

    #[test]
    fn remote_rules_override_and_compile_errors_are_skipped() {
        let remote = r##"{
          "clean": {"mode":"exact","exactCheck":40,"firstLineWithMusicInfo":true,"fuzzyKeywords":[],"exactKeywords":["版权声明"],"patterns":["(?=lookahead)bad","版权.{0,2}声明"]},
          "creator": {"mode":"fuzzy","exactCheck":60,"split":"&","replace":true,"fuzzyPatterns":["演唱"],"zhPatterns":[],"enPatterns":[],"extraPatterns":[]},
          "text": {"noisePatterns":["自定义噪声"],"creditPatterns":["自定义制作"],"creditPrefixPatterns":[],"placeholderPatterns":["^---$"]}
        }"##;
        let rules = compile_rules_json(remote).expect("remote rules");
        // (?=...) 在 Rust regex 不支持 → 跳过（与上游 try/catch 同语义），其余仍生效
        assert_eq!(rules.skipped.len(), 1);
        assert!(rules.skipped[0].pattern.contains("lookahead"));
        assert!(rules.is_noise_content("这里有自定义噪声内容"));
        assert!(!rules.is_noise_content("由 AI 工具生成"));
        assert!(rules.is_credit_content("自定义制作 某某"));
        assert!(rules.is_credit_content("自定义制作:某某"));
        assert_eq!(
            rules.strip_placeholder_lines("[00:01.00]---\n[00:02.00]正文"),
            "[00:01.00]\n[00:02.00]正文"
        );
        assert_eq!(rules.creator_split, "&");
        assert_eq!(rules.creator_exact_check, 60);
        assert_eq!(rules.creator_fuzzy_rules.len(), 1);
        assert_eq!(rules.creator_exact_rules.len(), 1);
        assert_eq!(rules.clean_exact_rules.len(), 2); // 1 keyword + 1 usable regex
        assert_eq!(rules.clean_fuzzy_rules.len(), 1); // patterns only (no fuzzy keywords)
    }

    #[test]
    fn plain_body_and_prefix_helpers_handle_tags_and_whitespace() {
        assert_eq!(
            plain_lyric_body("  <00:01.00>你 好 <00:02.00> 世界  "),
            "你 好 世界"
        );
        assert_eq!(plain_lyric_body("<a><b></b>"), "");
        // 与上游 <[^>]+> 一致：任意成对的 <...> 都视为标签剥除
        assert_eq!(plain_lyric_body("a < b > c"), "a c");
        assert_eq!(plain_lyric_body("未闭合<标签"), "未闭合<标签");
        assert_eq!(
            split_line_prefix("[00:01.00][00:02.00]作词 : X"),
            ("[00:01.00][00:02.00]", "作词 : X")
        );
        assert_eq!(split_line_prefix("  你好"), ("", "你好"));
        assert_eq!(split_line_prefix("  [t] hi"), ("[t]", " hi"));
        assert_eq!(split_line_prefix("[t]"), ("[t]", ""));
        assert_eq!(split_line_prefix("[未闭合"), ("", "[未闭合"));
        assert_eq!(split_line_prefix("[]x"), ("", "[]x"));
        assert_eq!(compact_cjk_spaces("作 词 : 方 文 山"), "作词 : 方文山");
        assert_eq!(compact_cjk_spaces("A B C"), "A B C");
        assert_eq!(compact_cjk_spaces("中文 English 中文"), "中文 English 中文");
    }

    #[test]
    fn parse_rule_set_accepts_upstream_snake_case_wire_document() {
        // 线上 /app/lyricRules 的 data 实际是蛇形字段（2026-12-26 QA profile 实拉 v6 证实），
        // 上游主进程 parseLyricRulesData 归一化为驼峰快照；Rust 同时接受两种写法，结果必须相同。
        let wire = r##"{
          "clean": {"mode":"fuzzy","exact_check":55,"first_line_with_music_info":false,"fuzzy_keywords":[" 版权所有 ","",7],"exact_keywords":["版权"],"patterns":["版权.{0,2}声明","(?=lookahead)bad"]},
          "creator": {"mode":"fuzzy","exact_check":70,"split":"&","replace":false,"fuzzy_patterns":["演唱"],"zh_patterns":["作词"],"en_patterns":["Lyricist"],"extra_patterns":["制作人"]},
          "text": {"noise_patterns":["自定义噪声"],"credit_patterns":["自定义制作"],"credit_prefix_patterns":["^PGM:"],"placeholder_patterns":["^---$"]}
        }"##;
        let camel = r##"{
          "clean": {"mode":"fuzzy","exactCheck":55,"firstLineWithMusicInfo":false,"fuzzyKeywords":[" 版权所有 ","",7],"exactKeywords":["版权"],"patterns":["版权.{0,2}声明","(?=lookahead)bad"]},
          "creator": {"mode":"fuzzy","exactCheck":70,"split":"&","replace":false,"fuzzyPatterns":["演唱"],"zhPatterns":["作词"],"enPatterns":["Lyricist"],"extraPatterns":["制作人"]},
          "text": {"noisePatterns":["自定义噪声"],"creditPatterns":["自定义制作"],"creditPrefixPatterns":["^PGM:"],"placeholderPatterns":["^---$"]}
        }"##;
        let wire_set = parse_rule_set_json(wire).expect("wire doc");
        let camel_set = parse_rule_set_json(camel).expect("camel doc");
        assert_eq!(wire_set, camel_set);
        assert_eq!(wire_set.clean.mode, "fuzzy");
        assert_eq!(wire_set.clean.exact_check, 55);
        assert!(!wire_set.clean.first_line_with_music_info);
        assert_eq!(wire_set.clean.fuzzy_keywords, vec!["版权所有"]);
        assert_eq!(wire_set.clean.exact_keywords, vec!["版权"]);
        assert_eq!(wire_set.creator.exact_check, 70);
        assert_eq!(wire_set.creator.split, "&");
        assert!(!wire_set.creator.replace);
        assert_eq!(wire_set.creator.en_patterns, vec!["Lyricist"]);
        assert_eq!(wire_set.creator.extra_patterns, vec!["制作人"]);
        assert_eq!(wire_set.text.placeholder_patterns, vec!["^---$"]);
        let compiled = compile_rule_set(&wire_set);
        // 只有 Rust regex 不支持的 (?=…) 前瞻被跳过，其余照常生效
        assert_eq!(compiled.skipped.len(), 1);
        assert!(compiled.skipped[0].pattern.contains("lookahead"));
        assert_eq!(compiled.clean_fuzzy_rules.len(), 2); // 1 模糊关键字 + 1 可用模式
        assert_eq!(compiled.clean_exact_rules.len(), 3); // 模糊 1 + 精确 1 + 模式 1
        assert_eq!(compiled.creator_fuzzy_rules.len(), 2); // fuzzy + extra
        assert_eq!(compiled.creator_exact_rules.len(), 4); // fuzzy + zh + en + extra
        assert_eq!(compiled.creator_exact_check, 70);
        assert_eq!(compiled.creator_split, "&");
        assert!(!compiled.creator_replace);
        assert!(compiled.is_noise_content("这里有自定义噪声"));
        assert!(compiled.is_credit_content("PGM: 某团队"));
        assert!(!compiled.is_credit_content("PGM：某团队")); // 远端前缀只认 ASCII 冒号，默认规则已失效
        assert!(compiled.is_credit_content("自定义制作 某某"));
        assert_eq!(
            compiled.strip_placeholder_lines("[00:01.00]---\n[00:02.00]正文"),
            "[00:01.00]\n[00:02.00]正文"
        );
        assert_eq!(
            compiled.strip_meta_lines("[00:01.00]由 AI 工具生成\n[00:02.00]正文", true),
            "[00:01.00]由 AI 工具生成\n[00:02.00]正文"
        );
    }
}
