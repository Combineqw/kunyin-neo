//! Reactive Application State & Native Session Orchestration for KUNYIN Neo.
//!
//! Directly unifies:
//! - `aurora-player`: Deterministic state machine timeline
//! - `aurora-library`: SQLite WAL + FTS5 local music storage
//! - `aurora-audio`: WASAPI output capabilities and 10-band DSP controls

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use serde::{Deserialize, Serialize};

use aurora_audio::{NativePlaybackEngine, NativePlaybackSnapshot, NativePlaybackStatus};
use aurora_library::{Library, Playlist, SongRecord};
use aurora_player::{PlaybackSession, PlaybackSnapshot, PlaybackStatus};
use aurora_core::lyrics::{find_active_line, parse_lrc, LyricLine, LyricLineMatch};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum AppRoute {
    #[default]
    Discover,
    Search,
    Library,
    Trial,
    Favorites,
    Playlist(i64),
    Settings,
    Lyrics,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppTrack {
    pub id: i64,
    pub source: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub cover_url: Option<String>,
    pub file_path: Option<String>,
}

impl AppTrack {
    pub fn from_song_record(record: &SongRecord) -> Self {
        let value: serde_json::Value = serde_json::from_str(&record.song_json).unwrap_or_default();
        let title = value.get("title").and_then(|v| v.as_str()).unwrap_or("未知曲目").to_string();
        let artist = value.get("artist").and_then(|v| v.as_str()).unwrap_or("未知歌手").to_string();
        let album = value.get("album").and_then(|v| v.as_str()).unwrap_or("未知专辑").to_string();
        let duration_ms = value.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
        let cover_url = value.get("cover").and_then(|v| v.as_str()).map(str::to_string);
        let file_path = value.get("path").and_then(|v| v.as_str()).map(str::to_string);

        Self {
            id: record.id,
            source: record.source.clone(),
            title,
            artist,
            album,
            duration_ms,
            cover_url,
            file_path,
        }
    }
}

pub trait LocalPlaybackBackend: Send {
    fn play(&mut self) -> Result<(), String>;
    fn pause(&mut self) -> Result<(), String>;
    fn stop(&mut self) -> Result<(), String>;
    fn seek(&mut self, position_ms: u64) -> Result<(), String>;
    fn snapshot(&self) -> NativePlaybackSnapshot;
    fn set_volume(&self, volume: f32, muted: bool);
}

impl LocalPlaybackBackend for NativePlaybackEngine {
    fn play(&mut self) -> Result<(), String> {
        NativePlaybackEngine::play(self).map_err(|error| error.to_string())
    }

    fn pause(&mut self) -> Result<(), String> {
        NativePlaybackEngine::pause(self).map_err(|error| error.to_string())
    }

    fn stop(&mut self) -> Result<(), String> {
        NativePlaybackEngine::stop(self).map_err(|error| error.to_string())
    }

    fn seek(&mut self, position_ms: u64) -> Result<(), String> {
        NativePlaybackEngine::seek(self, position_ms).map_err(|error| error.to_string())
    }

    fn snapshot(&self) -> NativePlaybackSnapshot {
        NativePlaybackEngine::snapshot(self)
    }

    fn set_volume(&self, volume: f32, muted: bool) {
        NativePlaybackEngine::set_volume(self, volume, muted);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DspSettings {
    pub enabled: bool,
    pub bands: [f32; 10], // dB gains from 31Hz to 16kHz
    pub replay_gain_db: f32,
    pub exclusive_mode: bool,
    pub target_device: Option<String>,
}

impl Default for DspSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            bands: [0.0; 10],
            replay_gain_db: 0.0,
            exclusive_mode: false,
            target_device: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum WindowDisplayMode {
    #[default]
    Normal,
    MiniPlayer,
}

pub struct AppState {
    pub current_route: AppRoute,
    pub current_track: Option<AppTrack>,
    pub queue: Vec<AppTrack>,
    pub queue_index: usize,
    pub player_session: PlaybackSession,
    pub local_playback: Option<Box<dyn LocalPlaybackBackend>>,
    pub playback_error: Option<String>,
    pub volume: f32,
    pub muted: bool,
    pub library: Option<Arc<Mutex<Library>>>,
    pub playlists: Vec<Playlist>,
    pub current_tracks: Vec<AppTrack>,
    pub search_query: String,
    pub search_results: Vec<AppTrack>,
    pub dsp: DspSettings,
    pub lyrics_lines: Vec<LyricLine>,
    pub active_lyric: Option<LyricLineMatch>,
    pub desktop_lyric_visible: bool,
    pub desktop_lyric_opacity: f32,
    pub desktop_lyric_locked: bool,
    pub window_mode: WindowDisplayMode,
    pub mini_player: crate::components::MiniPlayerViewModel,
    pub recommend: crate::components::RecommendViewModel,
    pub selected_playlist: Option<crate::components::PlaylistDetailViewModel>,
    pub eq_visualizer: crate::components::EqVisualizerModel,
    pub search_source_tab: crate::components::SearchSourceTab,
    pub library_model: crate::components::LibraryViewModel,
    pub favorites_model: crate::components::FavoritesViewModel,
    pub trial_model: crate::components::TrialQueueViewModel,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        Self {
            current_route: AppRoute::Discover,
            current_track: None,
            queue: Vec::new(),
            queue_index: 0,
            player_session: PlaybackSession::default(),
            local_playback: None,
            playback_error: None,
            volume: 0.85,
            muted: false,
            library: None,
            playlists: Vec::new(),
            current_tracks: Vec::new(),
            search_query: String::new(),
            search_results: Vec::new(),
            dsp: DspSettings::default(),
            lyrics_lines: Vec::new(),
            active_lyric: None,
            desktop_lyric_visible: false,
            desktop_lyric_opacity: 0.72,
            desktop_lyric_locked: false,
            window_mode: WindowDisplayMode::Normal,
            mini_player: crate::components::MiniPlayerViewModel::default(),
            recommend: crate::components::RecommendViewModel::default_curated(),
            selected_playlist: None,
            eq_visualizer: crate::components::EqVisualizerModel::default(),
            search_source_tab: crate::components::SearchSourceTab::All,
            library_model: crate::components::LibraryViewModel::default(),
            favorites_model: crate::components::FavoritesViewModel::default(),
            trial_model: crate::components::TrialQueueViewModel::default(),
        }
    }

    pub fn with_in_memory_library() -> Self {
        let mut state = Self::new();
        if let Ok(lib) = Library::open_in_memory() {
            let playlists = lib.list_playlists().unwrap_or_default();
            state.library = Some(Arc::new(Mutex::new(lib)));
            state.playlists = playlists;
        }
        state
    }

    pub fn with_library_path(path: impl AsRef<Path>) -> Result<Self, String> {
        let path = path.as_ref();
        if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("cannot create library directory: {error}"))?;
        }

        let lib = Library::open(path).map_err(|error| format!("cannot open library: {error}"))?;
        let playlists = lib
            .list_playlists()
            .map_err(|error| format!("cannot load playlists: {error}"))?;
        let mut state = Self::new();
        state.library = Some(Arc::new(Mutex::new(lib)));
        state.playlists = playlists;
        Ok(state)
    }

    pub fn with_persistent_library() -> Result<Self, String> {
        let local_app_data = std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| "LOCALAPPDATA is unavailable".to_string())?;
        Self::with_library_path(local_app_data.join("KunyinNeo").join("library.sqlite3"))
    }

    pub fn open_local_file(&mut self, path: &Path) -> Result<AppTrack, String> {
        let path = path
            .canonicalize()
            .map_err(|error| format!("无法访问音频文件：{error}"))?;
        let engine = NativePlaybackEngine::open(&path)
            .map_err(|error| format!("无法打开音频或默认输出设备：{error}"))?;
        let engine_snapshot = engine.snapshot();
        let metadata = aurora_core::metadata::read_audio_tags(&path)
            .ok()
            .flatten()
            .unwrap_or_default();
        let fallback_title = path
            .file_stem()
            .and_then(|name| name.to_str())
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("未知曲目");
        let track = AppTrack {
            id: stable_local_track_id(&path),
            source: "local".to_string(),
            title: metadata.title.unwrap_or_else(|| fallback_title.to_string()),
            artist: metadata.artist.unwrap_or_else(|| "未知歌手".to_string()),
            album: metadata.album.unwrap_or_else(|| "本地文件".to_string()),
            duration_ms: engine_snapshot
                .duration_ms
                .or(metadata.duration)
                .unwrap_or(0),
            cover_url: None,
            file_path: Some(path.to_string_lossy().into_owned()),
        };

        let song_json = serde_json::json!({
            "id": track.id,
            "type": track.source,
            "title": track.title,
            "artist": track.artist,
            "album": track.album,
            "duration": track.duration_ms,
            "path": track.file_path,
        });
        let song = SongRecord::from_json(song_json.to_string())
            .map_err(|error| format!("无法保存曲库记录：{error}"))?;
        let library = self
            .library
            .as_ref()
            .ok_or_else(|| "本地曲库尚未初始化".to_string())?;
        library
            .lock()
            .map_err(|_| "本地曲库当前不可用".to_string())?
            .upsert_song(&song)
            .map_err(|error| format!("无法保存曲库记录：{error}"))?;

        self.library_model.upsert_track(track.clone());
        if !self
            .current_tracks
            .iter()
            .any(|existing| existing.source == track.source && existing.id == track.id)
        {
            self.current_tracks.push(track.clone());
        }
        self.start_local_playback(track.clone(), Box::new(engine))?;
        Ok(track)
    }

    pub fn start_local_playback(
        &mut self,
        track: AppTrack,
        mut backend: Box<dyn LocalPlaybackBackend>,
    ) -> Result<(), String> {
        drop(self.local_playback.take());
        self.player_session.pause();
        backend.set_volume(self.volume, self.muted);
        if let Err(error) = backend.play() {
            self.playback_error = Some(error.clone());
            return Err(error);
        }

        let duration_ms = backend.snapshot().duration_ms.unwrap_or(track.duration_ms);
        self.current_track = Some(track.clone());
        self.queue = vec![track.clone()];
        self.queue_index = 0;
        self.player_session
            .load(format!("{}:{}", track.source, track.id), duration_ms);
        self.player_session.play();
        self.local_playback = Some(backend);
        self.playback_error = None;
        self.lyrics_lines.clear();
        self.active_lyric = None;
        Ok(())
    }

    pub fn navigate_to(&mut self, route: AppRoute) {
        self.current_route = route;
        self.refresh_route_data();
    }

    pub fn refresh_route_data(&mut self) {
        let Some(lib_arc) = &self.library else { return };
        let Ok(lib) = lib_arc.lock() else { return };

        match self.current_route {
            AppRoute::Library => {
                if let Ok(records) = lib.list_songs(5_000, 0) {
                    self.library_model
                        .replace_tracks(records.iter().map(AppTrack::from_song_record).collect());
                }
            }
            AppRoute::Trial => {
                if let Ok(Some(trial_id)) = lib.system_playlist_id(aurora_library::SYSTEM_KIND_TRIAL) {
                    if let Ok(records) = lib.query_playlist_songs(trial_id) {
                        self.current_tracks = records.iter().map(AppTrack::from_song_record).collect();
                    }
                }
            }
            AppRoute::Favorites => {
                if let Ok(Some(fav_id)) = lib.system_playlist_id(aurora_library::SYSTEM_KIND_FAVORITES) {
                    if let Ok(records) = lib.query_playlist_songs(fav_id) {
                        self.current_tracks = records.iter().map(AppTrack::from_song_record).collect();
                    }
                }
            }
            AppRoute::Playlist(id) => {
                if let Ok(records) = lib.query_playlist_songs(id) {
                    self.current_tracks = records.iter().map(AppTrack::from_song_record).collect();
                }
            }
            _ => {}
        }
        if let Ok(playlists) = lib.list_playlists() {
            self.playlists = playlists;
        }
    }

    pub fn search(&mut self, query: &str) {
        self.search_query = query.to_string();
        if query.trim().is_empty() {
            self.search_results.clear();
            return;
        }
        let Some(lib_arc) = &self.library else { return };
        let Ok(lib) = lib_arc.lock() else { return };
        if let Ok(records) = lib.search_songs(query, 50, 0) {
            self.search_results = records.iter().map(AppTrack::from_song_record).collect();
        }
    }

    pub fn play_track(&mut self, track: AppTrack) {
        if let Some(path) = track.file_path.as_deref() {
            match NativePlaybackEngine::open(path) {
                Ok(engine) => {
                    if let Err(error) = self.start_local_playback(track, Box::new(engine)) {
                        self.playback_error = Some(error);
                    }
                }
                Err(error) => {
                    self.playback_error = Some(format!("无法打开本地音频：{error}"));
                }
            }
            return;
        }

        drop(self.local_playback.take());
        self.playback_error = None;
        let duration = track.duration_ms;
        let track_id = format!("{}:{}", track.source, track.id);
        self.current_track = Some(track);
        self.player_session.load(track_id, duration);
        self.player_session.play();
    }

    pub fn toggle_play_pause(&mut self) -> PlaybackStatus {
        if let Some(backend) = self.local_playback.as_mut() {
            let status = backend.snapshot().status;
            let action = match status {
                NativePlaybackStatus::Playing => backend.pause(),
                NativePlaybackStatus::Ended => backend.stop().and_then(|()| backend.play()),
                NativePlaybackStatus::Paused | NativePlaybackStatus::Idle => backend.play(),
                NativePlaybackStatus::Error => Err(backend
                    .snapshot()
                    .last_error
                    .unwrap_or_else(|| "音频解码发生错误".to_string())),
            };
            if let Err(error) = action {
                self.playback_error = Some(error);
                self.player_session.pause();
                return PlaybackStatus::Paused;
            }
            let snapshot = backend.snapshot();
            self.sync_local_snapshot(snapshot);
            return self.player_session.snapshot().status;
        }

        let status = self.player_session.snapshot().status;
        match status {
            PlaybackStatus::Playing => {
                self.player_session.pause();
                PlaybackStatus::Paused
            }
            PlaybackStatus::Paused | PlaybackStatus::Idle | PlaybackStatus::Ended => {
                if self.current_track.is_some() {
                    self.player_session.play();
                    PlaybackStatus::Playing
                } else {
                    PlaybackStatus::Idle
                }
            }
        }
    }

    pub fn seek_to(&mut self, position_ms: u64) -> PlaybackSnapshot {
        if let Some(backend) = self.local_playback.as_mut() {
            if let Err(error) = backend.seek(position_ms) {
                self.playback_error = Some(error);
            }
            if let Some(snapshot) = self
                .local_playback
                .as_ref()
                .map(|backend| backend.snapshot())
            {
                self.sync_local_snapshot(snapshot);
            }
            return self.player_session.snapshot();
        }

        let snap = self.player_session.seek(position_ms);
        if !self.lyrics_lines.is_empty() {
            self.active_lyric = find_active_line(&self.lyrics_lines, snap.position_ms);
        }
        snap
    }

    pub fn tick(&mut self, elapsed_ms: u64) -> PlaybackSnapshot {
        if let Some(snapshot) = self
            .local_playback
            .as_ref()
            .map(|backend| backend.snapshot())
        {
            self.sync_local_snapshot(snapshot);
            self.mini_player.is_playing =
                self.player_session.snapshot().status == PlaybackStatus::Playing;
            self.mini_player.tick_rotation(elapsed_ms);
            return self.player_session.snapshot();
        }

        let snap = self.player_session.tick(elapsed_ms);
        if !self.lyrics_lines.is_empty() {
            self.active_lyric = find_active_line(&self.lyrics_lines, snap.position_ms);
            if let Some(active) = &self.active_lyric {
                self.mini_player.update_lyrics(
                    &active.text,
                    active.next_text.as_deref().unwrap_or(""),
                );
            }
        }
        self.mini_player.is_playing = snap.status == PlaybackStatus::Playing;
        self.mini_player.tick_rotation(elapsed_ms);
        snap
    }

    pub fn load_lyrics(&mut self, lrc_text: &str) {
        let parsed = parse_lrc(lrc_text);
        self.lyrics_lines = parsed;
        if !self.lyrics_lines.is_empty() {
            let pos_ms = self.player_session.snapshot().position_ms;
            self.active_lyric = find_active_line(&self.lyrics_lines, pos_ms);
        } else {
            self.active_lyric = None;
        }
    }

    pub fn toggle_desktop_lyric(&mut self) -> bool {
        self.desktop_lyric_visible = !self.desktop_lyric_visible;
        self.desktop_lyric_visible
    }

    pub fn set_desktop_lyric_opacity(&mut self, opacity: f32) {
        self.desktop_lyric_opacity = opacity.clamp(0.0, 1.0);
    }

    pub fn set_desktop_lyric_locked(&mut self, locked: bool) {
        self.desktop_lyric_locked = locked;
    }

    pub fn set_volume(&mut self, volume: f32) {
        self.volume = volume.clamp(0.0, 1.0);
        if let Some(backend) = self.local_playback.as_ref() {
            backend.set_volume(self.volume, self.muted);
        }
    }

    pub fn toggle_mute(&mut self) -> bool {
        self.muted = !self.muted;
        if let Some(backend) = self.local_playback.as_ref() {
            backend.set_volume(self.volume, self.muted);
        }
        self.muted
    }

    pub fn stop_playback(&mut self) -> Result<(), String> {
        if let Some(backend) = self.local_playback.as_mut() {
            backend.stop()?;
        }
        self.player_session.stop();
        self.playback_error = None;
        Ok(())
    }

    pub fn shutdown_playback(&mut self) {
        drop(self.local_playback.take());
        self.player_session.pause();
    }

    pub fn toggle_window_mode(&mut self) -> WindowDisplayMode {
        self.window_mode = match self.window_mode {
            WindowDisplayMode::Normal => WindowDisplayMode::MiniPlayer,
            WindowDisplayMode::MiniPlayer => WindowDisplayMode::Normal,
        };
        self.window_mode
    }

    pub fn open_playlist(&mut self, playlist: crate::components::PlaylistDetailViewModel) {
        self.current_route = AppRoute::Playlist(playlist.id);
        self.selected_playlist = Some(playlist);
    }

    pub fn apply_eq_preset(&mut self, preset: crate::components::EqPreset) {
        self.eq_visualizer.apply_preset(preset);
        self.dsp.bands = preset.gains();
    }

    pub fn set_search_tab(&mut self, tab: crate::components::SearchSourceTab) {
        self.search_source_tab = tab;
    }

    pub fn toggle_heartbeat(&mut self) -> bool {
        self.recommend.toggle_heartbeat()
    }

    pub fn switch_library_tab(&mut self, tab: crate::components::LibraryCategoryTab) {
        self.library_model.set_tab(tab);
    }

    pub fn set_library_search(&mut self, query: &str) {
        self.library_model.set_search_query(query);
    }

    pub fn sort_library(&mut self, order: crate::components::LibrarySortOrder) {
        self.library_model.set_sort(order);
    }

    pub fn toggle_track_favorite(&mut self, track: AppTrack) -> bool {
        if self.favorites_model.is_favorite(track.id) {
            self.favorites_model.remove_track(track.id);
            false
        } else {
            self.favorites_model.add_track(track);
            true
        }
    }

    pub fn clear_trial_queue(&mut self) {
        self.trial_model.clear();
    }

    pub fn snapshot(&self) -> PlaybackSnapshot {
        self.player_session.snapshot()
    }

    fn sync_local_snapshot(&mut self, snapshot: NativePlaybackSnapshot) {
        let duration = self.player_session.snapshot().duration_ms;
        match snapshot.status {
            NativePlaybackStatus::Playing => {
                self.player_session.seek(snapshot.position_ms.min(duration));
                self.player_session.play();
                self.playback_error = None;
            }
            NativePlaybackStatus::Paused | NativePlaybackStatus::Idle => {
                self.player_session.seek(snapshot.position_ms.min(duration));
                self.player_session.pause();
            }
            NativePlaybackStatus::Ended => {
                self.player_session.seek(duration);
            }
            NativePlaybackStatus::Error => {
                self.player_session.seek(snapshot.position_ms.min(duration));
                self.player_session.pause();
                self.playback_error = snapshot.last_error;
            }
        }
        if !self.lyrics_lines.is_empty() {
            self.active_lyric = find_active_line(
                &self.lyrics_lines,
                self.player_session.snapshot().position_ms,
            );
        }
    }
}

