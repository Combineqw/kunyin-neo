//! KUNYIN Neo Pure Rust Native Desktop Application Core.
//!
//! 100% Pure Rust Architecture:
//! - Zero WebView, Zero Electron, Zero Node.js
//! - Direct binding to `aurora-audio` (Symphonia, WASAPI, DSP)
//! - Direct binding to `aurora-player` (State machine)
//! - Direct binding to `aurora-library` (SQLite WAL + FTS5)
//! - Apple Human Interface Guidelines (HIG) visual system

pub mod theme;
pub mod state;
pub mod components;
pub mod window;
pub mod desktop_lyric_window;
pub mod provider_search;
pub mod provider_qq;
pub mod provider_wy;
pub mod remote_audio;
pub mod credential_store;
pub mod lx_source;
pub mod custom_sources;
pub mod source_window;

pub use theme::{AppleTheme, ThemeMode, AppleColors, AppleMetrics};
pub use state::{AppState, AppRoute, AppTrack, DspSettings};
pub use components::*;
pub use desktop_lyric_window::{DesktopLyricWindowConfig, DesktopLyricWindowState};

use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutFrame {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopWindowLayout {
    pub window_width: f32,
    pub window_height: f32,
    pub sidebar_frame: LayoutFrame,
    pub toolbar_frame: LayoutFrame,
    pub main_view_frame: LayoutFrame,
    pub player_bar_frame: LayoutFrame,
}

pub struct KunyinApp {
    pub state: AppState,
    pub theme: AppleTheme,
    pub sidebar: SidebarView,
    pub toolbar: ToolbarView,
    pub song_table: SongTableView,
}

impl Default for KunyinApp {
    fn default() -> Self {
        Self::new()
    }
}

impl KunyinApp {
    /// Build an isolated app instance backed by an in-memory library.
    pub fn new() -> Self {
        Self {
            state: AppState::with_in_memory_library(),
            theme: AppleTheme::default(),
            sidebar: SidebarView::new(),
            toolbar: ToolbarView::default(),
            song_table: SongTableView::default(),
        }
    }

    pub fn try_new() -> Result<Self, String> {
        let mut app = Self::new();
        app.state = AppState::with_persistent_library()?;
        app.state.authst_configured = matches!(
            credential_store::load_authst(),
            Ok(Some(_))
        );
        Ok(app)
    }

    pub fn with_library_path(path: impl AsRef<Path>) -> Result<Self, String> {
        let mut app = Self::new();
        app.state = AppState::with_library_path(path)?;
        Ok(app)
    }

    pub fn open_audio_file(&mut self, path: &Path) -> Result<(), String> {
        match self.state.open_local_file(path) {
            Ok(_) => Ok(()),
            Err(error) => {
                self.state.playback_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn compute_layout(&self, window_width: f32, window_height: f32) -> DesktopWindowLayout {
        let sidebar_width = self.theme.metrics.sidebar_width;
        let toolbar_height = self.theme.metrics.toolbar_height;
        let player_bar_height = self.theme.metrics.player_bar_height;

        let content_width = (window_width - sidebar_width).max(0.0);
        let content_height = (window_height - toolbar_height - player_bar_height).max(0.0);

        DesktopWindowLayout {
            window_width,
            window_height,
            sidebar_frame: LayoutFrame {
                x: 0.0,
                y: 0.0,
                width: sidebar_width,
                height: (window_height - player_bar_height).max(0.0),
            },
            toolbar_frame: LayoutFrame {
                x: sidebar_width,
                y: 0.0,
                width: content_width,
                height: toolbar_height,
            },
            main_view_frame: LayoutFrame {
                x: sidebar_width,
                y: toolbar_height,
                width: content_width,
                height: content_height,
            },
            player_bar_frame: LayoutFrame {
                x: 0.0,
                y: window_height - player_bar_height,
                width: window_width,
                height: player_bar_height,
            },
        }
    }

    pub fn run_self_check(&mut self) -> Result<AppDiagnostics, String> {
        let layout = self.compute_layout(1080.0, 720.0);
        if layout.sidebar_frame.width != self.theme.metrics.sidebar_width {
            return Err("Sidebar width does not match metrics".to_string());
        }

        // Test navigation
        self.state.navigate_to(AppRoute::Favorites);
        if self.state.current_route != AppRoute::Favorites {
            return Err("Navigation failed".to_string());
        }

        // Test track load & playback session
        let test_song = AppTrack {
            id: 1,
            source: "local".to_string(),
            title: "Aurora Native Symphony".to_string(),
            artist: "Rust Audio Ensemble".to_string(),
            album: "Pure Native Hi-Res".to_string(),
            duration_ms: 240_000,
            cover_url: None,
            file_path: None,
        };
        self.state.play_track(test_song);
        let snapshot = self.state.snapshot();
        if snapshot.status != aurora_player::PlaybackStatus::Playing {
            return Err("Playback engine failed to start".to_string());
        }

        // Test timeline advancement
        self.state.tick(5_000);
        if self.state.snapshot().position_ms != 5_000 {
            return Err("Playback timeline failed to advance".to_string());
        }

        // Test theme toggle
        let initial_mode = self.theme.mode;
        self.theme.toggle_mode();
        if self.theme.mode == initial_mode {
            return Err("Theme toggle failed".to_string());
        }

        Ok(AppDiagnostics {
            app_name: "KUNYIN Neo (Pure Rust)".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            audio_backend: "Symphonia + WASAPI Exclusive / Shared".to_string(),
            database_engine: "SQLite WAL + FTS5 (aurora-library)".to_string(),
            gui_architecture: "100% Pure Rust Native (Zero WebView)".to_string(),
            design_system: "Apple Human Interface Guidelines (SF Pro / 4pt Grid / Squircles)".to_string(),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppDiagnostics {
    pub app_name: String,
    pub version: String,
    pub audio_backend: String,
    pub database_engine: String,
    pub gui_architecture: String,
    pub design_system: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_library::{PlaylistOptions, SongRecord};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temporary_library_path() -> std::path::PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after Unix epoch")
            .as_nanos();
        std::env::temp_dir()
            .join(format!("kunyin-app-test-{}-{unique}", std::process::id()))
            .join("library.sqlite3")
    }

    #[test]
    fn kunyin_app_self_check_succeeds() {
        let mut app = KunyinApp::new();
        let diag = app.run_self_check().expect("self check should pass");
        assert_eq!(diag.app_name, "KUNYIN Neo (Pure Rust)");
        assert_eq!(diag.version, "1.1.0");
        assert!(diag.audio_backend.contains("WASAPI"));
    }

    #[test]
    fn missing_startup_audio_path_is_reported_without_audio_device() {
        let path = temporary_library_path()
            .parent()
            .expect("temporary path should have a parent")
            .join("missing-startup-audio.flac");
        let mut app = KunyinApp::new();

        let error = app
            .open_audio_file(&path)
            .expect_err("a missing file should be rejected");

        assert!(error.contains("无法访问音频文件"));
        assert_eq!(app.state.playback_error.as_deref(), Some(error.as_str()));
        assert!(app.state.current_track.is_none());
        assert_eq!(
            app.state.snapshot().status,
            aurora_player::PlaybackStatus::Idle
        );
    }

    #[test]
    fn layout_partitions_four_zones_accurately() {
        let app = KunyinApp::new();
        let layout = app.compute_layout(1200.0, 800.0);
        assert_eq!(layout.sidebar_frame.width, 220.0);
        assert_eq!(layout.toolbar_frame.height, 52.0);
        assert_eq!(layout.player_bar_frame.height, 80.0);
        assert_eq!(layout.main_view_frame.width, 1200.0 - 220.0);
        assert_eq!(layout.main_view_frame.height, 800.0 - 52.0 - 80.0);
        assert_eq!(layout.player_bar_frame.y, 800.0 - 80.0);
    }

    #[test]
    fn app_library_persists_across_reopen() {
        let path = temporary_library_path();
        let app = KunyinApp::with_library_path(&path).expect("library should open");
        let library = app
            .state
            .library
            .as_ref()
            .expect("library should be initialized")
            .lock()
            .expect("library lock should be available");
        let playlist_id = library
            .create_playlist("重启后仍存在", 1, &PlaylistOptions::default())
            .expect("playlist should be saved");
        assert!(playlist_id > 0);
        let song = SongRecord::from_json(
            r#"{"id":777,"type":"local","title":"本地测试曲目","artist":"测试歌手","album":"测试专辑","duration":120000,"path":"C:/music/test.wav"}"#,
        )
        .expect("song record should be valid");
        library.upsert_song(&song).expect("song should be saved");
        drop(library);
        drop(app);

        let mut reopened = KunyinApp::with_library_path(&path).expect("library should reopen");
        assert!(reopened
            .state
            .playlists
            .iter()
            .any(|playlist| playlist.name == "重启后仍存在"));
        reopened.state.navigate_to(AppRoute::Library);
        assert!(reopened
            .state
            .library_model
            .tracks
            .iter()
            .any(|track| track.id == 777 && track.title == "本地测试曲目"));
        drop(reopened);

        std::fs::remove_dir_all(path.parent().expect("database should have a parent"))
            .expect("temporary database should be removed");
    }
}
