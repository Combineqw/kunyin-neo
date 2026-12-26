//! Miuix-style design tokens, component metrics and motion profiles owned by Rust.
//!
//! The renderer only projects these values into `--mx-*` CSS variables; Vue components
//! never hard-code palette, radius, spacing or spring numbers. A TypeScript fallback in
//! `src/renderer/src/theme/miuix.ts` mirrors these formulas and is checked field-by-field
//! against the real native module by `scripts/miuix-design-tests.mjs`.

use serde::{Deserialize, Serialize};

const DEFAULT_SEED: &str = "#00b8a9";
const SURFACE_LIGHT: &str = "#f7f8fa";
const SURFACE_DARK: &str = "#101214";
const ON_SURFACE_LIGHT: &str = "#1a1c1f";
const ON_SURFACE_DARK: &str = "#e6e8eb";
const ON_SURFACE_VARIANT_LIGHT: &str = "#45484f";
const ON_SURFACE_VARIANT_DARK: &str = "#b4b8c0";
const ON_PRIMARY_DARK: &str = "#0e1416";

/// Spring parameters for the Miuix "jelly" feedback (underdamped, mass = 1).
const SPRING_STIFFNESS: f64 = 520.0;
const SPRING_DAMPING: f64 = 18.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MiuixRequest {
    pub theme_id: String,
    /// `None` derives from `theme_id` (night/dark/black/polar names count as dark).
    pub dark: Option<bool>,
    /// `"comfortable"` (default) or `"compact"`.
    pub density: String,
    pub reduced_motion: bool,
    /// Hex color (e.g. `"#00b8a9"`); invalid values fall back to the built-in seed.
    pub primary_seed: String,
}