fn stable_local_track_id(path: &Path) -> i64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in path.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    (hash & i64::MAX as u64).max(1) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_state_lyrics_and_desktop_lyric_toggling() {
        let mut state = AppState::new();
        assert!(!state.desktop_lyric_visible);

        state.toggle_desktop_lyric();
        assert!(state.desktop_lyric_visible);

        state.set_desktop_lyric_opacity(0.85);
        assert_eq!(state.desktop_lyric_opacity, 0.85);

        let sample_lrc = "[00:00.00]前奏\n[00:05.00]第一句主歌\n[00:10.00]第二句副歌";
        state.load_lyrics(sample_lrc);
        assert_eq!(state.lyrics_lines.len(), 3);

        // Advance playback
        state.player_session.load("test:1".to_string(), 30000);
        state.player_session.play();
        state.tick(6000); // at 6s

        let active = state.active_lyric.as_ref().expect("active lyric must exist at 6s");
        assert_eq!(active.text, "第一句主歌");
        assert_eq!(active.index, 1);
        assert_eq!(state.mini_player.current_lyric, "第一句主歌");
    }

    #[test]
    fn app_state_navigation_and_playback_session() {
        let mut state = AppState::with_in_memory_library();
        assert_eq!(state.current_route, AppRoute::Discover);

        state.navigate_to(AppRoute::Favorites);
        assert_eq!(state.current_route, AppRoute::Favorites);

        let test_track = AppTrack {
            id: 1001,
            source: "local".to_string(),
            title: "Apple HIG Melody".to_string(),
            artist: "Aurora Sound".to_string(),
            album: "Native Soundscapes".to_string(),
            duration_ms: 180_000,
            cover_url: None,
            file_path: None,
        };

        state.play_track(test_track.clone());
        assert_eq!(state.snapshot().status, PlaybackStatus::Playing);
        assert_eq!(state.snapshot().duration_ms, 180_000);

        state.tick(10_000);
        assert_eq!(state.snapshot().position_ms, 10_000);

        let status = state.toggle_play_pause();
        assert_eq!(status, PlaybackStatus::Paused);
    }

    #[test]
    fn app_state_feature_parity_methods() {
        let mut state = AppState::new();

        // Window mode toggle
        assert_eq!(state.window_mode, WindowDisplayMode::Normal);
        assert_eq!(state.toggle_window_mode(), WindowDisplayMode::MiniPlayer);
        assert_eq!(state.toggle_window_mode(), WindowDisplayMode::Normal);

        // Heartbeat mode
        assert!(!state.recommend.is_heartbeat_active);
        assert!(state.toggle_heartbeat());
        assert!(state.recommend.is_heartbeat_active);

        // EQ preset application
        state.apply_eq_preset(crate::components::EqPreset::BassBoost);
        assert!(state.dsp.bands[0] > 0.0);
        assert_eq!(state.eq_visualizer.bands[0], state.dsp.bands[0]);

        // Search tab
        assert_eq!(state.search_source_tab, crate::components::SearchSourceTab::All);
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        assert_eq!(state.search_source_tab, crate::components::SearchSourceTab::Qq);

        // Playlist detail opening
        let pl_vm = crate::components::PlaylistDetailViewModel::new(
            99,
            "我的私享歌单",
            "测试用户",
            "描述",
            vec!["精选".to_string()],
            vec![],
        );
        state.open_playlist(pl_vm);
        assert_eq!(state.current_route, AppRoute::Playlist(99));
        assert!(state.selected_playlist.is_some());

        // Library tab and search
        assert_eq!(state.library_model.current_tab, crate::components::LibraryCategoryTab::Tracks);
        state.switch_library_tab(crate::components::LibraryCategoryTab::Albums);
        assert_eq!(state.library_model.current_tab, crate::components::LibraryCategoryTab::Albums);
        state.set_library_search("七里香");
        assert_eq!(state.library_model.search_query, "七里香");

        // Favorites toggle
        let fav_track = AppTrack {
            id: 888,
            source: "local".to_string(),
            title: "星晴".to_string(),
            artist: "周杰伦".to_string(),
            album: "Jay".to_string(),
            duration_ms: 250_000,
            cover_url: None,
            file_path: None,
        };
        assert!(state.toggle_track_favorite(fav_track.clone()));
        assert!(state.favorites_model.is_favorite(888));
        assert!(!state.toggle_track_favorite(fav_track));
        assert!(!state.favorites_model.is_favorite(888));

        // Trial queue clear
        state.trial_model.push_track(AppTrack {
            id: 999,
            source: "local".to_string(),
            title: "龙卷风".to_string(),
            artist: "周杰伦".to_string(),
            album: "Jay".to_string(),
            duration_ms: 245_000,
            cover_url: None,
            file_path: None,
        });
        assert!(state.trial_model.count() > 0);
        state.clear_trial_queue();
        assert_eq!(state.trial_model.count(), 0);
    }
}
