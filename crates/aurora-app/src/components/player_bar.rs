//! Apple HIG Player Bar Component for KUNYIN Neo Native Client.
//!
//! Features:
//! - 80px fixed optical height
//! - 44px tactile circular play/pause button (HIG 44pt tap target rule)
//! - Squircle album art with 10px continuous curvature
//! - Precision progress slider with millisecond positioning
//! - Hardware WASAPI audio bit-perfect badge

use serde::{Deserialize, Serialize};
use crate::state::AppState;
use crate::theme::AppleTheme;

pub struct PlayerBarView;

impl PlayerBarView {
    pub fn format_duration(ms: u64) -> String {
        let total_seconds = ms / 1000;
        let minutes = total_seconds / 60;
        let seconds = total_seconds % 60;
        format!("{:02}:{:02}", minutes, seconds)
    }

    pub fn compute_progress_fraction(position_ms: u64, duration_ms: u64) -> f32 {
        if duration_ms == 0 {
            0.0
        } else {
            (position_ms as f32 / duration_ms as f32).clamp(0.0, 1.0)
        }
    }

    pub fn compute_seek_position(
        position_px: i32,
        width_px: i32,
        duration_ms: u64,
    ) -> Option<u64> {
        if width_px <= 0 || duration_ms == 0 {
            return None;
        }
        let position_px = position_px.clamp(0, width_px) as u128;
        Some((u128::from(duration_ms) * position_px / width_px as u128) as u64)
    }

    pub fn play_button_style(theme: &AppleTheme, is_hovered: bool) -> PlayButtonStyle {
        let bg = if is_hovered {
            theme.colors.accent_hover.to_css_rgba()
        } else {
            theme.colors.accent_primary.to_css_rgba()
        };

        PlayButtonStyle {
            background: bg,
            icon_color: "#FFFFFF".to_string(),
            diameter: theme.metrics.play_button_size,
            border_radius: theme.metrics.radius_pill,
            box_shadow: "0 4px 12px rgba(0, 122, 255, 0.35)".to_string(),
        }
    }

    pub fn audio_engine_badge(state: &AppState) -> AudioEngineBadge {
        if state.dsp.exclusive_mode {
            AudioEngineBadge {
                label: "WASAPI 独占直通".to_string(),
                sub_label: "Bit-perfect · 48kHz 24bit".to_string(),
                is_exclusive: true,
            }
        } else {
            AudioEngineBadge {
                label: "WASAPI 共享引擎".to_string(),
                sub_label: "Low-latency · 48kHz PCM".to_string(),
                is_exclusive: false,
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayButtonStyle {
    pub background: String,
    pub icon_color: String,
    pub diameter: f32,
    pub border_radius: f32,
    pub box_shadow: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioEngineBadge {
    pub label: String,
    pub sub_label: String,
    pub is_exclusive: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_duration_and_progress_calculation() {
        assert_eq!(PlayerBarView::format_duration(0), "00:00");
        assert_eq!(PlayerBarView::format_duration(65_000), "01:05");
        assert_eq!(PlayerBarView::format_duration(215_000), "03:35");

        let fraction = PlayerBarView::compute_progress_fraction(30_000, 120_000);
        assert!((fraction - 0.25).abs() < f32::EPSILON);
    }

    #[test]
    fn play_button_size_matches_44pt() {
        let theme = AppleTheme::default();
        let style = PlayerBarView::play_button_style(&theme, false);
        assert_eq!(style.diameter, 44.0);
    }

    #[test]
    fn m93_short_track_timeline_uses_actual_duration() {
        assert_eq!(PlayerBarView::format_duration(90_000), "01:30");
        assert_eq!(PlayerBarView::compute_progress_fraction(45_000, 90_000), 0.5);
        assert_eq!(PlayerBarView::compute_progress_fraction(90_000, 90_000), 1.0);
        assert_eq!(PlayerBarView::compute_seek_position(180, 360, 90_000), Some(45_000));
        assert_eq!(PlayerBarView::compute_seek_position(180, 360, 240_000), Some(120_000));
    }

    #[test]
    fn m93_unknown_duration_has_empty_progress_and_no_seek() {
        assert_eq!(PlayerBarView::format_duration(0), "00:00");
        assert_eq!(PlayerBarView::compute_progress_fraction(45_000, 0), 0.0);
        assert_eq!(PlayerBarView::compute_seek_position(180, 360, 0), None);
    }

    #[test]
    fn m93_timeline_clamps_bounds_without_integer_overflow() {
        assert_eq!(PlayerBarView::compute_progress_fraction(120_000, 90_000), 1.0);
        assert_eq!(PlayerBarView::compute_seek_position(-10, 360, 90_000), Some(0));
        assert_eq!(PlayerBarView::compute_seek_position(400, 360, 90_000), Some(90_000));
        assert_eq!(PlayerBarView::compute_seek_position(0, 0, 90_000), None);
        assert_eq!(PlayerBarView::compute_seek_position(0, -1, 90_000), None);
        assert_eq!(PlayerBarView::compute_seek_position(360, 360, u64::MAX), Some(u64::MAX));
    }
}