impl Default for MiuixRequest {
    fn default() -> Self {
        Self {
            theme_id: String::new(),
            dark: None,
            density: "comfortable".to_string(),
            reduced_motion: false,
            primary_seed: DEFAULT_SEED.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiuixColors {
    pub primary: String,
    pub on_primary: String,
    pub primary_container: String,
    pub on_primary_container: String,
    pub surface: String,
    pub surface_container: String,
    pub surface_container_high: String,
    pub on_surface: String,
    pub on_surface_variant: String,
    pub outline: String,
    pub outline_variant: String,
    pub danger: String,
    pub on_danger: String,
    pub scrim: String,
    pub switch_track_on: String,
    pub switch_track_off: String,
    pub switch_thumb: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiuixMetrics {
    pub space_xs: u16,
    pub space_sm: u16,
    pub space_md: u16,
    pub space_lg: u16,
    pub space_xl: u16,
    pub radius_small: u16,
    pub radius_card: u16,
    pub radius_dialog: u16,
    pub radius_pill: u16,
    pub font_title: u16,
    pub font_body: u16,
    pub font_label: u16,
    pub control_height: u16,
    pub switch_width: u16,
    pub switch_height: u16,
    pub switch_thumb: u16,
    pub switch_travel: u16,
    pub slider_track: u16,
    pub slider_thumb: u16,
    pub slider_thumb_active: u16,
    pub card_padding: u16,
    pub card_gap: u16,
    pub dialog_width: u16,
    pub dialog_padding: u16,
    pub dialog_button_height: u16,
    pub list_item_height: u16,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiuixMotion {
    pub duration_fast_ms: u16,
    pub duration_base_ms: u16,
    pub duration_slow_ms: u16,
    pub ease_standard: String,
    pub ease_spring: String,
    pub ease_exit: String,
    pub switch_overshoot: f64,
    pub press_scale: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiuixTokens {
    pub style: String,
    pub theme_id: String,
    pub dark: bool,
    pub density: String,
    pub colors: MiuixColors,
    pub metrics: MiuixMetrics,
    pub motion: MiuixMotion,
}

fn parse_hex(hex: &str) -> Option<[u8; 3]> {
    let trimmed = hex.trim();
    let body = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !body.is_ascii() {
        return None;
    }
    let expanded: Vec<u8> = match body.len() {
        3 => body.bytes().flat_map(|b| [b, b]).collect(),
        6 => body.bytes().collect(),
        _ => return None,
    };
    if !expanded.iter().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let channel = |pair: &[u8]| -> Option<u8> {
        let text = std::str::from_utf8(pair).ok()?;
        u8::from_str_radix(text, 16).ok()
    };
    Some([
        channel(expanded.get(0..2)?)?,
        channel(expanded.get(2..4)?)?,
        channel(expanded.get(4..6)?)?,
    ])
}

/// Linear blend `a → b` by `t` (0..=1) with half-away-from-zero rounding per channel.
pub fn mix_hex(a: &str, b: &str, t: f64) -> String {
    let left = parse_hex(a).unwrap_or([0, 0, 0]);
    let right = parse_hex(b).unwrap_or([0, 0, 0]);
    let clamped = if t.is_nan() { 0.0 } else { t.clamp(0.0, 1.0) };
    let channel = |x: u8, y: u8| -> u8 {
        (f64::from(x) * (1.0 - clamped) + f64::from(y) * clamped).round() as u8
    };
    format!(
        "#{:02x}{:02x}{:02x}",
        channel(left[0], right[0]),
        channel(left[1], right[1]),
        channel(left[2], right[2])
    )
}

fn linear_channel(value: u8) -> f64 {
    let c = f64::from(value) / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// WCAG 2.x relative luminance of a hex colour (invalid input → black).
pub fn relative_luminance(hex: &str) -> f64 {
    let [r, g, b] = parse_hex(hex).unwrap_or([0, 0, 0]);
    0.2126 * linear_channel(r) + 0.7152 * linear_channel(g) + 0.0722 * linear_channel(b)
}

/// WCAG contrast ratio between two hex colours (1.0..=21.0).
pub fn contrast_ratio(a: &str, b: &str) -> f64 {
    let la = relative_luminance(a);
    let lb = relative_luminance(b);
    let (light, dark) = if la >= lb { (la, lb) } else { (lb, la) };
    (light + 0.05) / (dark + 0.05)
}

/// Shift `fg` toward black (`toward_black`) or white in 5% steps until `target` contrast is met.
fn ensure_contrast(fg: &str, against: &str, target: f64, toward_black: bool) -> String {
    let anchor = if toward_black { "#000000" } else { "#ffffff" };
    let mut candidate = fg.to_string();
    for step in 0..=20 {
        candidate = mix_hex(fg, anchor, f64::from(step) * 5.0 / 100.0);
        if contrast_ratio(&candidate, against) >= target {
            return candidate;
        }
    }
    candidate
}

fn derive_dark(theme_id: &str) -> bool {
    let lower = theme_id.to_ascii_lowercase();
    lower.contains("night")
        || lower.contains("dark")
        || lower.contains("black")
        || lower.contains("polar")
}

pub fn colors(primary_seed: &str, dark: bool) -> MiuixColors {
    let seed = match parse_hex(primary_seed) {
        Some(rgb) => format!("#{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2]),
        None => DEFAULT_SEED.to_string(),
    };
    if dark {
        let surface = SURFACE_DARK;
        let primary = ensure_contrast(&seed, surface, 4.5, false);
        let on_primary = if contrast_ratio(&primary, ON_PRIMARY_DARK) >= 4.5 {
            ON_PRIMARY_DARK.to_string()
        } else {
            ensure_contrast("#000000", &primary, 4.5, true)
        };
        let primary_container = mix_hex(surface, &seed, 0.32);
        let on_primary_container = ensure_contrast(
            &mix_hex("#ffffff", &seed, 0.15),
            &primary_container,
            4.5,
            false,
        );
        let on_surface = ON_SURFACE_DARK;
        let on_surface_variant = ON_SURFACE_VARIANT_DARK;
        MiuixColors {
            switch_track_on: ensure_contrast(&seed, "#ffffff", 2.2, true),
            switch_thumb: "#ffffff".to_string(),
            switch_track_off: "#434852".to_string(),
            primary,
            on_primary,
            primary_container,
            on_primary_container,
            surface: surface.to_string(),
            surface_container: mix_hex(surface, &seed, 0.09),
            surface_container_high: mix_hex(surface, &seed, 0.15),
            on_surface: on_surface.to_string(),
            on_surface_variant: on_surface_variant.to_string(),
            outline: mix_hex(on_surface, surface, 0.55),
            outline_variant: mix_hex(on_surface, surface, 0.82),
            danger: "#ffb4ab".to_string(),
            on_danger: "#690005".to_string(),
            scrim: "#000000".to_string(),
        }
    } else {
        let surface = SURFACE_LIGHT;
        let primary = ensure_contrast(&seed, "#ffffff", 4.5, true);
        let on_primary = "#ffffff".to_string();
        let primary_container = mix_hex("#ffffff", &seed, 0.24);
        let on_primary_container = ensure_contrast(&primary, &primary_container, 4.5, true);
        let on_surface = ON_SURFACE_LIGHT;
        let on_surface_variant = ON_SURFACE_VARIANT_LIGHT;
        MiuixColors {
            switch_track_on: ensure_contrast(&seed, "#ffffff", 2.2, true),
            switch_thumb: "#ffffff".to_string(),
            switch_track_off: "#dfe3e8".to_string(),
            primary,
            on_primary,
            primary_container,
            on_primary_container,
            surface: surface.to_string(),
            surface_container: mix_hex(surface, &seed, 0.06),
            surface_container_high: mix_hex(surface, &seed, 0.11),
            on_surface: on_surface.to_string(),
            on_surface_variant: on_surface_variant.to_string(),
            outline: mix_hex(on_surface, surface, 0.55),
            outline_variant: mix_hex(on_surface, surface, 0.82),
            danger: "#ba1a1a".to_string(),
            on_danger: "#ffffff".to_string(),
            scrim: "#000000".to_string(),
        }
    }
}

pub fn metrics(density: &str) -> MiuixMetrics {
    let compact = density.eq_ignore_ascii_case("compact");
    let (space_xs, space_sm, space_md, space_lg, space_xl) = if compact {
        (3, 6, 9, 12, 16)
    } else {
        (4, 8, 12, 16, 20)
    };
    MiuixMetrics {
        space_xs,
        space_sm,
        space_md,
        space_lg,
        space_xl,
        radius_small: 12,
        radius_card: 20,
        radius_dialog: 28,
        radius_pill: 999,
        font_title: 15,
        font_body: 13,
        font_label: 12,
        control_height: if compact { 40 } else { 48 },
        switch_width: 46,
        switch_height: 26,
        switch_thumb: 22,
        switch_travel: 20,
        slider_track: 4,
        slider_thumb: 20,
        slider_thumb_active: 24,
        card_padding: if compact { 14 } else { 16 },
        card_gap: if compact { 10 } else { 12 },
        dialog_width: 420,
        dialog_padding: if compact { 18 } else { 20 },
        dialog_button_height: if compact { 40 } else { 44 },
        list_item_height: if compact { 40 } else { 48 },
    }
}

/// Underdamped spring overshoot for the given damping ratio (0 when critically damped).
pub fn spring_overshoot(stiffness: f64, damping: f64, mass: f64) -> f64 {
    if stiffness <= 0.0 || mass <= 0.0 || damping <= 0.0 {
        return 0.0;
    }
    let zeta = damping / (2.0 * (stiffness * mass).sqrt());
    if zeta >= 1.0 {
        return 0.0;
    }
    (-std::f64::consts::PI * zeta / (1.0 - zeta * zeta).sqrt()).exp()
}

pub fn motion(reduced_motion: bool) -> MiuixMotion {
    if reduced_motion {
        return MiuixMotion {
            duration_fast_ms: 1,
            duration_base_ms: 1,
            duration_slow_ms: 1,
            ease_standard: "cubic-bezier(0.2, 0, 0, 1)".to_string(),
            ease_spring: "cubic-bezier(0.2, 0, 0, 1)".to_string(),
            ease_exit: "cubic-bezier(0.4, 0, 1, 1)".to_string(),
            switch_overshoot: 0.0,
            press_scale: 1.0,
        };
    }
    let overshoot =
        (spring_overshoot(SPRING_STIFFNESS, SPRING_DAMPING, 1.0) * 1000.0).round() / 1000.0;
    let y2 = 1.0 + overshoot;
    MiuixMotion {
        duration_fast_ms: 150,
        duration_base_ms: 260,
        duration_slow_ms: 420,
        ease_standard: "cubic-bezier(0.2, 0, 0, 1)".to_string(),
        ease_spring: format!("cubic-bezier(0.34, {y2:.3}, 0.64, 1)"),
        ease_exit: "cubic-bezier(0.4, 0, 1, 1)".to_string(),
        switch_overshoot: overshoot,
        press_scale: 1.0,
    }
}

pub fn tokens(
    theme_id: &str,
    dark: bool,
    density: &str,
    reduced_motion: bool,
    primary_seed: &str,
) -> MiuixTokens {
    MiuixTokens {
        style: "miuix".to_string(),
        theme_id: theme_id.to_string(),
        dark,
        density: if density.eq_ignore_ascii_case("compact") {
            "compact".to_string()
        } else {
            "comfortable".to_string()
        },
        colors: colors(primary_seed, dark),
        metrics: metrics(density),
        motion: motion(reduced_motion),
    }
}

/// Entry point for N-API: parse a JSON request (all fields optional) and return token JSON.
pub fn tokens_json(input_json: &str) -> Result<String, String> {
    let request: MiuixRequest = if input_json.trim().is_empty() {
        MiuixRequest::default()
    } else {
        serde_json::from_str(input_json)
            .map_err(|error| format!("Miuix 参数不是有效 JSON: {error}"))?
    };
    let dark = request
        .dark
        .unwrap_or_else(|| derive_dark(&request.theme_id));
    let tokens = tokens(
        &request.theme_id,
        dark,
        &request.density,
        request.reduced_motion,
        &request.primary_seed,
    );
    serde_json::to_string(&tokens).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mix_and_hex_parsing_are_deterministic() {
        assert_eq!(mix_hex("#000000", "#ffffff", 0.5), "#808080");
        assert_eq!(mix_hex("#000000", "#ffffff", 0.0), "#000000");
        assert_eq!(mix_hex("#000000", "#ffffff", 1.0), "#ffffff");
        assert_eq!(mix_hex("#abc", "#000000", 0.0), "#aabbcc");
        // invalid seed falls back to built-in default without panicking
        assert_eq!(colors("not-a-color", false), colors(DEFAULT_SEED, false));
    }

    #[test]
    fn light_and_dark_palettes_meet_contrast_contract() {
        for seed in ["#00b8a9", "#3b82f6", "#f43f5e", "#eab308", "#8b5cf6"] {
            for dark in [false, true] {
                let c = colors(seed, dark);
                assert!(
                    contrast_ratio(&c.on_surface, &c.surface) >= 7.0,
                    "onSurface/surface {seed} dark={dark}: {}",
                    contrast_ratio(&c.on_surface, &c.surface)
                );
                assert!(
                    contrast_ratio(&c.on_primary, &c.primary) >= 4.5,
                    "onPrimary/primary {seed} dark={dark}: {}",
                    contrast_ratio(&c.on_primary, &c.primary)
                );
                assert!(
                    contrast_ratio(&c.on_primary_container, &c.primary_container) >= 4.5,
                    "onPrimaryContainer/primaryContainer {seed} dark={dark}: {}",
                    contrast_ratio(&c.on_primary_container, &c.primary_container)
                );
                assert!(
                    contrast_ratio(&c.on_surface_variant, &c.surface) >= 4.5,
                    "onSurfaceVariant/surface {seed} dark={dark}"
                );
                assert!(contrast_ratio(&c.on_danger, &c.danger) >= 4.5);
                // surface tints stay visibly close to the neutral base but distinct
                assert_ne!(c.surface_container, c.surface);
                assert_ne!(c.surface_container_high, c.surface_container);
            }
        }
    }

    #[test]
    fn density_and_motion_profiles_are_stable() {
        let comfortable = metrics("comfortable");
        let compact = metrics("compact");
        assert!(compact.space_md < comfortable.space_md);
        assert!(compact.control_height < comfortable.control_height);
        assert!(compact.list_item_height < comfortable.list_item_height);
        assert_eq!(compact.radius_card, comfortable.radius_card);
        assert_eq!(metrics("unknown"), comfortable);

        let normal = motion(false);
        assert_eq!(normal.duration_base_ms, 260);
        assert!(normal.switch_overshoot > 0.1 && normal.switch_overshoot < 0.4);
        assert!(normal.ease_spring.starts_with("cubic-bezier(0.34, 1."));
        assert!((normal.press_scale - 1.0).abs() < f64::EPSILON);
        let reduced = motion(true);
        assert_eq!(reduced.switch_overshoot, 0.0);
        assert_eq!(reduced.press_scale, 1.0);
        assert!(reduced.duration_fast_ms <= 1);
        assert_eq!(reduced.ease_spring, reduced.ease_standard);
    }

    #[test]
    fn request_json_defaults_and_dark_theme_detection() {
        let parsed: serde_json::Value =
            serde_json::from_str(&tokens_json("").expect("empty")).expect("json");
        assert_eq!(parsed["style"], "miuix");
        assert_eq!(parsed["density"], "comfortable");
        assert_eq!(parsed["dark"], false);
        let dark: serde_json::Value = serde_json::from_str(
            &tokens_json(r##"{"themeId":"aurora_polar_night","reducedMotion":true,"density":"compact","primarySeed":"#8b5cf6"}"##)
                .expect("dark"),
        )
        .expect("json");
        assert_eq!(dark["dark"], true);
        assert_eq!(dark["density"], "compact");
        assert_eq!(dark["motion"]["switchOvershoot"], 0.0);
        assert_eq!(dark["metrics"]["controlHeight"], 40);
        assert!(tokens_json("not json").is_err());
    }
}
