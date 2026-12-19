//! Reactive Application State & Native Session Orchestration for KUNYIN Neo.
//!
//! Directly unifies:
//! - `aurora-player`: Deterministic state machine timeline
//! - `aurora-library`: SQLite WAL + FTS5 local music storage
//! - `aurora-audio`: WASAPI output capabilities and 10-band DSP controls

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::provider_qq::{QqSearchResponse, QqSearchResult};
use crate::provider_search::{KgSearchResponse, KgSearchResult, KwSearchResponse, KwSearchResult};
use crate::provider_wy::{WySearchResponse, WySearchResult};
use aurora_audio::{
    DspPipelineConfig, NativeAudioSink, NativePlaybackEngine, NativePlaybackSnapshot,
    NativePlaybackStatus, NativeSinkStatus,
};
use aurora_core::lyrics::{find_active_line, parse_lrc, LyricLine, LyricLineMatch};
use aurora_library::{Library, Playlist, SongRecord};
use aurora_player::{PlaybackSession, PlaybackSnapshot, PlaybackStatus};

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalDirectoryImportSummary {
    pub tracks: usize,
    pub skipped_non_audio: u32,
    pub parse_failed: u32,
    pub walk_errors: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KgSearchStatus {
    #[default]
    Idle,
    Loading,
    Ready,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KwSearchStatus {
    #[default]
    Idle,
    Loading,
    Ready,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum QqSearchStatus {
    #[default]
    Idle,
    Loading,
    Ready,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WySearchStatus {
    #[default]
    Idle,
    Loading,
    Ready,
    Error,
}

impl AppTrack {
    pub fn from_song_record(record: &SongRecord) -> Self {
        let value: serde_json::Value = serde_json::from_str(&record.song_json).unwrap_or_default();
        let title = value
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("未知曲目")
            .to_string();
        let artist = value
            .get("artist")
            .and_then(|v| v.as_str())
            .unwrap_or("未知歌手")
            .to_string();
        let album = value
            .get("album")
            .and_then(|v| v.as_str())
            .unwrap_or("未知专辑")
            .to_string();
        let duration_ms = value.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
        let cover_url = value
            .get("cover")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let file_path = value
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::to_string);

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
    fn snapshot_with_track_id(&self) -> (NativePlaybackSnapshot, Option<usize>) {
        (self.snapshot(), None)
    }
    fn supports_gapless_queue(&self) -> bool {
        false
    }
    fn queue_next(&mut self, _path: &Path, _track_index: usize) {}
    fn set_volume(&self, volume: f32, muted: bool);
    fn set_equalizer(&self, _enabled: bool, _bands: [f32; 10]) {}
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

    fn snapshot_with_track_id(&self) -> (NativePlaybackSnapshot, Option<usize>) {
        NativePlaybackEngine::snapshot_with_track_id(self)
    }

    fn queue_next(&mut self, path: &Path, track_index: usize) {
        NativePlaybackEngine::queue_next(self, path, track_index);
    }

    fn supports_gapless_queue(&self) -> bool {
        true
    }

    fn set_volume(&self, volume: f32, muted: bool) {
        NativePlaybackEngine::set_volume(self, volume, muted);
    }

    fn set_equalizer(&self, enabled: bool, bands: [f32; 10]) {
        NativePlaybackEngine::set_equalizer(self, enabled, bands);
    }
}

impl LocalPlaybackBackend for NativeAudioSink {
    fn play(&mut self) -> Result<(), String> {
        NativeAudioSink::play(self)
    }

    fn pause(&mut self) -> Result<(), String> {
        NativeAudioSink::pause(self)
    }

    fn stop(&mut self) -> Result<(), String> {
        NativeAudioSink::stop(self)
    }

    fn seek(&mut self, position_ms: u64) -> Result<(), String> {
        NativeAudioSink::seek_ms(self, position_ms)
    }

    fn snapshot(&self) -> NativePlaybackSnapshot {
        native_sink_snapshot_to_playback(NativeAudioSink::snapshot(self))
    }

    fn set_volume(&self, volume: f32, muted: bool) {
        NativeAudioSink::set_volume(self, volume, muted);
    }

    fn set_equalizer(&self, enabled: bool, bands: [f32; 10]) {
        let mut config = NativeAudioSink::snapshot(self).dsp.config;
        config.eq_enabled = enabled;
        config.eq_gains_db = bands.map(f64::from);
        NativeAudioSink::configure_dsp(self, config);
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
    auto_advance_failure_index: Option<usize>,
    gapless_armed_index: Option<usize>,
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
    pub search_offset: usize,
    pub search_error: Option<String>,
    pub kg_search_results: Vec<KgSearchResult>,
    pub kg_search_generation: u64,
    pub kg_search_status: KgSearchStatus,
    pub kg_search_error: Option<String>,
    pub kg_search_total: usize,
    pub kg_search_has_next: bool,
    pub kw_search_results: Vec<KwSearchResult>,
    pub kw_search_generation: u64,
    pub kw_search_status: KwSearchStatus,
    pub kw_search_error: Option<String>,
    pub kw_search_total: usize,
    pub kw_search_has_next: bool,
    pub qq_search_results: Vec<QqSearchResult>,
    pub qq_search_generation: u64,
    pub qq_search_status: QqSearchStatus,
    pub qq_search_error: Option<String>,
    pub qq_search_total: usize,
    pub qq_search_has_next: bool,
    pub wy_search_results: Vec<WySearchResult>,
    pub wy_search_generation: u64,
    pub wy_search_status: WySearchStatus,
    pub wy_search_error: Option<String>,
    pub wy_search_total: usize,
    pub wy_search_has_next: bool,
    pub kg_playback_generation: u64,
    pub kg_playback_loading: bool,
    pub kg_playback_error: Option<String>,
    pub current_kg_track: Option<KgSearchResult>,
    kg_playback_pending_id: Option<String>,
    kg_playback_cancel: Option<Arc<AtomicBool>>,
    pub kw_playback_generation: u64,
    pub kw_playback_loading: bool,
    pub kw_playback_error: Option<String>,
    pub current_kw_track: Option<KwSearchResult>,
    kw_playback_pending_id: Option<String>,
    kw_playback_cancel: Option<Arc<AtomicBool>>,
    pub qq_playback_generation: u64,
    pub qq_playback_loading: bool,
    pub qq_playback_error: Option<String>,
    pub current_qq_track: Option<QqSearchResult>,
    qq_playback_pending_id: Option<String>,
    qq_playback_cancel: Option<Arc<AtomicBool>>,
    pub wy_playback_generation: u64,
    pub wy_playback_loading: bool,
    pub wy_playback_error: Option<String>,
    pub current_wy_track: Option<WySearchResult>,
    wy_playback_pending_id: Option<String>,
    wy_playback_cancel: Option<Arc<AtomicBool>>,
    pub authst_input: String,
    pub authst_input_focused: bool,
    pub authst_configured: bool,
    pub authst_validating: bool,
    pub authst_status: Option<String>,
    authst_pending_high_surrogate: Option<u16>,
    pub search_focused: bool,
    search_pending_high_surrogate: Option<u16>,
    pub library_offset: usize,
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
            auto_advance_failure_index: None,
            gapless_armed_index: None,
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
            search_offset: 0,
            search_error: None,
            kg_search_results: Vec::new(),
            kg_search_generation: 0,
            kg_search_status: KgSearchStatus::Idle,
            kg_search_error: None,
            kg_search_total: 0,
            kg_search_has_next: false,
            kw_search_results: Vec::new(),
            kw_search_generation: 0,
            kw_search_status: KwSearchStatus::Idle,
            kw_search_error: None,
            kw_search_total: 0,
            kw_search_has_next: false,
            qq_search_results: Vec::new(),
            qq_search_generation: 0,
            qq_search_status: QqSearchStatus::Idle,
            qq_search_error: None,
            qq_search_total: 0,
            qq_search_has_next: false,
            wy_search_results: Vec::new(),
            wy_search_generation: 0,
            wy_search_status: WySearchStatus::Idle,
            wy_search_error: None,
            wy_search_total: 0,
            wy_search_has_next: false,
            kg_playback_generation: 0,
            kg_playback_loading: false,
            kg_playback_error: None,
            current_kg_track: None,
            kg_playback_pending_id: None,
            kg_playback_cancel: None,
            kw_playback_generation: 0,
            kw_playback_loading: false,
            kw_playback_error: None,
            current_kw_track: None,
            kw_playback_pending_id: None,
            kw_playback_cancel: None,
            qq_playback_generation: 0,
            qq_playback_loading: false,
            qq_playback_error: None,
            current_qq_track: None,
            qq_playback_pending_id: None,
            qq_playback_cancel: None,
            wy_playback_generation: 0,
            wy_playback_loading: false,
            wy_playback_error: None,
            current_wy_track: None,
            wy_playback_pending_id: None,
            wy_playback_cancel: None,
            authst_input: String::new(),
            authst_input_focused: false,
            authst_configured: false,
            authst_validating: false,
            authst_status: None,
            authst_pending_high_surrogate: None,
            search_focused: false,
            search_pending_high_surrogate: None,
            library_offset: 0,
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
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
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
        let lyrics = select_local_lyrics(&path, metadata.lyrics.as_deref());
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
        self.start_local_playback_in_queue_with_lyrics(
            vec![track.clone()],
            0,
            Box::new(engine),
            lyrics,
        )?;
        Ok(track)
    }

    pub fn import_scanned_directory(
        &mut self,
        scan: aurora_core::scan::ScanResult,
    ) -> Result<LocalDirectoryImportSummary, String> {
        let summary = LocalDirectoryImportSummary {
            tracks: scan.tracks.len(),
            skipped_non_audio: scan.skipped_non_audio,
            parse_failed: scan.parse_failed,
            walk_errors: scan.walk_errors,
        };
        let mut records = Vec::with_capacity(scan.tracks.len());

        for scanned in scan.tracks {
            let track = AppTrack {
                id: stable_local_track_id(Path::new(&scanned.path)),
                source: "local".to_string(),
                title: scanned.title,
                artist: scanned.artist,
                album: if scanned.album.is_empty() {
                    "本地文件".to_string()
                } else {
                    scanned.album
                },
                duration_ms: scanned.duration,
                cover_url: None,
                file_path: Some(scanned.path.clone()),
            };
            let mut song_json = serde_json::json!({
                "id": track.id,
                "type": track.source,
                "title": track.title,
                "artist": track.artist,
                "album": track.album,
                "duration": track.duration_ms,
                "path": track.file_path,
            });
            if let Some(replay_gain) = scanned.replay_gain {
                song_json["replayGain"] = serde_json::to_value(replay_gain)
                    .map_err(|error| format!("无法序列化 ReplayGain 标签：{error}"))?;
            }
            records.push(
                SongRecord::from_json(song_json.to_string())
                    .map_err(|error| format!("无法转换曲库记录：{error}"))?,
            );
        }

        let library = self
            .library
            .as_ref()
            .ok_or_else(|| "本地曲库尚未初始化".to_string())?;
        let library = library
            .lock()
            .map_err(|_| "本地曲库当前不可用".to_string())?;
        library
            .upsert_songs(&records)
            .map_err(|error| format!("无法保存扫描曲目：{error}"))?;
        let persisted_tracks = library
            .list_songs(50_000, 0)
            .map_err(|error| format!("无法刷新本地曲库：{error}"))?
            .into_iter()
            .filter(|record| record.source == "local")
            .map(|record| AppTrack::from_song_record(&record))
            .collect::<Vec<_>>();
        drop(library);

        self.library_model.replace_tracks(persisted_tracks.clone());
        self.current_tracks = persisted_tracks;
        self.library_offset = 0;
        Ok(summary)
    }

    pub fn start_local_playback(
        &mut self,
        track: AppTrack,
        backend: Box<dyn LocalPlaybackBackend>,
    ) -> Result<(), String> {
        self.start_local_playback_in_queue(vec![track], 0, backend)
    }

    fn start_local_playback_in_queue(
        &mut self,
        queue: Vec<AppTrack>,
        queue_index: usize,
        backend: Box<dyn LocalPlaybackBackend>,
    ) -> Result<(), String> {
        let Some(track) = queue.get(queue_index) else {
            return Err("播放队列为空或索引超出范围".to_string());
        };
        let lyrics = load_track_lyrics(track);
        self.start_local_playback_in_queue_with_lyrics(queue, queue_index, backend, lyrics)
    }

    fn start_local_playback_in_queue_with_lyrics(
        &mut self,
        queue: Vec<AppTrack>,
        queue_index: usize,
        mut backend: Box<dyn LocalPlaybackBackend>,
        lyrics: Vec<LyricLine>,
    ) -> Result<(), String> {
        let Some(track) = queue.get(queue_index).cloned() else {
            return Err("播放队列为空或索引超出范围".to_string());
        };
        self.invalidate_remote_playback_requests();
        self.current_kg_track = None;
        self.current_kw_track = None;
        self.current_qq_track = None;
        self.current_wy_track = None;
        drop(self.local_playback.take());
        self.player_session.pause();
        backend.set_volume(self.volume, self.muted);
        backend.set_equalizer(self.dsp.enabled, self.dsp.bands);
        let armed_gapless_index = if backend.supports_gapless_queue() {
            queue
                .get(queue_index.saturating_add(1))
                .and_then(|next| next.file_path.as_deref())
                .map(|path| {
                    backend.queue_next(Path::new(path), queue_index.saturating_add(1));
                    queue_index.saturating_add(1)
                })
        } else {
            None
        };
        if let Err(error) = backend.play() {
            self.playback_error = Some(error.clone());
            return Err(error);
        }

        let duration_ms = backend.snapshot().duration_ms.unwrap_or(track.duration_ms);
        self.current_track = Some(track.clone());
        self.queue = queue;
        self.queue_index = queue_index;
        self.auto_advance_failure_index = None;
        self.gapless_armed_index = armed_gapless_index;
        self.player_session
            .load(format!("{}:{}", track.source, track.id), duration_ms);
        self.player_session.play();
        self.local_playback = Some(backend);
        self.playback_error = None;
        self.set_lyric_lines(lyrics);
        Ok(())
    }

    fn invalidate_kg_playback_request(&mut self) {
        if let Some(cancel) = self.kg_playback_cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        self.kg_playback_generation = self.kg_playback_generation.wrapping_add(1);
        self.kg_playback_loading = false;
        self.kg_playback_pending_id = None;
    }

    fn invalidate_kw_playback_request(&mut self) {
        if let Some(cancel) = self.kw_playback_cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        self.kw_playback_generation = self.kw_playback_generation.wrapping_add(1);
        self.kw_playback_loading = false;
        self.kw_playback_pending_id = None;
    }

    fn invalidate_qq_playback_request(&mut self) {
        if let Some(cancel) = self.qq_playback_cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        self.qq_playback_generation = self.qq_playback_generation.wrapping_add(1);
        self.qq_playback_loading = false;
        self.qq_playback_pending_id = None;
    }

    fn invalidate_wy_playback_request(&mut self) {
        if let Some(cancel) = self.wy_playback_cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        self.wy_playback_generation = self.wy_playback_generation.wrapping_add(1);
        self.wy_playback_loading = false;
        self.wy_playback_pending_id = None;
    }

    fn invalidate_remote_playback_requests(&mut self) {
        self.invalidate_kg_playback_request();
        self.invalidate_kw_playback_request();
        self.invalidate_qq_playback_request();
        self.invalidate_wy_playback_request();
    }

    fn clear_remote_playback_errors(&mut self) {
        self.kg_playback_error = None;
        self.kw_playback_error = None;
        self.qq_playback_error = None;
        self.wy_playback_error = None;
    }

    fn has_remote_track(&self) -> bool {
        self.current_kg_track.is_some()
            || self.current_kw_track.is_some()
            || self.current_qq_track.is_some()
            || self.current_wy_track.is_some()
    }

    pub fn begin_kg_playback(
        &mut self,
        index: usize,
    ) -> Option<(u64, KgSearchResult, Arc<AtomicBool>)> {
        self.invalidate_remote_playback_requests();
        let had_kg_track = self.current_kg_track.take().is_some();
        let had_kw_track = self.current_kw_track.take().is_some();
        let had_qq_track = self.current_qq_track.take().is_some();
        let had_wy_track = self.current_wy_track.take().is_some();
        if had_kg_track || had_kw_track || had_qq_track || had_wy_track {
            drop(self.local_playback.take());
            self.current_track = None;
            self.queue.clear();
            self.queue_index = 0;
            self.player_session.stop();
        }
        let Some(track) = self.kg_search_results.get(index).cloned() else {
            self.kg_playback_error = Some("酷狗搜索结果已失效".to_string());
            return None;
        };
        if track.hash.trim().is_empty() {
            self.kg_playback_error = Some("酷狗曲目缺少播放标识".to_string());
            return None;
        }
        if track.quality_ids.is_empty() {
            self.kg_playback_error = Some("该酷狗曲目没有可用的播放音质".to_string());
            return None;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        self.kg_playback_pending_id = Some(track.id.clone());
        self.kg_playback_cancel = Some(Arc::clone(&cancel));
        self.kg_playback_loading = true;
        self.clear_remote_playback_errors();
        Some((self.kg_playback_generation, track, cancel))
    }

    pub fn begin_kw_playback(
        &mut self,
        index: usize,
    ) -> Option<(u64, KwSearchResult, Arc<AtomicBool>)> {
        self.invalidate_remote_playback_requests();
        let had_kw_track = self.current_kw_track.take().is_some();
        let had_kg_track = self.current_kg_track.take().is_some();
        let had_qq_track = self.current_qq_track.take().is_some();
        let had_wy_track = self.current_wy_track.take().is_some();
        if had_kw_track || had_kg_track || had_qq_track || had_wy_track {
            drop(self.local_playback.take());
            self.current_track = None;
            self.queue.clear();
            self.queue_index = 0;
            self.player_session.stop();
        }
        let Some(track) = self.kw_search_results.get(index).cloned() else {
            self.kw_playback_error = Some("酷我搜索结果已失效".to_string());
            return None;
        };
        if track.id.trim().parse::<u64>().is_err() {
            self.kw_playback_error = Some("酷我曲目缺少有效的数字 ID".to_string());
            return None;
        }
        if track.quality_ids.is_empty() {
            self.kw_playback_error = Some("该酷我曲目没有可用的播放音质".to_string());
            return None;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        self.kw_playback_pending_id = Some(track.id.clone());
        self.kw_playback_cancel = Some(Arc::clone(&cancel));
        self.kw_playback_loading = true;
        self.clear_remote_playback_errors();
        Some((self.kw_playback_generation, track, cancel))
    }

    pub fn begin_qq_playback(
        &mut self,
        index: usize,
    ) -> Option<(u64, QqSearchResult, Arc<AtomicBool>)> {
        self.invalidate_remote_playback_requests();
        let had_kg_track = self.current_kg_track.take().is_some();
        let had_kw_track = self.current_kw_track.take().is_some();
        let had_qq_track = self.current_qq_track.take().is_some();
        let had_wy_track = self.current_wy_track.take().is_some();
        if had_qq_track || had_kg_track || had_kw_track || had_wy_track {
            drop(self.local_playback.take());
            self.current_track = None;
            self.queue.clear();
            self.queue_index = 0;
            self.player_session.stop();
        }
        let Some(track) = self.qq_search_results.get(index).cloned() else {
            self.qq_playback_error = Some("QQ 音乐搜索结果已失效".to_string());
            return None;
        };
        if track.id.trim().is_empty() || !track.id.bytes().all(|byte| byte.is_ascii_alphanumeric())
        {
            self.qq_playback_error = Some("QQ 音乐曲目缺少有效的播放标识".to_string());
            return None;
        }
        if track.quality_ids.is_empty() {
            self.qq_playback_error = Some("该 QQ 音乐曲目没有可用的播放音质".to_string());
            return None;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        self.qq_playback_pending_id = Some(track.id.clone());
        self.qq_playback_cancel = Some(Arc::clone(&cancel));
        self.qq_playback_loading = true;
        self.clear_remote_playback_errors();
        Some((self.qq_playback_generation, track, cancel))
    }

    pub fn begin_wy_playback(
        &mut self,
        index: usize,
    ) -> Option<(u64, WySearchResult, Arc<AtomicBool>)> {
        self.invalidate_remote_playback_requests();
        let had_kg_track = self.current_kg_track.take().is_some();
        let had_kw_track = self.current_kw_track.take().is_some();
        let had_qq_track = self.current_qq_track.take().is_some();
        let had_wy_track = self.current_wy_track.take().is_some();
        if had_wy_track || had_kg_track || had_kw_track || had_qq_track {
            drop(self.local_playback.take());
            self.current_track = None;
            self.queue.clear();
            self.queue_index = 0;
            self.player_session.stop();
        }
        let Some(track) = self.wy_search_results.get(index).cloned() else {
            self.wy_playback_error = Some("网易云搜索结果已失效".to_string());
            return None;
        };
        if track.id.trim().is_empty() || !track.id.bytes().all(|byte| byte.is_ascii_digit()) {
            self.wy_playback_error = Some("网易云曲目缺少有效的数字 ID".to_string());
            return None;
        }
        if track.quality_ids.is_empty() {
            self.wy_playback_error = Some("该网易云曲目没有可用的播放音质".to_string());
            return None;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        self.wy_playback_pending_id = Some(track.id.clone());
        self.wy_playback_cancel = Some(Arc::clone(&cancel));
        self.wy_playback_loading = true;
        self.clear_remote_playback_errors();
        Some((self.wy_playback_generation, track, cancel))
    }

    fn is_current_kg_playback(&self, generation: u64, result_id: &str) -> bool {
        generation == self.kg_playback_generation
            && self.kg_playback_pending_id.as_deref() == Some(result_id)
            && self
                .kg_playback_cancel
                .as_ref()
                .is_some_and(|cancel| !cancel.load(Ordering::Acquire))
    }

    pub fn apply_kg_playback_started(
        &mut self,
        generation: u64,
        result_id: &str,
        audio: crate::remote_audio::StreamingAudio,
    ) -> bool {
        if !self.is_current_kg_playback(generation, result_id) {
            return false;
        }

        self.kg_playback_loading = false;
        let track = self
            .kg_search_results
            .iter()
            .find(|track| track.id == result_id)
            .cloned();
        let Some(track) = track else {
            self.kg_playback_error = Some("酷狗搜索结果已失效".to_string());
            return false;
        };

        let app_track = AppTrack {
            id: stable_kg_track_id(&track.id, &track.hash),
            source: "kg".to_string(),
            title: track.title.clone(),
            artist: track.artist.clone(),
            album: track.album.clone(),
            duration_ms: track.duration_ms,
            cover_url: None,
            file_path: None,
        };
        let dsp_config = DspPipelineConfig {
            eq_enabled: self.dsp.enabled,
            eq_gains_db: self.dsp.bands.map(f64::from),
            replay_gain_db: Some(f64::from(self.dsp.replay_gain_db)),
            volume: self.volume,
            muted: self.muted,
            limiter_enabled: true,
        };
        let sink = NativeAudioSink::new(
            format!("kg-{}", track.hash.to_ascii_lowercase()),
            audio.cache,
            audio.container_hint,
            audio.mime_hint,
            Some(dsp_config),
            false,
        );
        drop(self.local_playback.take());
        self.player_session.pause();
        let mut backend: Box<dyn LocalPlaybackBackend> = Box::new(sink);
        backend.set_volume(self.volume, self.muted);
        backend.set_equalizer(self.dsp.enabled, self.dsp.bands);
        if let Err(error) = backend.play() {
            self.kg_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            self.invalidate_remote_playback_requests();
            return true;
        }

        let duration_ms = backend.snapshot().duration_ms.unwrap_or(track.duration_ms);
        self.current_track = Some(app_track);
        self.current_kg_track = Some(track.clone());
        self.current_kw_track = None;
        self.queue.clear();
        self.queue_index = 0;
        self.auto_advance_failure_index = None;
        self.player_session
            .load(format!("kg:{}", track.id), duration_ms);
        self.player_session.play();
        self.local_playback = Some(backend);
        self.playback_error = None;
        self.set_lyric_lines(Vec::new());
        true
    }

    fn is_current_kw_playback(&self, generation: u64, result_id: &str) -> bool {
        generation == self.kw_playback_generation
            && self.kw_playback_pending_id.as_deref() == Some(result_id)
            && self
                .kw_playback_cancel
                .as_ref()
                .is_some_and(|cancel| !cancel.load(Ordering::Acquire))
    }

    pub fn apply_kw_playback_started(
        &mut self,
        generation: u64,
        result_id: &str,
        audio: crate::remote_audio::StreamingAudio,
    ) -> bool {
        if !self.is_current_kw_playback(generation, result_id) {
            return false;
        }
        self.kw_playback_loading = false;
        let track = self
            .kw_search_results
            .iter()
            .find(|track| track.id == result_id)
            .cloned();
        let Some(track) = track else {
            self.kw_playback_error = Some("酷我搜索结果已失效".to_string());
            return false;
        };

        let app_track = AppTrack {
            id: stable_kw_track_id(&track.id),
            source: "kw".to_string(),
            title: track.title.clone(),
            artist: track.artist.clone(),
            album: track.album.clone(),
            duration_ms: track.duration_ms,
            cover_url: None,
            file_path: None,
        };
        let dsp_config = DspPipelineConfig {
            eq_enabled: self.dsp.enabled,
            eq_gains_db: self.dsp.bands.map(f64::from),
            replay_gain_db: Some(f64::from(self.dsp.replay_gain_db)),
            volume: self.volume,
            muted: self.muted,
            limiter_enabled: true,
        };
        let sink = NativeAudioSink::new(
            format!("kw-{}", track.id),
            audio.cache,
            audio.container_hint,
            audio.mime_hint,
            Some(dsp_config),
            false,
        );
        drop(self.local_playback.take());
        self.player_session.pause();
        let mut backend: Box<dyn LocalPlaybackBackend> = Box::new(sink);
        backend.set_volume(self.volume, self.muted);
        backend.set_equalizer(self.dsp.enabled, self.dsp.bands);
        if let Err(error) = backend.play() {
            self.kw_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            self.invalidate_remote_playback_requests();
            return true;
        }

        let duration_ms = backend.snapshot().duration_ms.unwrap_or(track.duration_ms);
        self.current_track = Some(app_track);
        self.current_kw_track = Some(track.clone());
        self.current_kg_track = None;
        self.current_qq_track = None;
        self.current_wy_track = None;
        self.queue.clear();
        self.queue_index = 0;
        self.auto_advance_failure_index = None;
        self.player_session
            .load(format!("kw:{}", track.id), duration_ms);
        self.player_session.play();
        self.local_playback = Some(backend);
        self.playback_error = None;
        self.set_lyric_lines(Vec::new());
        true
    }

    fn is_current_qq_playback(&self, generation: u64, result_id: &str) -> bool {
        generation == self.qq_playback_generation
            && self.qq_playback_pending_id.as_deref() == Some(result_id)
            && self
                .qq_playback_cancel
                .as_ref()
                .is_some_and(|cancel| !cancel.load(Ordering::Acquire))
    }

    pub fn apply_qq_playback_started(
        &mut self,
        generation: u64,
        result_id: &str,
        audio: crate::remote_audio::StreamingAudio,
    ) -> bool {
        if !self.is_current_qq_playback(generation, result_id) {
            return false;
        }
        self.qq_playback_loading = false;
        let track = self
            .qq_search_results
            .iter()
            .find(|track| track.id == result_id)
            .cloned();
        let Some(track) = track else {
            self.qq_playback_error = Some("QQ 音乐搜索结果已失效".to_string());
            return false;
        };

        let app_track = AppTrack {
            id: stable_qq_track_id(&track.id),
            source: "qq".to_string(),
            title: track.title.clone(),
            artist: track.artist.clone(),
            album: track.album.clone(),
            duration_ms: track.duration_ms,
            cover_url: Some(track.cover.clone()).filter(|cover| !cover.is_empty()),
            file_path: None,
        };
        let dsp_config = DspPipelineConfig {
            eq_enabled: self.dsp.enabled,
            eq_gains_db: self.dsp.bands.map(f64::from),
            replay_gain_db: Some(f64::from(self.dsp.replay_gain_db)),
            volume: self.volume,
            muted: self.muted,
            limiter_enabled: true,
        };
        let sink = NativeAudioSink::new(
            format!("qq-{}", track.media_mid),
            audio.cache,
            audio.container_hint,
            audio.mime_hint,
            Some(dsp_config),
            false,
        );
        drop(self.local_playback.take());
        self.player_session.pause();
        let mut backend: Box<dyn LocalPlaybackBackend> = Box::new(sink);
        backend.set_volume(self.volume, self.muted);
        backend.set_equalizer(self.dsp.enabled, self.dsp.bands);
        if let Err(error) = backend.play() {
            self.qq_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            self.invalidate_remote_playback_requests();
            return true;
        }

        let duration_ms = backend.snapshot().duration_ms.unwrap_or(track.duration_ms);
        self.current_track = Some(app_track);
        self.current_qq_track = Some(track.clone());
        self.current_kg_track = None;
        self.current_kw_track = None;
        self.current_wy_track = None;
        self.queue.clear();
        self.queue_index = 0;
        self.auto_advance_failure_index = None;
        self.player_session
            .load(format!("qq:{}", track.id), duration_ms);
        self.player_session.play();
        self.local_playback = Some(backend);
        self.playback_error = None;
        self.set_lyric_lines(Vec::new());
        true
    }

    fn is_current_wy_playback(&self, generation: u64, result_id: &str) -> bool {
        generation == self.wy_playback_generation
            && self.wy_playback_pending_id.as_deref() == Some(result_id)
            && self
                .wy_playback_cancel
                .as_ref()
                .is_some_and(|cancel| !cancel.load(Ordering::Acquire))
    }

    pub fn apply_wy_playback_started(
        &mut self,
        generation: u64,
        result_id: &str,
        audio: crate::remote_audio::StreamingAudio,
    ) -> bool {
        if !self.is_current_wy_playback(generation, result_id) {
            return false;
        }
        self.wy_playback_loading = false;
        let track = self
            .wy_search_results
            .iter()
            .find(|track| track.id == result_id)
            .cloned();
        let Some(track) = track else {
            self.wy_playback_error = Some("网易云搜索结果已失效".to_string());
            return false;
        };

        let app_track = AppTrack {
            id: stable_wy_track_id(&track.id),
            source: "wy".to_string(),
            title: track.title.clone(),
            artist: track.artist.clone(),
            album: track.album.clone(),
            duration_ms: track.duration_ms,
            cover_url: Some(track.cover.clone()).filter(|cover| !cover.is_empty()),
            file_path: None,
        };
        let dsp_config = DspPipelineConfig {
            eq_enabled: self.dsp.enabled,
            eq_gains_db: self.dsp.bands.map(f64::from),
            replay_gain_db: Some(f64::from(self.dsp.replay_gain_db)),
            volume: self.volume,
            muted: self.muted,
            limiter_enabled: true,
        };
        let sink = NativeAudioSink::new(
            format!("wy-{}", track.id),
            audio.cache,
            audio.container_hint,
            audio.mime_hint,
            Some(dsp_config),
            false,
        );
        drop(self.local_playback.take());
        self.player_session.pause();
        let mut backend: Box<dyn LocalPlaybackBackend> = Box::new(sink);
        backend.set_volume(self.volume, self.muted);
        backend.set_equalizer(self.dsp.enabled, self.dsp.bands);
        if let Err(error) = backend.play() {
            self.wy_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            self.invalidate_remote_playback_requests();
            return true;
        }

        let duration_ms = backend.snapshot().duration_ms.unwrap_or(track.duration_ms);
        self.current_track = Some(app_track);
        self.current_wy_track = Some(track.clone());
        self.current_kg_track = None;
        self.current_kw_track = None;
        self.current_qq_track = None;
        self.queue.clear();
        self.queue_index = 0;
        self.auto_advance_failure_index = None;
        self.player_session
            .load(format!("wy:{}", track.id), duration_ms);
        self.player_session.play();
        self.local_playback = Some(backend);
        self.playback_error = None;
        self.set_lyric_lines(Vec::new());
        true
    }

    pub fn finish_kw_playback(
        &mut self,
        generation: u64,
        result_id: &str,
        result: Result<(), String>,
    ) -> bool {
        if !self.is_current_kw_playback(generation, result_id) {
            return false;
        }
        self.kw_playback_loading = false;
        if let Err(error) = result {
            if self
                .current_kw_track
                .as_ref()
                .is_some_and(|track| track.id == result_id)
            {
                if let Some(backend) = self.local_playback.as_mut() {
                    let _ = backend.stop();
                }
                self.player_session.pause();
            }
            self.kw_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            if let Some(cancel) = self.kw_playback_cancel.take() {
                cancel.store(true, Ordering::Release);
            }
        } else {
            self.kw_playback_cancel = None;
        }
        self.kw_playback_pending_id = None;
        true
    }

    pub fn finish_qq_playback(
        &mut self,
        generation: u64,
        result_id: &str,
        result: Result<(), String>,
    ) -> bool {
        if !self.is_current_qq_playback(generation, result_id) {
            return false;
        }
        self.qq_playback_loading = false;
        if let Err(error) = result {
            if self
                .current_qq_track
                .as_ref()
                .is_some_and(|track| track.id == result_id)
            {
                if let Some(backend) = self.local_playback.as_mut() {
                    let _ = backend.stop();
                }
                self.player_session.pause();
            }
            self.qq_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            if let Some(cancel) = self.qq_playback_cancel.take() {
                cancel.store(true, Ordering::Release);
            }
        } else {
            self.qq_playback_cancel = None;
        }
        self.qq_playback_pending_id = None;
        true
    }

    pub fn finish_wy_playback(
        &mut self,
        generation: u64,
        result_id: &str,
        result: Result<(), String>,
    ) -> bool {
        if !self.is_current_wy_playback(generation, result_id) {
            return false;
        }
        self.wy_playback_loading = false;
        if let Err(error) = result {
            if self
                .current_wy_track
                .as_ref()
                .is_some_and(|track| track.id == result_id)
            {
                if let Some(backend) = self.local_playback.as_mut() {
                    let _ = backend.stop();
                }
                self.player_session.pause();
            }
            self.wy_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            if let Some(cancel) = self.wy_playback_cancel.take() {
                cancel.store(true, Ordering::Release);
            }
        } else {
            self.wy_playback_cancel = None;
        }
        self.wy_playback_pending_id = None;
        true
    }

    pub fn append_authst_utf16_unit(&mut self, unit: u16) {
        let code = u32::from(unit);
        let character = if (0xD800..=0xDBFF).contains(&unit) {
            self.authst_pending_high_surrogate = Some(unit);
            return;
        } else if (0xDC00..=0xDFFF).contains(&unit) {
            let Some(high) = self.authst_pending_high_surrogate.take() else {
                return;
            };
            let high = u32::from(high) - 0xD800;
            let low = code - 0xDC00;
            char::from_u32(0x10000 + (high << 10) + low)
        } else {
            self.authst_pending_high_surrogate = None;
            char::from_u32(code)
        };
        if let Some(character) = character.filter(|character| !character.is_control()) {
            if self.authst_input.len() + character.len_utf8()
                <= crate::credential_store::MAX_CREDENTIAL_BYTES
            {
                self.authst_input.push(character);
                self.authst_status = None;
            }
        }
    }

    pub fn append_authst_clipboard_utf16(&mut self, units: &mut [u16]) {
        self.authst_pending_high_surrogate = None;
        let end = units
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(units.len());
        let mut pasted = String::from_utf16_lossy(&units[..end]);
        for character in pasted.chars().filter(|character| !character.is_control()) {
            if self.authst_input.len() + character.len_utf8()
                > crate::credential_store::MAX_CREDENTIAL_BYTES
            {
                break;
            }
            self.authst_input.push(character);
        }
        crate::credential_store::wipe_authst(&mut pasted);
        for unit in units {
            unsafe { std::ptr::write_volatile(unit, 0) };
        }
        std::sync::atomic::compiler_fence(Ordering::SeqCst);
        self.authst_status = None;
    }

    pub fn backspace_authst(&mut self) {
        self.authst_pending_high_surrogate = None;
        if let Some(character) = self.authst_input.chars().next_back() {
            let new_len = self.authst_input.len() - character.len_utf8();
            for byte in unsafe { &mut self.authst_input.as_bytes_mut()[new_len..] } {
                unsafe { std::ptr::write_volatile(byte, 0) };
            }
            self.authst_input.truncate(new_len);
            std::sync::atomic::compiler_fence(Ordering::SeqCst);
        }
        self.authst_status = None;
    }

    pub fn clear_authst_input(&mut self) {
        self.authst_pending_high_surrogate = None;
        wipe_secret_string(&mut self.authst_input);
        self.authst_input_focused = false;
    }

    pub fn begin_authst_validation(&mut self) -> Option<String> {
        if self.authst_validating {
            return None;
        }
        let candidate = self.authst_input.trim().to_string();
        wipe_secret_string(&mut self.authst_input);
        if candidate.is_empty() {
            self.authst_status = Some("请输入卡密".to_string());
            return None;
        }
        self.authst_validating = true;
        self.authst_status = Some("正在验证卡密…".to_string());
        Some(candidate)
    }

    pub fn finish_authst_validation(&mut self, result: Result<(), String>) {
        self.authst_validating = false;
        match result {
            Ok(()) => {
                self.authst_configured = true;
                self.authst_status = Some("卡密已验证并加密保存".to_string());
            }
            Err(error) => self.authst_status = Some(error),
        }
    }

    pub fn finish_authst_clear(&mut self, result: Result<(), String>) {
        match result {
            Ok(()) => {
                self.authst_configured = false;
                self.authst_status = Some("已清除卡密".to_string());
            }
            Err(error) => self.authst_status = Some(error),
        }
    }

    pub fn finish_kg_playback(
        &mut self,
        generation: u64,
        result_id: &str,
        result: Result<(), String>,
    ) -> bool {
        if !self.is_current_kg_playback(generation, result_id) {
            return false;
        }

        self.kg_playback_loading = false;
        if let Err(error) = result {
            if self
                .current_kg_track
                .as_ref()
                .is_some_and(|track| track.id == result_id)
            {
                if let Some(backend) = self.local_playback.as_mut() {
                    let _ = backend.stop();
                }
                self.player_session.pause();
            }
            self.kg_playback_error = Some(error.clone());
            self.playback_error = Some(error);
            if let Some(cancel) = self.kg_playback_cancel.take() {
                cancel.store(true, Ordering::Release);
            }
        } else {
            self.kg_playback_cancel = None;
        }
        self.kg_playback_pending_id = None;
        true
    }

    pub fn play_queue_at(&mut self, queue: Vec<AppTrack>, index: usize) -> Result<(), String> {
        self.invalidate_remote_playback_requests();
        self.current_kg_track = None;
        self.current_kw_track = None;
        self.current_qq_track = None;
        self.current_wy_track = None;
        let Some(track) = queue.get(index).cloned() else {
            return Err("播放队列为空或索引超出范围".to_string());
        };
        if let Some(path) = track.file_path.as_deref() {
            let engine = NativePlaybackEngine::open(path)
                .map_err(|error| format!("无法打开本地音频：{error}"))?;
            let lyrics = load_track_lyrics(&track);
            return self.start_local_playback_in_queue_with_lyrics(
                queue,
                index,
                Box::new(engine),
                lyrics,
            );
        }
        self.start_simulated_playback_in_queue(queue, index, track);
        Ok(())
    }

    fn start_simulated_playback_in_queue(
        &mut self,
        queue: Vec<AppTrack>,
        queue_index: usize,
        track: AppTrack,
    ) {
        self.invalidate_remote_playback_requests();
        self.current_kg_track = None;
        self.current_kw_track = None;
        self.current_qq_track = None;
        self.current_wy_track = None;
        drop(self.local_playback.take());
        self.playback_error = None;
        self.queue = queue;
        self.queue_index = queue_index;
        self.auto_advance_failure_index = None;
        self.current_track = Some(track.clone());
        self.player_session
            .load(format!("{}:{}", track.source, track.id), track.duration_ms);
        self.player_session.play();
        self.set_lyric_lines(Vec::new());
    }

    fn play_queue_index(&mut self, index: usize) -> Result<(), String> {
        if self.has_remote_track() {
            return Err("在线曲目不属于本地播放队列".to_string());
        }
        let Some(track) = self.queue.get(index).cloned() else {
            return Err("播放队列为空或索引超出范围".to_string());
        };
        if let Some(path) = track.file_path.as_deref() {
            let engine = NativePlaybackEngine::open(path)
                .map_err(|error| format!("无法打开本地音频：{error}"))?;
            let lyrics = load_track_lyrics(&track);
            self.start_local_playback_in_queue_with_lyrics(
                self.queue.clone(),
                index,
                Box::new(engine),
                lyrics,
            )
        } else {
            self.start_simulated_playback_in_queue(self.queue.clone(), index, track);
            Ok(())
        }
    }

    pub fn next_track(&mut self) -> Result<bool, String> {
        if !self.has_remote_track() {
            let _ = self.synchronize_local_playback();
        }
        if self.has_remote_track() {
            return Ok(false);
        }
        let Some(next_index) = self.queue_index.checked_add(1) else {
            return Ok(false);
        };
        if next_index >= self.queue.len() {
            return Ok(false);
        }
        match self.play_queue_index(next_index) {
            Ok(()) => Ok(true),
            Err(error) => {
                self.playback_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn previous_track(&mut self) -> Result<bool, String> {
        if !self.has_remote_track() {
            self.synchronize_local_playback();
        }
        if self.has_remote_track() {
            let position_ms = self
                .local_playback
                .as_ref()
                .map(|backend| backend.snapshot().position_ms)
                .unwrap_or_else(|| self.player_session.snapshot().position_ms);
            if position_ms <= 3_000 {
                return Ok(false);
            }
            let Some(backend) = self.local_playback.as_mut() else {
                return Ok(false);
            };
            backend.seek(0)?;
            backend.play()?;
            let snapshot = backend.snapshot();
            self.sync_local_snapshot(snapshot);
            return Ok(true);
        }
        if self.queue.is_empty() {
            return Ok(false);
        }
        let position_ms = self
            .local_playback
            .as_ref()
            .map(|backend| backend.snapshot().position_ms)
            .unwrap_or_else(|| self.player_session.snapshot().position_ms);
        if position_ms > 3_000 {
            return match self.play_queue_index(self.queue_index) {
                Ok(()) => Ok(true),
                Err(error) => {
                    self.playback_error = Some(error.clone());
                    Err(error)
                }
            };
        }
        let Some(previous_index) = self.queue_index.checked_sub(1) else {
            return Ok(false);
        };
        match self.play_queue_index(previous_index) {
            Ok(()) => Ok(true),
            Err(error) => {
                self.playback_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn navigate_to(&mut self, route: AppRoute) {
        if matches!(&route, AppRoute::Library) {
            self.library_offset = 0;
        }
        self.current_route = route;
        self.refresh_route_data();
    }

    pub fn refresh_route_data(&mut self) {
        let Some(lib_arc) = &self.library else { return };
        let Ok(lib) = lib_arc.lock() else { return };

        match self.current_route {
            AppRoute::Library => {
                if let Ok(records) = lib.list_songs(5_000, 0) {
                    self.library_model.replace_tracks(
                        records
                            .iter()
                            .filter(|record| record.source == "local")
                            .map(AppTrack::from_song_record)
                            .collect(),
                    );
                }
            }
            AppRoute::Trial => {
                if let Ok(Some(trial_id)) =
                    lib.system_playlist_id(aurora_library::SYSTEM_KIND_TRIAL)
                {
                    if let Ok(records) = lib.query_playlist_songs(trial_id) {
                        self.current_tracks =
                            records.iter().map(AppTrack::from_song_record).collect();
                    }
                }
            }
            AppRoute::Favorites => {
                if let Ok(Some(fav_id)) =
                    lib.system_playlist_id(aurora_library::SYSTEM_KIND_FAVORITES)
                {
                    if let Ok(records) = lib.query_playlist_songs(fav_id) {
                        self.current_tracks =
                            records.iter().map(AppTrack::from_song_record).collect();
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
        self.search_offset = 0;
        self.search_query = query.to_string();
        self.invalidate_kg_search();
        self.invalidate_kw_search();
        self.invalidate_qq_search();
        self.invalidate_wy_search();
        self.search_results.clear();
        self.search_error = None;
        if query.trim().is_empty() {
            return;
        }

        let result = match &self.library {
            Some(lib_arc) => match lib_arc.lock() {
                Ok(lib) => lib.search_songs(query, 50, 0),
                Err(_) => {
                    self.search_error = Some("本地曲库当前不可用".to_string());
                    return;
                }
            },
            None => {
                self.search_error = Some("本地曲库尚未初始化".to_string());
                return;
            }
        };

        match result {
            Ok(records) => {
                self.search_results = records.iter().map(AppTrack::from_song_record).collect();
            }
            Err(error) => self.search_error = Some(format!("本地搜索失败：{error}")),
        }
    }

    fn invalidate_kg_search(&mut self) {
        self.search_offset = 0;
        self.invalidate_kg_playback_request();
        self.kg_search_generation = self.kg_search_generation.wrapping_add(1);
        self.kg_search_status = KgSearchStatus::Idle;
        self.kg_search_error = None;
        self.kg_search_total = 0;
        self.kg_search_has_next = false;
        self.kg_search_results.clear();
    }

    fn invalidate_kw_search(&mut self) {
        self.search_offset = 0;
        if self.kw_playback_loading {
            self.invalidate_kw_playback_request();
        }
        self.kw_search_generation = self.kw_search_generation.wrapping_add(1);
        self.kw_search_status = KwSearchStatus::Idle;
        self.kw_search_error = None;
        self.kw_search_total = 0;
        self.kw_search_has_next = false;
        self.kw_search_results.clear();
    }

    pub fn begin_kg_search(&mut self) -> Option<(u64, String)> {
        if self.search_source_tab != crate::components::SearchSourceTab::Kg {
            return None;
        }
        let query = self.search_query.trim().to_string();
        self.invalidate_kg_search();
        self.kg_search_results.clear();
        if query.is_empty() {
            return None;
        }
        self.kg_search_status = KgSearchStatus::Loading;
        Some((self.kg_search_generation, query))
    }

    pub fn apply_kg_search_result(
        &mut self,
        generation: u64,
        query: &str,
        result: Result<KgSearchResponse, String>,
    ) -> bool {
        if generation != self.kg_search_generation
            || query != self.search_query.trim()
            || self.search_source_tab != crate::components::SearchSourceTab::Kg
        {
            return false;
        }
        match result {
            Ok(response) => {
                self.kg_search_results = response.results;
                self.kg_search_total = response.total;
                self.kg_search_has_next = response.has_next;
                self.kg_search_status = KgSearchStatus::Ready;
                self.kg_search_error = None;
            }
            Err(error) => {
                self.kg_search_results.clear();
                self.kg_search_error = Some(error);
                self.kg_search_status = KgSearchStatus::Error;
            }
        }
        true
    }

    pub fn begin_kw_search(&mut self) -> Option<(u64, String)> {
        if self.search_source_tab != crate::components::SearchSourceTab::Kw {
            return None;
        }
        let query = self.search_query.trim().to_string();
        self.invalidate_kw_search();
        if query.is_empty() {
            return None;
        }
        self.kw_search_status = KwSearchStatus::Loading;
        Some((self.kw_search_generation, query))
    }

    pub fn apply_kw_search_result(
        &mut self,
        generation: u64,
        query: &str,
        result: Result<KwSearchResponse, String>,
    ) -> bool {
        if generation != self.kw_search_generation
            || query != self.search_query.trim()
            || self.search_source_tab != crate::components::SearchSourceTab::Kw
        {
            return false;
        }
        match result {
            Ok(response) => {
                self.kw_search_results = response.results;
                self.kw_search_total = response.total;
                self.kw_search_has_next = response.has_next;
                self.kw_search_status = KwSearchStatus::Ready;
                self.kw_search_error = None;
            }
            Err(error) => {
                self.kw_search_results.clear();
                self.kw_search_error = Some(error);
                self.kw_search_status = KwSearchStatus::Error;
            }
        }
        true
    }

    fn invalidate_qq_search(&mut self) {
        self.search_offset = 0;
        if self.qq_playback_loading {
            self.invalidate_qq_playback_request();
        }
        self.qq_search_generation = self.qq_search_generation.wrapping_add(1);
        self.qq_search_status = QqSearchStatus::Idle;
        self.qq_search_error = None;
        self.qq_search_total = 0;
        self.qq_search_has_next = false;
        self.qq_search_results.clear();
    }

    fn invalidate_wy_search(&mut self) {
        self.search_offset = 0;
        if self.wy_playback_loading {
            self.invalidate_wy_playback_request();
        }
        self.wy_search_generation = self.wy_search_generation.wrapping_add(1);
        self.wy_search_status = WySearchStatus::Idle;
        self.wy_search_error = None;
        self.wy_search_total = 0;
        self.wy_search_has_next = false;
        self.wy_search_results.clear();
    }

    pub fn begin_qq_search(&mut self) -> Option<(u64, String)> {
        if self.search_source_tab != crate::components::SearchSourceTab::Qq {
            return None;
        }
        let query = self.search_query.trim().to_string();
        self.invalidate_qq_search();
        self.qq_search_results.clear();
        if query.is_empty() {
            return None;
        }
        self.qq_search_status = QqSearchStatus::Loading;
        Some((self.qq_search_generation, query))
    }

    pub fn apply_qq_search_result(
        &mut self,
        generation: u64,
        query: &str,
        result: Result<QqSearchResponse, String>,
    ) -> bool {
        if generation != self.qq_search_generation
            || query != self.search_query.trim()
            || self.search_source_tab != crate::components::SearchSourceTab::Qq
        {
            return false;
        }
        match result {
            Ok(response) => {
                self.qq_search_results = response.results;
                // QQ 搜索响应不含 total，只能用本页条数，这里恒置 0。
                self.qq_search_total = 0;
                self.qq_search_has_next = response.has_next;
                self.qq_search_status = QqSearchStatus::Ready;
                self.qq_search_error = None;
            }
            Err(error) => {
                self.qq_search_results.clear();
                self.qq_search_error = Some(error);
                self.qq_search_status = QqSearchStatus::Error;
            }
        }
        true
    }

    pub fn begin_wy_search(&mut self) -> Option<(u64, String)> {
        if self.search_source_tab != crate::components::SearchSourceTab::Wy {
            return None;
        }
        let query = self.search_query.trim().to_string();
        self.invalidate_wy_search();
        self.wy_search_results.clear();
        if query.is_empty() {
            return None;
        }
        self.wy_search_status = WySearchStatus::Loading;
        Some((self.wy_search_generation, query))
    }

    pub fn apply_wy_search_result(
        &mut self,
        generation: u64,
        query: &str,
        result: Result<WySearchResponse, String>,
    ) -> bool {
        if generation != self.wy_search_generation
            || query != self.search_query.trim()
            || self.search_source_tab != crate::components::SearchSourceTab::Wy
        {
            return false;
        }
        match result {
            Ok(response) => {
                self.wy_search_results = response.results;
                self.wy_search_total = response.total as usize;
                self.wy_search_has_next = response.has_next;
                self.wy_search_status = WySearchStatus::Ready;
                self.wy_search_error = None;
            }
            Err(error) => {
                self.wy_search_results.clear();
                self.wy_search_error = Some(error);
                self.wy_search_status = WySearchStatus::Error;
            }
        }
        true
    }

    pub fn append_search_utf16_unit(&mut self, unit: u16) {
        let code = u32::from(unit);
        let character = if (0xD800..=0xDBFF).contains(&unit) {
            self.search_pending_high_surrogate = Some(unit);
            return;
        } else if (0xDC00..=0xDFFF).contains(&unit) {
            let Some(high) = self.search_pending_high_surrogate.take() else {
                return;
            };
            let high = u32::from(high) - 0xD800;
            let low = code - 0xDC00;
            char::from_u32(0x10000 + (high << 10) + low)
        } else {
            self.search_pending_high_surrogate = None;
            char::from_u32(code)
        };

        if let Some(character) = character.filter(|character| !character.is_control()) {
            self.search_query.push(character);
            let query = self.search_query.clone();
            self.search(&query);
        }
    }

    pub fn append_search_clipboard_utf16(&mut self, units: &[u16]) {
        self.search_pending_high_surrogate = None;
        let end = units
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(units.len());
        let pasted = String::from_utf16_lossy(&units[..end]);
        let text: String = pasted
            .chars()
            .filter_map(|character| match character {
                '\r' | '\n' | '\t' => Some(' '),
                character if character.is_control() => None,
                character => Some(character),
            })
            .collect();

        if !text.is_empty() {
            self.search_query.push_str(&text);
            let query = self.search_query.clone();
            self.search(&query);
        }
    }

    pub fn set_search_focused(&mut self, focused: bool) {
        self.search_focused = focused;
        if !focused {
            self.search_pending_high_surrogate = None;
        }
    }

    pub fn backspace_search(&mut self) {
        self.search_pending_high_surrogate = None;
        self.search_query.pop();
        let query = self.search_query.clone();
        self.search(&query);
    }

    pub fn filtered_search_results(&self) -> Vec<AppTrack> {
        let model = crate::components::SearchViewModel::new(
            self.search_query.clone(),
            self.search_source_tab,
            self.search_results.clone(),
        );
        model.filtered_results().into_iter().cloned().collect()
    }

    pub fn search_visible_rows(height: i32) -> usize {
        (height.saturating_sub(80 + 176).max(0) / 48) as usize
    }

    fn search_result_count(&self) -> usize {
        use crate::components::SearchSourceTab;
        match self.search_source_tab {
            SearchSourceTab::Kg => self.kg_search_results.len(),
            SearchSourceTab::Kw => self.kw_search_results.len(),
            SearchSourceTab::Qq => self.qq_search_results.len(),
            SearchSourceTab::Wy => self.wy_search_results.len(),
            _ => self.filtered_search_results().len(),
        }
    }

    pub fn search_offset_for_view(&self, visible_rows: usize) -> usize {
        self.search_offset.min(
            self.search_result_count()
                .saturating_sub(visible_rows.max(1)),
        )
    }

    pub fn scroll_search(&mut self, rows: isize, visible_rows: usize) {
        let current = self.search_offset_for_view(visible_rows);
        self.search_offset = if rows < 0 {
            current.saturating_sub(rows.unsigned_abs())
        } else {
            current.saturating_add(rows as usize)
        };
        self.search_offset = self.search_offset_for_view(visible_rows);
    }

    pub fn search_row_index(&self, y: i32, height: i32) -> Option<usize> {
        let row_y = y.checked_sub(176)?;
        if row_y < 0 || row_y % 48 >= 44 {
            return None;
        }
        let row = (row_y / 48) as usize;
        let visible_rows = Self::search_visible_rows(height);
        if row >= visible_rows {
            return None;
        }
        let index = self
            .search_offset_for_view(visible_rows)
            .saturating_add(row);
        (index < self.search_result_count()).then_some(index)
    }

    pub fn search_empty_state(&self) -> Option<String> {
        if self.search_source_tab == crate::components::SearchSourceTab::Kg {
            if self.search_query.trim().is_empty() {
                return Some("输入关键词搜索酷狗音乐".to_string());
            }
            return match self.kg_search_status {
                KgSearchStatus::Idle => Some("等待酷狗搜索".to_string()),
                KgSearchStatus::Loading => Some("正在搜索酷狗音乐…".to_string()),
                KgSearchStatus::Ready if self.kg_search_results.is_empty() => {
                    Some("没有找到酷狗歌曲".to_string())
                }
                KgSearchStatus::Ready => None,
                KgSearchStatus::Error => self.kg_search_error.clone(),
            };
        }
        if self.search_source_tab == crate::components::SearchSourceTab::Kw {
            if self.search_query.trim().is_empty() {
                return Some("输入关键词搜索酷我音乐".to_string());
            }
            return match self.kw_search_status {
                KwSearchStatus::Idle => Some("等待酷我搜索".to_string()),
                KwSearchStatus::Loading => Some("正在搜索酷我音乐…".to_string()),
                KwSearchStatus::Ready if self.kw_search_results.is_empty() => {
                    Some("没有找到酷我歌曲".to_string())
                }
                KwSearchStatus::Ready => None,
                KwSearchStatus::Error => self.kw_search_error.clone(),
            };
        }
        if self.search_source_tab == crate::components::SearchSourceTab::Qq {
            if self.search_query.trim().is_empty() {
                return Some("输入关键词搜索 QQ 音乐".to_string());
            }
            return match self.qq_search_status {
                QqSearchStatus::Idle => Some("等待 QQ 音乐搜索".to_string()),
                QqSearchStatus::Loading => Some("正在搜索 QQ 音乐…".to_string()),
                QqSearchStatus::Ready if self.qq_search_results.is_empty() => {
                    Some("没有找到 QQ 音乐歌曲".to_string())
                }
                QqSearchStatus::Ready => None,
                QqSearchStatus::Error => self.qq_search_error.clone(),
            };
        }
        if self.search_source_tab == crate::components::SearchSourceTab::Wy {
            if self.search_query.trim().is_empty() {
                return Some("输入关键词搜索网易云音乐".to_string());
            }
            return match self.wy_search_status {
                WySearchStatus::Idle => Some("等待网易云搜索".to_string()),
                WySearchStatus::Loading => Some("正在搜索网易云音乐…".to_string()),
                WySearchStatus::Ready if self.wy_search_results.is_empty() => {
                    Some("没有找到网易云歌曲".to_string())
                }
                WySearchStatus::Ready => None,
                WySearchStatus::Error => self.wy_search_error.clone(),
            };
        }
        if let Some(error) = &self.search_error {
            return Some(error.clone());
        }
        if self.search_query.trim().is_empty() {
            return Some("输入关键词搜索已导入曲目".to_string());
        }
        if self.filtered_search_results().is_empty() {
            let label = match self.search_source_tab {
                crate::components::SearchSourceTab::All => "未找到匹配的已导入曲目",
                _ => "当前来源没有匹配的已导入曲目",
            };
            return Some(label.to_string());
        }
        None
    }

    pub fn play_track(&mut self, track: AppTrack) {
        if let Err(error) = self.play_queue_at(vec![track], 0) {
            self.playback_error = Some(error);
        }
    }

    pub fn toggle_play_pause(&mut self) -> PlaybackStatus {
        let has_remote_track = self.has_remote_track();
        if !has_remote_track {
            let _ = self.synchronize_local_playback();
        }
        let restart_ended_track = self
            .local_playback
            .as_ref()
            .is_some_and(|backend| backend.snapshot().status == NativePlaybackStatus::Ended);
        if restart_ended_track {
            self.gapless_armed_index = None;
        }
        if let Some(backend) = self.local_playback.as_mut() {
            let status = backend.snapshot().status;
            let remote_ended = has_remote_track && status == NativePlaybackStatus::Ended;
            let action = if remote_ended {
                backend.seek(0).and_then(|()| backend.play())
            } else {
                match status {
                    NativePlaybackStatus::Playing => backend.pause(),
                    NativePlaybackStatus::Ended => backend.stop().and_then(|()| backend.play()),
                    NativePlaybackStatus::Paused | NativePlaybackStatus::Idle => backend.play(),
                    NativePlaybackStatus::Error => Err(backend
                        .snapshot()
                        .last_error
                        .unwrap_or_else(|| "音频解码发生错误".to_string())),
                }
            };
            if let Err(error) = action {
                self.playback_error = Some(error);
                self.player_session.pause();
                return PlaybackStatus::Paused;
            }
            let _ = self.synchronize_local_playback();
            if restart_ended_track {
                self.arm_gapless_successor();
            }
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
        let _ = self.synchronize_local_playback();
        self.gapless_armed_index = None;
        if let Some(backend) = self.local_playback.as_mut() {
            if let Err(error) = backend.seek(position_ms) {
                self.playback_error = Some(error);
            }
            let _ = self.synchronize_local_playback();
            self.arm_gapless_successor();
            return self.player_session.snapshot();
        }

        let snap = self.player_session.seek(position_ms);
        self.sync_lyric_position(snap.position_ms);
        snap
    }

    pub fn tick(&mut self, elapsed_ms: u64) -> PlaybackSnapshot {
        if let Some(snapshot) = self.synchronize_local_playback() {
            if snapshot.status == NativePlaybackStatus::Ended
                && self.auto_advance_failure_index != Some(self.queue_index)
            {
                match self.next_track() {
                    Ok(true) => {}
                    Ok(false) => self.auto_advance_failure_index = Some(self.queue_index),
                    Err(_) => {
                        self.auto_advance_failure_index = Some(self.queue_index);
                        drop(self.local_playback.take());
                    }
                }
            }
            self.mini_player.is_playing =
                self.player_session.snapshot().status == PlaybackStatus::Playing;
            self.mini_player.tick_rotation(elapsed_ms);
            return self.player_session.snapshot();
        }

        let mut snap = self.player_session.tick(elapsed_ms);
        if snap.status == PlaybackStatus::Ended
            && self.auto_advance_failure_index != Some(self.queue_index)
        {
            match self.next_track() {
                Ok(true) => snap = self.player_session.snapshot(),
                Ok(false) | Err(_) => self.auto_advance_failure_index = Some(self.queue_index),
            }
        }
        self.sync_lyric_position(snap.position_ms);
        self.mini_player.is_playing = snap.status == PlaybackStatus::Playing;
        self.mini_player.tick_rotation(elapsed_ms);
        snap
    }

    pub fn load_lyrics(&mut self, lrc_text: &str) {
        self.set_lyric_lines(parse_lrc(lrc_text));
    }

    fn set_lyric_lines(&mut self, lines: Vec<LyricLine>) {
        self.lyrics_lines = lines;
        self.sync_lyric_position(self.player_session.snapshot().position_ms);
    }

    fn sync_lyric_position(&mut self, position_ms: u64) {
        self.active_lyric = find_active_line(&self.lyrics_lines, position_ms);
        if let Some(active) = &self.active_lyric {
            self.mini_player.update_lyrics(
                active.text.clone(),
                active.next_text.clone().unwrap_or_default(),
            );
        } else {
            self.mini_player.update_lyrics(String::new(), String::new());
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
        self.invalidate_remote_playback_requests();
        let _ = self.synchronize_local_playback();
        self.gapless_armed_index = None;
        let has_remote_track = self.has_remote_track();
        if let Some(backend) = self.local_playback.as_mut() {
            backend.stop()?;
            if has_remote_track {
                backend.seek(0)?;
            }
        }
        self.player_session.stop();
        self.playback_error = None;
        Ok(())
    }

    pub fn shutdown_playback(&mut self) {
        self.invalidate_remote_playback_requests();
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
        if let Some(backend) = self.local_playback.as_ref() {
            backend.set_equalizer(self.dsp.enabled, self.dsp.bands);
        }
    }

    pub fn set_search_tab(&mut self, tab: crate::components::SearchSourceTab) {
        if self.search_source_tab != tab {
            self.search_offset = 0;
            self.invalidate_kg_search();
            self.invalidate_kw_search();
            self.invalidate_qq_search();
            self.invalidate_wy_search();
        }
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
        self.library_offset = 0;
    }

    pub fn sort_library(&mut self, order: crate::components::LibrarySortOrder) {
        self.library_model.set_sort(order);
        self.library_offset = 0;
    }

    pub fn scroll_library(&mut self, rows: isize, visible_rows: usize) {
        let max_offset = self
            .library_model
            .filtered_tracks()
            .len()
            .saturating_sub(visible_rows.max(1));
        self.library_offset = if rows < 0 {
            self.library_offset.saturating_sub(rows.unsigned_abs())
        } else {
            self.library_offset
                .saturating_add(rows as usize)
                .min(max_offset)
        };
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
        let status = match snapshot.status {
            NativePlaybackStatus::Playing => {
                self.playback_error = None;
                PlaybackStatus::Playing
            }
            NativePlaybackStatus::Paused | NativePlaybackStatus::Idle => PlaybackStatus::Paused,
            NativePlaybackStatus::Ended => PlaybackStatus::Ended,
            NativePlaybackStatus::Error => {
                self.playback_error = snapshot.last_error;
                PlaybackStatus::Paused
            }
        };
        self.player_session
            .synchronize(snapshot.position_ms, snapshot.duration_ms, status);
        self.sync_lyric_position(self.player_session.snapshot().position_ms);
    }

    fn synchronize_local_playback(&mut self) -> Option<NativePlaybackSnapshot> {
        let (snapshot, audible_index) = self.local_playback.as_ref()?.snapshot_with_track_id();
        let mut changed_track = false;
        if let Some(index) = audible_index.filter(|index| *index < self.queue.len()) {
            if index != self.queue_index {
                if let Some(track) = self.queue.get(index).cloned() {
                    self.queue_index = index;
                    self.current_track = Some(track.clone());
                    self.player_session.load(
                        format!("{}:{}", track.source, track.id),
                        snapshot.duration_ms.unwrap_or(track.duration_ms),
                    );
                    self.auto_advance_failure_index = None;
                    self.gapless_armed_index = None;
                    self.set_lyric_lines(load_track_lyrics(&track));
                    changed_track = true;
                }
            }
        }
        self.sync_local_snapshot(snapshot.clone());
        if changed_track {
            self.arm_gapless_successor();
        }
        Some(snapshot)
    }

    fn arm_gapless_successor(&mut self) {
        let Some(next_index) = self.queue_index.checked_add(1) else {
            return;
        };
        if self.gapless_armed_index == Some(next_index) {
            return;
        }
        let Some(path) = self
            .queue
            .get(next_index)
            .and_then(|track| track.file_path.as_deref())
        else {
            return;
        };
        let Some(backend) = self.local_playback.as_mut() else {
            return;
        };
        if !backend.supports_gapless_queue() {
            return;
        }
        self.gapless_armed_index = Some(next_index);
        backend.queue_next(Path::new(path), next_index);
    }
}

fn select_local_lyrics(path: &Path, embedded_lyrics: Option<&str>) -> Vec<LyricLine> {
    let sidecar_path = path.with_extension("lrc");
    if let Ok(lines) = aurora_core::lyrics::parse_lrc_file(&sidecar_path) {
        if !lines.is_empty() {
            return lines;
        }
    }

    embedded_lyrics
        .map(parse_lrc)
        .filter(|lines| !lines.is_empty())
        .unwrap_or_default()
}

fn load_track_lyrics(track: &AppTrack) -> Vec<LyricLine> {
    let Some(path) = track.file_path.as_deref().map(Path::new) else {
        return Vec::new();
    };
    let metadata = aurora_core::metadata::read_audio_tags(path)
        .ok()
        .flatten()
        .unwrap_or_default();
    select_local_lyrics(path, metadata.lyrics.as_deref())
}

fn stable_local_track_id(path: &Path) -> i64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in path.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    (hash & i64::MAX as u64).max(1) as i64
}

fn stable_kg_track_id(id: &str, hash: &str) -> i64 {
    let mut value = 0xcbf29ce484222325u64;
    for byte in id.bytes().chain(hash.bytes()) {
        value ^= u64::from(byte);
        value = value.wrapping_mul(0x100000001b3);
    }
    (value & i64::MAX as u64).max(1) as i64
}

fn stable_kw_track_id(id: &str) -> i64 {
    let mut value = 0xcbf29ce484222325u64;
    for byte in id.bytes() {
        value ^= u64::from(byte);
        value = value.wrapping_mul(0x100000001b3);
    }
    (value & i64::MAX as u64).max(1) as i64
}

fn stable_qq_track_id(id: &str) -> i64 {
    let mut value = 0xcbf29ce484222325u64;
    for byte in "qq".bytes().chain(id.bytes()) {
        value ^= u64::from(byte);
        value = value.wrapping_mul(0x100000001b3);
    }
    (value & i64::MAX as u64).max(1) as i64
}

fn stable_wy_track_id(id: &str) -> i64 {
    let mut value = 0xcbf29ce484222325u64;
    for byte in "wy".bytes().chain(id.bytes()) {
        value ^= u64::from(byte);
        value = value.wrapping_mul(0x100000001b3);
    }
    (value & i64::MAX as u64).max(1) as i64
}

fn wipe_secret_string(value: &mut String) {
    crate::credential_store::wipe_authst(value);
}

fn native_sink_snapshot_to_playback(
    snapshot: aurora_audio::NativeSinkSnapshot,
) -> NativePlaybackSnapshot {
    NativePlaybackSnapshot {
        status: match snapshot.status {
            NativeSinkStatus::Idle => NativePlaybackStatus::Idle,
            NativeSinkStatus::Buffering | NativeSinkStatus::Playing => {
                NativePlaybackStatus::Playing
            }
            NativeSinkStatus::Paused => NativePlaybackStatus::Paused,
            NativeSinkStatus::Ended => NativePlaybackStatus::Ended,
            NativeSinkStatus::Error => NativePlaybackStatus::Error,
        },
        last_error: snapshot.last_error,
        position_ms: snapshot.position_ms,
        duration_ms: snapshot.duration_ms,
        format: snapshot.output_format,
        device_name: snapshot.device_name,
        queued_frames: snapshot.queued_frames,
        dropped_frames: snapshot.dropped_frames,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_audio::PcmFormat;
    use std::sync::{Arc, Mutex};

    struct FakeBackend {
        snapshot: Arc<Mutex<NativePlaybackSnapshot>>,
        audible_track_index: Option<Arc<Mutex<Option<usize>>>>,
        queued_track_indices: Option<Arc<Mutex<Vec<usize>>>>,
    }

    type SnapshotCell = Arc<Mutex<NativePlaybackSnapshot>>;
    type AudibleIndexCell = Arc<Mutex<Option<usize>>>;
    type QueuedIndexCell = Arc<Mutex<Vec<usize>>>;

    impl FakeBackend {
        fn new(duration_ms: u64) -> (Self, SnapshotCell) {
            let snapshot = Arc::new(Mutex::new(NativePlaybackSnapshot {
                status: NativePlaybackStatus::Idle,
                last_error: None,
                position_ms: 0,
                duration_ms: Some(duration_ms),
                format: PcmFormat {
                    sample_rate: 44_100,
                    channels: 2,
                },
                device_name: Some("fake".to_string()),
                queued_frames: 0,
                dropped_frames: 0,
            }));
            (
                Self {
                    snapshot: snapshot.clone(),
                    audible_track_index: None,
                    queued_track_indices: None,
                },
                snapshot,
            )
        }

        fn new_gapless(
            duration_ms: u64,
        ) -> (Self, SnapshotCell, AudibleIndexCell, QueuedIndexCell) {
            let (mut backend, snapshot) = Self::new(duration_ms);
            let audible_track_index = Arc::new(Mutex::new(None));
            let queued_track_indices = Arc::new(Mutex::new(Vec::new()));
            backend.audible_track_index = Some(Arc::clone(&audible_track_index));
            backend.queued_track_indices = Some(Arc::clone(&queued_track_indices));
            (backend, snapshot, audible_track_index, queued_track_indices)
        }
    }

    impl LocalPlaybackBackend for FakeBackend {
        fn play(&mut self) -> Result<(), String> {
            self.snapshot.lock().unwrap().status = NativePlaybackStatus::Playing;
            Ok(())
        }

        fn pause(&mut self) -> Result<(), String> {
            self.snapshot.lock().unwrap().status = NativePlaybackStatus::Paused;
            Ok(())
        }

        fn stop(&mut self) -> Result<(), String> {
            self.snapshot.lock().unwrap().status = NativePlaybackStatus::Idle;
            Ok(())
        }

        fn seek(&mut self, position_ms: u64) -> Result<(), String> {
            self.snapshot.lock().unwrap().position_ms = position_ms;
            Ok(())
        }

        fn snapshot(&self) -> NativePlaybackSnapshot {
            self.snapshot.lock().unwrap().clone()
        }

        fn snapshot_with_track_id(&self) -> (NativePlaybackSnapshot, Option<usize>) {
            let snapshot = self.snapshot();
            let audible_track_index = self
                .audible_track_index
                .as_ref()
                .and_then(|index| *index.lock().unwrap());
            (snapshot, audible_track_index)
        }

        fn supports_gapless_queue(&self) -> bool {
            self.queued_track_indices.is_some()
        }

        fn queue_next(&mut self, _path: &Path, track_index: usize) {
            if let Some(indices) = &self.queued_track_indices {
                indices.lock().unwrap().push(track_index);
            }
        }

        fn set_volume(&self, _volume: f32, _muted: bool) {}
    }

    fn test_track(id: i64, duration_ms: u64) -> AppTrack {
        AppTrack {
            id,
            source: "test".to_string(),
            title: format!("Track {id}"),
            artist: "Test Artist".to_string(),
            album: "Test Album".to_string(),
            duration_ms,
            cover_url: None,
            file_path: None,
        }
    }

    fn test_kg_track(id: &str) -> KgSearchResult {
        KgSearchResult {
            id: id.to_string(),
            hash: format!("{id}-hash"),
            title: format!("KG {id}"),
            artist: "KG Artist".to_string(),
            album: "KG Album".to_string(),
            duration_ms: 180_000,
            quality: "320K".to_string(),
            quality_ids: vec!["320k".to_string(), "128k".to_string()],
        }
    }

    fn test_kw_track(id: &str) -> KwSearchResult {
        KwSearchResult {
            id: id.to_string(),
            title: format!("KW {id}"),
            artist: "KW Artist".to_string(),
            album: "KW Album".to_string(),
            duration_ms: 180_000,
            quality: "无损".to_string(),
            quality_ids: vec!["2000".to_string(), "320".to_string()],
        }
    }

    fn test_qq_track(id: &str) -> QqSearchResult {
        QqSearchResult {
            id: id.to_string(),
            title: format!("QQ {id}"),
            artist: "QQ Artist".to_string(),
            album: "QQ Album".to_string(),
            album_mid: format!("{id}-album"),
            cover: "https://example.invalid/qq.jpg".to_string(),
            media_mid: format!("{id}-media"),
            duration_ms: 200_000,
            quality: "SQ".to_string(),
            quality_ids: vec!["sq".to_string()],
            size_new: vec![0],
            mvid: None,
        }
    }

    fn test_wy_track(id: &str) -> WySearchResult {
        WySearchResult {
            id: id.to_string(),
            title: format!("WY {id}"),
            artist: "WY Artist".to_string(),
            album: "WY Album".to_string(),
            album_id: format!("{id}-album"),
            cover: "https://example.invalid/wy.jpg".to_string(),
            duration_ms: 210_000,
            quality: "无损".to_string(),
            quality_ids: vec!["sq".to_string()],
        }
    }

    #[test]
    fn rust_ui_native_timeline_adopts_late_duration_and_preserves_transport() {
        let (backend, snapshot) = FakeBackend::new(0);
        snapshot.lock().unwrap().duration_ms = None;
        let mut state = AppState::new();
        state
            .start_local_playback(test_track(93, 0), Box::new(backend))
            .unwrap();
        {
            let mut backend = snapshot.lock().unwrap();
            backend.position_ms = 4_500;
            backend.duration_ms = Some(90_000);
        }
        let playing = state.tick(100);
        assert_eq!(playing.duration_ms, 90_000);
        assert_eq!(playing.position_ms, 4_500);
        assert_eq!(playing.status, PlaybackStatus::Playing);
        assert_eq!(playing.track_id.as_deref(), Some("test:93"));
        {
            let mut backend = snapshot.lock().unwrap();
            backend.status = NativePlaybackStatus::Paused;
            backend.position_ms = 9_000;
            backend.duration_ms = Some(100_000);
        }
        let paused = state.tick(100);
        assert_eq!(paused.duration_ms, 100_000);
        assert_eq!(paused.position_ms, 9_000);
        assert_eq!(paused.status, PlaybackStatus::Paused);
        {
            let mut backend = snapshot.lock().unwrap();
            backend.status = NativePlaybackStatus::Ended;
            backend.position_ms = 100_000;
        }
        let ended = state.tick(100);
        assert_eq!(ended.position_ms, 100_000);
        assert_eq!(ended.status, PlaybackStatus::Ended);
    }

    #[test]
    fn rust_ui_native_timeline_does_not_restart_at_stale_or_actual_duration() {
        let (backend, snapshot) = FakeBackend::new(180_000);
        let mut state = AppState::new();
        state
            .start_local_playback(test_track(94, 180_000), Box::new(backend))
            .unwrap();
        for position in [180_000, 240_000] {
            {
                let mut backend = snapshot.lock().unwrap();
                backend.position_ms = position;
                backend.duration_ms = Some(240_000);
            }
            let actual = state.tick(100);
            assert_eq!(actual.position_ms, position);
            assert_eq!(actual.duration_ms, 240_000);
            assert_eq!(actual.status, PlaybackStatus::Playing);
        }
        snapshot.lock().unwrap().duration_ms = Some(0);
        assert_eq!(state.tick(100).duration_ms, 240_000);
    }

    #[test]
    fn rust_ui_search_scroll_reaches_every_source_and_maps_clicks() {
        use crate::components::SearchSourceTab;
        for tab in [
            SearchSourceTab::All,
            SearchSourceTab::Local,
            SearchSourceTab::Kg,
            SearchSourceTab::Kw,
            SearchSourceTab::Qq,
            SearchSourceTab::Wy,
        ] {
            let mut state = AppState::new();
            state.set_search_tab(tab);
            state.search_results = (0..30)
                .map(|id| {
                    let mut track = test_track(id, 1_000);
                    track.source = "local".to_string();
                    track
                })
                .collect();
            state.kg_search_results = (0..30).map(|id| test_kg_track(&id.to_string())).collect();
            state.kw_search_results = (0..30).map(|id| test_kw_track(&id.to_string())).collect();
            state.qq_search_results = (0..30).map(|id| test_qq_track(&id.to_string())).collect();
            state.wy_search_results = (0..30).map(|id| test_wy_track(&id.to_string())).collect();
            let visible = AppState::search_visible_rows(660);
            assert_eq!(visible, 8);
            state.scroll_search(isize::MAX, visible);
            assert_eq!(state.search_offset, 22, "{tab:?}");
            assert_eq!(state.search_row_index(176, 660), Some(22), "{tab:?}");
            assert_eq!(
                state.search_row_index(176 + 7 * 48, 660),
                Some(29),
                "{tab:?}"
            );
            assert_eq!(state.search_row_index(175, 660), None);
            assert_eq!(state.search_row_index(176 + 44, 660), None);
            assert_eq!(state.search_row_index(176 + 8 * 48, 660), None);
            state.scroll_search(isize::MIN, visible);
            assert_eq!(state.search_offset, 0);
        }
    }

    #[test]
    fn rust_ui_search_scroll_resets_and_clamps_after_resize_or_result_changes() {
        let mut state = AppState::new();
        state.search_results = (0..30).map(|id| test_track(id, 1_000)).collect();
        state.scroll_search(isize::MAX, AppState::search_visible_rows(660));
        assert_eq!(state.search_offset, 22);
        state.scroll_search(0, AppState::search_visible_rows(1000));
        assert_eq!(state.search_offset, 15);
        state.scroll_search(isize::MAX, AppState::search_visible_rows(480));
        assert_eq!(state.search_offset, 26);
        assert_eq!(state.search_row_index(176 + 3 * 48, 480), Some(29));
        assert_eq!(state.search_row_index(176 + 4 * 48, 480), None);
        assert_eq!(AppState::search_visible_rows(200), 0);
        assert_eq!(state.search_row_index(176, 200), None);
        state.search_results.truncate(2);
        assert_eq!(state.search_row_index(176, 660), Some(0));
        assert_eq!(state.search_row_index(224, 660), Some(1));
        assert_eq!(state.search_row_index(272, 660), None);
        state.search("changed query");
        assert_eq!(state.search_offset, 0);
        state.search_offset = 25;
        state.set_search_tab(crate::components::SearchSourceTab::Kg);
        assert_eq!(state.search_offset, 0);
        state.search_offset = 25;
        state.search_query = "refresh".to_string();
        state.begin_kg_search();
        assert_eq!(state.search_offset, 0);
    }

    #[test]
    fn local_index_search_filters_sources_and_reports_empty_and_error_states() {
        let mut state = AppState::with_in_memory_library();
        let library = state.library.as_ref().expect("library initialized").clone();
        {
            let library = library.lock().expect("library lock");
            library
                .upsert_song(
                    &SongRecord::from_json(
                        r#"{"id":1,"type":"local","title":"晴天","artist":"周杰伦","album":"叶惠美","path":"C:\\Music\\晴天.flac"}"#,
                    )
                    .expect("local song record"),
                )
                .expect("insert local song");
            library
                .upsert_song(
                    &SongRecord::from_json(
                        r#"{"id":2,"type":"qq","title":"稻香","artist":"周杰伦","album":"魔杰座"}"#,
                    )
                    .expect("provider song record"),
                )
                .expect("insert cached provider song");
        }

        for unit in "周杰伦".encode_utf16() {
            state.append_search_utf16_unit(unit);
        }
        assert_eq!(state.search_query, "周杰伦");
        assert_eq!(state.filtered_search_results().len(), 2);

        state.set_search_tab(crate::components::SearchSourceTab::Local);
        let local_results = state.filtered_search_results();
        assert_eq!(local_results.len(), 1);
        assert_eq!(local_results[0].source, "local");

        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        let provider_results = state.filtered_search_results();
        assert_eq!(provider_results.len(), 1);
        assert_eq!(provider_results[0].source, "qq");

        // 回到本地来源：QQ / 网易云标签有自己的搜索空态文案，不再走导入曲目文案。
        state.set_search_tab(crate::components::SearchSourceTab::Local);
        state.search("没有这首歌");
        assert!(state.search_results.is_empty());
        assert_eq!(
            state.search_empty_state().as_deref(),
            Some("当前来源没有匹配的已导入曲目")
        );

        library
            .lock()
            .expect("library lock")
            .connection()
            .execute_batch("DROP TABLE song_search")
            .expect("remove search index to exercise database error state");
        state.search("周杰伦");
        assert!(state.search_results.is_empty());
        assert!(state
            .search_empty_state()
            .as_deref()
            .is_some_and(|message| message.starts_with("本地搜索失败：")));

        state.search("  ");
        assert!(state.search_results.is_empty());
        assert_eq!(
            state.search_empty_state().as_deref(),
            Some("输入关键词搜索已导入曲目")
        );
    }

    #[test]
    fn kg_search_results_are_separate_and_stale_responses_are_ignored() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Kg);
        state.search("旧关键词");
        let (old_generation, old_query) = state.begin_kg_search().expect("old query request");

        state.search("新关键词");
        let (generation, query) = state.begin_kg_search().expect("new query request");
        let old_response = KgSearchResponse {
            results: vec![KgSearchResult {
                id: "old".to_string(),
                hash: "old-hash".to_string(),
                title: "过期结果".to_string(),
                artist: "歌手".to_string(),
                album: "专辑".to_string(),
                duration_ms: 180_000,
                quality: "标准".to_string(),
                quality_ids: vec!["128k".to_string()],
            }],
            page: 0,
            size: 30,
            total: 1,
            has_next: false,
        };
        assert!(!state.apply_kg_search_result(old_generation, &old_query, Ok(old_response)));
        assert!(state.kg_search_results.is_empty());

        let response = KgSearchResponse {
            results: vec![KgSearchResult {
                id: "new".to_string(),
                hash: "new-hash".to_string(),
                title: "新结果".to_string(),
                artist: "歌手".to_string(),
                album: "专辑".to_string(),
                duration_ms: 181_000,
                quality: "高品".to_string(),
                quality_ids: vec!["320k".to_string(), "128k".to_string()],
            }],
            page: 0,
            size: 30,
            total: 41,
            has_next: true,
        };
        assert!(state.apply_kg_search_result(generation, &query, Ok(response)));
        assert_eq!(state.kg_search_results[0].id, "new");
        assert_eq!(state.kg_search_total, 41);
        assert!(state.kg_search_has_next);
        assert!(state.filtered_search_results().is_empty());
        assert_eq!(state.search_empty_state(), None);
    }

    #[test]
    fn kw_search_results_are_separate_and_stale_responses_are_ignored() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Kw);
        state.search("旧关键词");
        let (old_generation, old_query) = state.begin_kw_search().expect("old KW request");

        state.search("新关键词");
        let (generation, query) = state.begin_kw_search().expect("new KW request");
        let old_response = KwSearchResponse {
            results: vec![KwSearchResult {
                id: "123".to_string(),
                title: "过期结果".to_string(),
                artist: "歌手".to_string(),
                album: "专辑".to_string(),
                duration_ms: 180_000,
                quality: "标准".to_string(),
                quality_ids: vec!["128k".to_string()],
            }],
            page: 0,
            size: 30,
            total: 1,
            has_next: false,
        };
        assert!(!state.apply_kw_search_result(old_generation, &old_query, Ok(old_response)));
        assert!(state.kw_search_results.is_empty());
        assert_eq!(state.kw_search_status, KwSearchStatus::Loading);

        let response = KwSearchResponse {
            results: vec![KwSearchResult {
                id: "456".to_string(),
                title: "新结果".to_string(),
                artist: "歌手".to_string(),
                album: "专辑".to_string(),
                duration_ms: 181_000,
                quality: "无损音质 FLAC".to_string(),
                quality_ids: vec!["flac".to_string(), "320k".to_string()],
            }],
            page: 0,
            size: 30,
            total: 41,
            has_next: true,
        };
        assert!(state.apply_kw_search_result(generation, &query, Ok(response)));
        assert_eq!(state.kw_search_results[0].id, "456");
        assert_eq!(state.kw_search_total, 41);
        assert!(state.kw_search_has_next);
        assert_eq!(state.search_empty_state(), None);
        assert!(state.filtered_search_results().is_empty());

        state.set_search_tab(crate::components::SearchSourceTab::Kg);
        assert!(!state.apply_kw_search_result(generation, &query, Err("旧标签结果".to_string())));
        assert!(state.kw_search_results.is_empty());
    }

    #[test]
    fn kw_search_errors_are_shown_in_the_provider_tab() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Kw);
        state.search("查询");
        let (generation, query) = state.begin_kw_search().expect("KW request");
        assert!(state.apply_kw_search_result(
            generation,
            &query,
            Err("酷我搜索结果暂不可用，请稍后重试".to_string())
        ));
        assert_eq!(
            state.search_empty_state().as_deref(),
            Some("酷我搜索结果暂不可用，请稍后重试")
        );
        assert_eq!(state.kw_search_status, KwSearchStatus::Error);
    }

    #[test]
    fn qq_search_discards_stale_responses_and_accepts_the_current_generation() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        state.search("旧关键词");
        let (old_generation, old_query) = state.begin_qq_search().expect("old QQ request");

        state.search("新关键词");
        let (generation, query) = state.begin_qq_search().expect("new QQ request");
        let old_response = QqSearchResponse {
            results: vec![test_qq_track("old")],
            page: 0,
            size: 30,
            has_next: false,
        };
        assert!(!state.apply_qq_search_result(old_generation, &old_query, Ok(old_response)));
        assert!(state.qq_search_results.is_empty());
        assert_eq!(state.qq_search_status, QqSearchStatus::Loading);

        let mismatched_query = QqSearchResponse {
            results: vec![test_qq_track("query-guard")],
            page: 0,
            size: 30,
            has_next: false,
        };
        assert!(!state.apply_qq_search_result(generation, "别的关键词", Ok(mismatched_query)));
        assert!(state.qq_search_results.is_empty());

        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        // 切标签会顺带作废代次；这里把代次对齐，只留标签守卫能把这次响应挡回去。
        state.qq_search_generation = generation;
        let mismatched_tab = QqSearchResponse {
            results: vec![test_qq_track("tab-guard")],
            page: 0,
            size: 30,
            has_next: false,
        };
        assert!(!state.apply_qq_search_result(generation, &query, Ok(mismatched_tab)));
        assert!(state.qq_search_results.is_empty());

        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        state.search("新关键词");
        let (generation, query) = state
            .begin_qq_search()
            .expect("QQ request after tab round trip");
        let response = QqSearchResponse {
            results: vec![test_qq_track("new")],
            page: 0,
            size: 30,
            has_next: true,
        };
        assert!(state.apply_qq_search_result(generation, &query, Ok(response)));
        assert_eq!(state.qq_search_results[0].id, "new");
        assert!(state.qq_search_has_next);
        assert_eq!(state.qq_search_status, QqSearchStatus::Ready);
        assert!(state.qq_search_error.is_none());
        assert_eq!(state.search_empty_state(), None);
    }

    #[test]
    fn begin_qq_search_clears_previous_results_before_loading() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        state.qq_search_results.push(test_qq_track("stale"));
        state.search("   ");
        assert!(state.begin_qq_search().is_none());
        assert!(state.qq_search_results.is_empty());
        assert_eq!(state.qq_search_status, QqSearchStatus::Idle);
    }

    #[test]
    fn qq_search_errors_are_shown_in_the_provider_tab() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        state.search("查询");
        let (generation, query) = state.begin_qq_search().expect("QQ request");
        assert!(state.apply_qq_search_result(
            generation,
            &query,
            Err("QQ 音乐搜索结果暂不可用，请稍后重试".to_string())
        ));
        assert_eq!(state.qq_search_status, QqSearchStatus::Error);
        assert!(state.qq_search_results.is_empty());
        assert_eq!(
            state.search_empty_state().as_deref(),
            Some("QQ 音乐搜索结果暂不可用，请稍后重试")
        );
    }

    #[test]
    fn wy_search_discards_stale_responses_and_accepts_the_current_generation() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        state.search("旧关键词");
        let (old_generation, old_query) = state.begin_wy_search().expect("old WY request");

        state.search("新关键词");
        let (generation, query) = state.begin_wy_search().expect("new WY request");
        let old_response = WySearchResponse {
            results: vec![test_wy_track("old")],
            page: 0,
            size: 30,
            total: 1,
            has_next: false,
        };
        assert!(!state.apply_wy_search_result(old_generation, &old_query, Ok(old_response)));
        assert!(state.wy_search_results.is_empty());
        assert_eq!(state.wy_search_status, WySearchStatus::Loading);

        let mismatched_query = WySearchResponse {
            results: vec![test_wy_track("query-guard")],
            page: 0,
            size: 30,
            total: 1,
            has_next: false,
        };
        assert!(!state.apply_wy_search_result(generation, "别的关键词", Ok(mismatched_query)));
        assert!(state.wy_search_results.is_empty());

        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        // 切标签会顺带作废代次；这里把代次对齐，只留标签守卫能把这次响应挡回去。
        state.wy_search_generation = generation;
        let mismatched_tab = WySearchResponse {
            results: vec![test_wy_track("tab-guard")],
            page: 0,
            size: 30,
            total: 1,
            has_next: false,
        };
        assert!(!state.apply_wy_search_result(generation, &query, Ok(mismatched_tab)));
        assert!(state.wy_search_results.is_empty());

        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        state.search("新关键词");
        let (generation, query) = state
            .begin_wy_search()
            .expect("WY request after tab round trip");
        let response = WySearchResponse {
            results: vec![test_wy_track("new")],
            page: 0,
            size: 30,
            total: 4127,
            has_next: true,
        };
        assert!(state.apply_wy_search_result(generation, &query, Ok(response)));
        assert_eq!(state.wy_search_results[0].id, "new");
        assert_eq!(state.wy_search_total, 4127);
        assert!(state.wy_search_has_next);
        assert_eq!(state.wy_search_status, WySearchStatus::Ready);
        assert!(state.wy_search_error.is_none());
        assert_eq!(state.search_empty_state(), None);
    }

    #[test]
    fn begin_wy_search_clears_previous_results_before_loading() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        state.wy_search_results.push(test_wy_track("stale"));
        state.wy_search_total = 9;
        state.search("   ");
        assert!(state.begin_wy_search().is_none());
        assert!(state.wy_search_results.is_empty());
        assert_eq!(state.wy_search_total, 0);
        assert_eq!(state.wy_search_status, WySearchStatus::Idle);
    }

    #[test]
    fn wy_search_errors_are_shown_in_the_provider_tab() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        state.search("查询");
        let (generation, query) = state.begin_wy_search().expect("WY request");
        assert!(state.apply_wy_search_result(
            generation,
            &query,
            Err("网易云搜索结果暂不可用，请稍后重试".to_string())
        ));
        assert_eq!(state.wy_search_status, WySearchStatus::Error);
        assert!(state.wy_search_results.is_empty());
        assert_eq!(
            state.search_empty_state().as_deref(),
            Some("网易云搜索结果暂不可用，请稍后重试")
        );
    }

    #[test]
    fn switching_search_tab_clears_pending_qq_and_wy_searches() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        state.search("关键词");
        let (generation, query) = state.begin_qq_search().expect("QQ request");
        state.apply_qq_search_result(
            generation,
            &query,
            Ok(QqSearchResponse {
                results: vec![test_qq_track("qq")],
                page: 0,
                size: 30,
                has_next: false,
            }),
        );
        assert_eq!(state.qq_search_status, QqSearchStatus::Ready);

        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        assert!(state.qq_search_results.is_empty());
        assert_eq!(state.qq_search_status, QqSearchStatus::Idle);
        assert_eq!(state.qq_search_error, None);

        state.search("关键词");
        let (generation, query) = state.begin_wy_search().expect("WY request");
        state.apply_wy_search_result(
            generation,
            &query,
            Ok(WySearchResponse {
                results: vec![test_wy_track("wy")],
                page: 0,
                size: 30,
                total: 3,
                has_next: false,
            }),
        );
        assert_eq!(state.wy_search_status, WySearchStatus::Ready);

        state.set_search_tab(crate::components::SearchSourceTab::Kg);
        assert!(state.wy_search_results.is_empty());
        assert_eq!(state.wy_search_total, 0);
        assert_eq!(state.wy_search_status, WySearchStatus::Idle);
    }

    #[test]
    fn kw_playback_uses_provider_results_and_cancels_stale_intent() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Kw);
        state.kw_search_results.push(test_kw_track("12345"));

        let (generation, track, cancel) = state.begin_kw_playback(0).unwrap();
        assert_eq!(track.id, "12345");
        assert!(state.kw_playback_loading);
        assert!(state.queue.is_empty());

        state.search("new result set");
        assert!(cancel.load(Ordering::Acquire));
        assert!(!state.finish_kw_playback(generation, &track.id, Err("stale".to_string())));
        assert!(!state.kw_playback_loading);
        assert!(state.kw_playback_error.is_none());
    }

    #[test]
    fn changing_search_after_kw_playback_starts_keeps_the_active_stream() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Kw);
        state.kw_search_results.push(test_kw_track("12345"));
        let (_, _, cancel) = state.begin_kw_playback(0).unwrap();

        state.kw_playback_loading = false;
        state.current_kw_track = Some(test_kw_track("12345"));
        state.search("different search");

        assert!(!cancel.load(Ordering::Acquire));
        assert_eq!(state.current_kw_track.as_ref().unwrap().id, "12345");
    }

    #[test]
    fn kw_playback_rejects_non_numeric_ids_and_missing_quality() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Kw);
        let mut track = test_kw_track("not-numeric");
        track.quality_ids.clear();
        state.kw_search_results.push(track);

        assert!(state.begin_kw_playback(0).is_none());
        assert!(!state.kw_playback_loading);
        assert!(state
            .kw_playback_error
            .as_deref()
            .unwrap()
            .contains("数字 ID"));
    }

    #[test]
    fn qq_playback_cancels_previous_intent_and_rejects_stale_completion() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        state.qq_search_results = vec![test_qq_track("0039MnYb0qxYhV")];

        let (old_generation, _, old_cancel) = state.begin_qq_playback(0).unwrap();
        let (generation, track, cancel) = state.begin_qq_playback(0).unwrap();
        assert!(old_cancel.load(Ordering::Acquire));
        assert!(!cancel.load(Ordering::Acquire));
        assert_ne!(old_generation, generation);
        assert!(!state.finish_qq_playback(
            old_generation,
            "0039MnYb0qxYhV",
            Err("stale".to_string())
        ));
        assert!(state.qq_playback_loading);

        assert!(state.finish_qq_playback(generation, &track.id, Err("解析失败".to_string())));
        assert!(!state.qq_playback_loading);
        assert!(cancel.load(Ordering::Acquire));
        assert!(state.qq_playback_cancel.is_none());
        assert_eq!(state.qq_playback_error.as_deref(), Some("解析失败"));
        assert_eq!(state.playback_error.as_deref(), Some("解析失败"));
    }

    #[test]
    fn qq_playback_rejects_malformed_ids_and_missing_quality() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        let mut track = test_qq_track("bad mid!");
        track.quality_ids.clear();
        state.qq_search_results.push(track);

        assert!(state.begin_qq_playback(0).is_none());
        assert!(!state.qq_playback_loading);
        assert!(state
            .qq_playback_error
            .as_deref()
            .unwrap()
            .contains("播放标识"));

        state.qq_playback_error = None;
        state.qq_search_results = vec![test_qq_track("0039MnYb0qxYhV")];
        assert!(state.qq_playback_error.is_none());
        let mut track = state.qq_search_results[0].clone();
        track.quality_ids.clear();
        state.qq_search_results = vec![track];
        assert!(state.begin_qq_playback(0).is_none());
        assert!(state
            .qq_playback_error
            .as_deref()
            .is_some_and(|error| error.contains("播放音质")));
    }

    #[test]
    fn wy_playback_cancels_previous_intent_and_rejects_stale_completion() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        state.wy_search_results = vec![test_wy_track("1901371647")];

        let (old_generation, _, old_cancel) = state.begin_wy_playback(0).unwrap();
        let (generation, track, cancel) = state.begin_wy_playback(0).unwrap();
        assert!(old_cancel.load(Ordering::Acquire));
        assert!(!cancel.load(Ordering::Acquire));
        assert_ne!(old_generation, generation);
        assert!(!state.finish_wy_playback(old_generation, "1901371647", Err("stale".to_string())));
        assert!(state.wy_playback_loading);

        assert!(state.finish_wy_playback(generation, &track.id, Err("解析失败".to_string())));
        assert!(!state.wy_playback_loading);
        assert!(cancel.load(Ordering::Acquire));
        assert!(state.wy_playback_cancel.is_none());
        assert_eq!(state.wy_playback_error.as_deref(), Some("解析失败"));
        assert_eq!(state.playback_error.as_deref(), Some("解析失败"));
    }

    #[test]
    fn wy_playback_rejects_non_numeric_ids_and_missing_quality() {
        let mut state = AppState::new();
        state.set_search_tab(crate::components::SearchSourceTab::Wy);
        let mut track = test_wy_track("not-numeric");
        track.quality_ids.clear();
        state.wy_search_results.push(track);

        assert!(state.begin_wy_playback(0).is_none());
        assert!(!state.wy_playback_loading);
        assert!(state
            .wy_playback_error
            .as_deref()
            .unwrap()
            .contains("数字 ID"));
    }

    #[test]
    fn qq_and_wy_tracks_are_protected_from_local_queue_navigation() {
        for remote in ["qq", "wy"] {
            let mut state = AppState::new();
            state.queue = vec![test_track(1, 1_000)];
            state.queue_index = 0;
            if remote == "qq" {
                state.current_qq_track = Some(test_qq_track("0039MnYb0qxYhV"));
            } else {
                state.current_wy_track = Some(test_wy_track("1901371647"));
            }

            assert!(!state.next_track().unwrap());
            assert!(!state.previous_track().unwrap());
            assert_eq!(
                state.play_queue_index(0).unwrap_err(),
                "在线曲目不属于本地播放队列"
            );
            state.stop_playback().unwrap();
        }
    }

    #[test]
    fn starting_a_remote_source_drops_the_previous_remote_track_and_queue() {
        let mut state = AppState::new();
        state.queue = vec![test_track(1, 1_000)];
        state.queue_index = 0;
        state.current_track = Some(test_track(1, 1_000));
        state.current_wy_track = Some(test_wy_track("1901371647"));
        state.qq_search_results = vec![test_qq_track("0039MnYb0qxYhV")];

        let (generation, _, cancel) = state.begin_qq_playback(0).unwrap();
        assert!(state.current_wy_track.is_none());
        assert!(state.current_track.is_none());
        assert!(state.queue.is_empty());
        assert_eq!(state.queue_index, 0);

        assert!(state.finish_qq_playback(generation, "0039MnYb0qxYhV", Err("放弃".to_string())));
        assert!(cancel.load(Ordering::Acquire));
        assert!(!state.qq_playback_loading);
    }

    #[test]
    fn qq_and_wy_track_ids_do_not_collide_with_kuwo() {
        let id = "1901371647";
        let kw = stable_kw_track_id(id);
        let wy = stable_wy_track_id(id);
        let qq = stable_qq_track_id(id);
        assert_ne!(kw, wy);
        assert_ne!(kw, qq);
        assert_ne!(wy, qq);
        assert!(kw > 0 && wy > 0 && qq > 0);
    }

    #[test]
    fn authst_input_is_cleared_when_validation_starts() {
        let mut state = AppState::new();
        for unit in "  KUNYIN-SECRET-123  ".encode_utf16() {
            state.append_authst_utf16_unit(unit);
        }

        let candidate = state
            .begin_authst_validation()
            .expect("credential submitted");
        assert_eq!(candidate, "KUNYIN-SECRET-123");
        assert!(state.authst_input.is_empty());
        assert!(state.authst_validating);

        state.finish_authst_validation(Ok(()));
        assert!(state.authst_configured);
        assert!(!state.authst_validating);
        assert_eq!(state.authst_status.as_deref(), Some("卡密已验证并加密保存"));
    }

    #[test]
    fn authst_backspace_and_clipboard_scrub_removed_buffers() {
        let mut state = AppState::new();
        let mut clipboard = "secret✓".encode_utf16().collect::<Vec<_>>();
        state.append_authst_clipboard_utf16(&mut clipboard);
        assert_eq!(state.authst_input, "secret✓");
        assert!(clipboard.iter().all(|unit| *unit == 0));

        let input_len = state.authst_input.len();
        let input_ptr = state.authst_input.as_mut_ptr();
        state.backspace_authst();
        assert_eq!(state.authst_input, "secret");
        let removed = unsafe { std::slice::from_raw_parts(input_ptr.add(input_len - 3), 3) };
        assert_eq!(removed, &[0, 0, 0]);
    }

    #[test]
    fn kg_playback_cancels_previous_intent_and_rejects_stale_completion() {
        let mut state = AppState::new();
        state.kg_search_results = vec![test_kg_track("one")];

        let (old_generation, _, old_cancel) = state.begin_kg_playback(0).unwrap();
        let (generation, track, cancel) = state.begin_kg_playback(0).unwrap();
        assert!(old_cancel.load(Ordering::Acquire));
        assert!(!cancel.load(Ordering::Acquire));
        assert_ne!(old_generation, generation);
        assert!(!state.finish_kg_playback(old_generation, "one", Err("stale".to_string())));
        assert!(state.kg_playback_loading);

        assert!(state.finish_kg_playback(generation, &track.id, Err("解析失败".to_string())));
        assert!(!state.kg_playback_loading);
        assert!(cancel.load(Ordering::Acquire));
        assert!(state.kg_playback_cancel.is_none());
        assert_eq!(state.kg_playback_error.as_deref(), Some("解析失败"));
        assert_eq!(state.playback_error.as_deref(), Some("解析失败"));
    }

    #[test]
    fn kg_playback_requires_hash_and_quality_before_starting() {
        let mut state = AppState::new();
        let mut track = test_kg_track("empty");
        track.hash.clear();
        track.quality_ids.clear();
        state.kg_search_results.push(track);

        assert!(state.begin_kg_playback(0).is_none());
        assert!(!state.kg_playback_loading);
        assert!(state.kg_playback_error.is_some());
    }

    #[test]
    fn remote_backend_snapshot_mapping_and_previous_replay_are_consistent() {
        let snapshot = native_sink_snapshot_to_playback(aurora_audio::NativeSinkSnapshot {
            sink_id: "kg-test".to_string(),
            status: NativeSinkStatus::Buffering,
            position_ms: 2_500,
            duration_ms: Some(180_000),
            source_format: None,
            output_format: PcmFormat {
                sample_rate: 48_000,
                channels: 2,
            },
            queued_frames: 128,
            consumed_frames: 96,
            dropped_frames: 3,
            device_name: Some("virtual".to_string()),
            dsp: aurora_audio::DspPipelineSnapshot {
                format: PcmFormat {
                    sample_rate: 48_000,
                    channels: 2,
                },
                config: DspPipelineConfig::default(),
                eq_active: false,
                current_gain_linear: 1.0,
                replay_gain_linear: 1.0,
                peak_level: 0.0,
            },
            underflow_count: 0,
            is_virtual: true,
            is_exclusive: false,
            audible_track_id: None,
            next_armed: false,
            transition: None,
            limited_peak_db: None,
            transitions_completed: 0,
            transitions_cancelled: 0,
            mix_active: false,
            last_error: None,
        });
        assert_eq!(snapshot.status, NativePlaybackStatus::Playing);
        assert_eq!(snapshot.position_ms, 2_500);
        assert_eq!(snapshot.duration_ms, Some(180_000));
        assert_eq!(snapshot.format.sample_rate, 48_000);

        let mut state = AppState::new();
        state.current_kg_track = Some(test_kg_track("remote"));
        state.player_session.load("kg:remote", 180_000);
        let (backend, backend_snapshot) = FakeBackend::new(180_000);
        backend_snapshot.lock().unwrap().position_ms = 4_500;
        backend_snapshot.lock().unwrap().status = NativePlaybackStatus::Playing;
        state.local_playback = Some(Box::new(backend));

        assert!(state.previous_track().unwrap());
        assert!(state.queue.is_empty());
        assert_eq!(
            state
                .local_playback
                .as_ref()
                .unwrap()
                .snapshot()
                .position_ms,
            0
        );
        assert_eq!(
            state.local_playback.as_ref().unwrap().snapshot().status,
            NativePlaybackStatus::Playing
        );
    }

    #[test]
    fn search_input_combines_surrogate_pairs_and_backspaces_one_codepoint() {
        let mut state = AppState::with_in_memory_library();
        for unit in "晴🙂".encode_utf16() {
            state.append_search_utf16_unit(unit);
        }
        assert_eq!(state.search_query, "晴🙂");

        state.backspace_search();
        assert_eq!(state.search_query, "晴");
        state.backspace_search();
        assert_eq!(state.search_query, "");
    }

    #[test]
    fn search_paste_decodes_unicode_filters_controls_and_stops_at_nul() {
        let mut state = AppState::with_in_memory_library();
        for unit in "晴天".encode_utf16() {
            state.append_search_utf16_unit(unit);
        }

        state.append_search_clipboard_utf16(
            " 🌤\r\n夜曲\t\0忽略"
                .encode_utf16()
                .collect::<Vec<_>>()
                .as_slice(),
        );

        assert_eq!(state.search_query, "晴天 🌤  夜曲 ");
        assert!(state.search_query.contains('🌤'));

        let mut malformed = AppState::with_in_memory_library();
        malformed.append_search_clipboard_utf16(&[0xD800, b'x' as u16]);
        assert_eq!(malformed.search_query, "�x");

        let previous_query = malformed.search_query.clone();
        malformed.append_search_clipboard_utf16(&[0, b'y' as u16]);
        assert_eq!(malformed.search_query, previous_query);
    }

    #[test]
    fn search_without_initialized_library_is_visible_as_error() {
        let mut state = AppState::new();
        state.search("晴天");

        assert_eq!(state.search_results.len(), 0);
        assert_eq!(
            state.search_empty_state().as_deref(),
            Some("本地曲库尚未初始化")
        );
    }

    #[test]
    fn queue_navigation_and_previous_replay_are_deterministic() {
        let queue = vec![
            test_track(1, 10_000),
            test_track(2, 10_000),
            test_track(3, 10_000),
        ];
        let mut state = AppState::new();
        state
            .play_queue_at(queue, 1)
            .expect("queue item should play");
        assert_eq!(state.queue_index, 1);
        assert_eq!(state.current_track.as_ref().unwrap().id, 2);

        assert!(state.previous_track().expect("previous should play"));
        assert_eq!(state.queue_index, 0);

        state
            .play_queue_at(state.queue.clone(), 1)
            .expect("queue item should play");
        state.seek_to(4_000);
        assert!(state
            .previous_track()
            .expect("previous should replay current"));
        assert_eq!(state.queue_index, 1);
        assert_eq!(state.snapshot().position_ms, 0);

        assert!(state.next_track().expect("next should play"));
        assert_eq!(state.queue_index, 2);
        assert!(!state.next_track().expect("last item should be a no-op"));
    }

    #[test]
    fn simulated_end_advances_once_to_next_queue_item() {
        let queue = vec![test_track(11, 1_000), test_track(12, 2_000)];
        let mut state = AppState::new();
        state
            .play_queue_at(queue, 0)
            .expect("first queue item should play");
        state.tick(1_000);
        assert_eq!(state.queue_index, 1);
        assert_eq!(state.current_track.as_ref().unwrap().id, 12);
        assert_eq!(state.snapshot().status, PlaybackStatus::Playing);
    }

    #[test]
    fn fake_local_end_advances_without_audio_device() {
        let queue = vec![test_track(21, 1_000), test_track(22, 2_000)];
        let (backend, snapshot) = FakeBackend::new(1_000);
        let mut state = AppState::new();
        state
            .start_local_playback_in_queue(queue, 0, Box::new(backend))
            .expect("fake backend should start");
        snapshot.lock().unwrap().status = NativePlaybackStatus::Ended;
        state.tick(0);
        assert_eq!(state.queue_index, 1);
        assert_eq!(state.current_track.as_ref().unwrap().id, 22);
        assert_eq!(state.snapshot().status, PlaybackStatus::Playing);
    }

    #[test]
    fn gapless_consumed_boundary_updates_queue_identity_and_rearms_once() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock should be after Unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "kunyin-gapless-state-test-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("create gapless fixture directory");
        let mut queue = vec![
            test_track(31, 1_000),
            test_track(31, 1_000),
            test_track(33, 1_000),
        ];
        for (index, track) in queue.iter_mut().enumerate() {
            let path = root.join(format!("track-{index}.wav"));
            std::fs::write(&path, b"fixture").expect("create gapless path fixture");
            track.source = "local".to_string();
            track.title = format!("Track {index}");
            track.file_path = Some(path.to_string_lossy().into_owned());
        }
        let (backend, snapshot, audible_index, queued_indices) = FakeBackend::new_gapless(1_000);
        let mut state = AppState::new();
        state
            .start_local_playback_in_queue(queue, 0, Box::new(backend))
            .expect("gapless fake backend should start");
        assert_eq!(*queued_indices.lock().unwrap(), vec![1]);

        *audible_index.lock().unwrap() = Some(1);
        {
            let mut current = snapshot.lock().unwrap();
            current.position_ms = 245;
            current.status = NativePlaybackStatus::Playing;
        }
        let audible = state.tick(0);
        assert_eq!(state.queue_index, 1);
        assert_eq!(state.current_track.as_ref().unwrap().title, "Track 1");
        assert_eq!(audible.track_id.as_deref(), Some("local:31"));
        assert_eq!(audible.position_ms, 245);
        assert_eq!(*queued_indices.lock().unwrap(), vec![1, 2]);

        state.seek_to(500);
        assert_eq!(state.queue_index, 1);
        assert_eq!(state.snapshot().position_ms, 500);
        assert_eq!(*queued_indices.lock().unwrap(), vec![1, 2, 2]);

        std::fs::remove_dir_all(root).expect("remove gapless path fixtures");
    }

    #[test]
    fn directory_scan_import_is_idempotent_and_keeps_parse_fallbacks() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock should be after Unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "kunyin-app-scan-test-{}-{unique}",
            std::process::id()
        ));
        let database_root = std::env::temp_dir().join(format!(
            "kunyin-app-scan-db-{}-{unique}",
            std::process::id()
        ));
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).expect("create nested music directory");
        std::fs::create_dir_all(&database_root).expect("create database directory");
        std::fs::write(nested.join("歌手 - 测试曲目.wav"), b"invalid audio header")
            .expect("write unreadable audio fixture");
        std::fs::write(root.join("readme.txt"), b"not audio").expect("write non-audio file");

        let database_path = database_root.join("library.sqlite3");
        let mut state = AppState::with_library_path(&database_path).expect("open test library");
        let scan = aurora_core::scan::scan_dir(&root).expect("scan temporary directory");
        let summary = state
            .import_scanned_directory(scan)
            .expect("persist scanned tracks");
        assert_eq!(summary.tracks, 1);
        assert_eq!(summary.skipped_non_audio, 1);
        assert_eq!(summary.parse_failed, 1);

        state.navigate_to(AppRoute::Library);
        assert_eq!(state.library_model.tracks.len(), 1);
        assert_eq!(state.library_model.tracks[0].title, "测试曲目");
        assert_eq!(state.library_model.tracks[0].artist, "歌手");

        let rescanned = aurora_core::scan::scan_dir(&root).expect("rescan temporary directory");
        state
            .import_scanned_directory(rescanned)
            .expect("repeat import should upsert by stable path id");
        state.navigate_to(AppRoute::Library);
        assert_eq!(state.library_model.tracks.len(), 1);

        drop(state);
        let mut reopened =
            AppState::with_library_path(&database_path).expect("reopen test library after scan");
        reopened.navigate_to(AppRoute::Library);
        assert_eq!(reopened.library_model.tracks.len(), 1);
        assert_eq!(reopened.library_model.tracks[0].title, "测试曲目");

        std::fs::remove_dir_all(root).expect("remove temporary scan directory");
        drop(reopened);
        std::fs::remove_dir_all(database_root).expect("remove temporary database directory");
    }

    #[test]
    fn library_scroll_offset_clamps_and_resets_for_filter_changes() {
        let mut state = AppState::new();
        let tracks = (0..12)
            .map(|id| AppTrack {
                id,
                source: "local".to_string(),
                title: format!("Track {id}"),
                artist: "Artist".to_string(),
                album: "Album".to_string(),
                duration_ms: 60_000,
                cover_url: None,
                file_path: None,
            })
            .collect();
        state.library_model.replace_tracks(tracks);

        state.scroll_library(100, 4);
        assert_eq!(state.library_offset, 8);
        state.scroll_library(-3, 4);
        assert_eq!(state.library_offset, 5);
        state.set_library_search("missing");
        assert_eq!(state.library_offset, 0);
        state.scroll_library(-3, 4);
        assert_eq!(state.library_offset, 0);
    }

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

        let active = state
            .active_lyric
            .as_ref()
            .expect("active lyric must exist at 6s");
        assert_eq!(active.text, "第一句主歌");
        assert_eq!(active.index, 1);
        assert_eq!(state.mini_player.current_lyric, "第一句主歌");
    }

    #[test]
    fn local_lyrics_prefer_nonempty_sidecar_over_embedded_tags() {
        let root = temporary_lyrics_directory("sidecar-precedence");
        let audio_path = root.join("track.flac");
        std::fs::write(root.join("track.lrc"), "[00:01.00]侧车歌词").expect("write sidecar lyrics");

        let lines = select_local_lyrics(&audio_path, Some("[00:01.00]内嵌歌词"));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "侧车歌词");

        std::fs::remove_dir_all(root).expect("remove temporary lyrics directory");
    }

    #[test]
    fn local_lyrics_fall_back_to_embedded_tags_when_sidecar_is_missing_or_empty() {
        let root = temporary_lyrics_directory("embedded-fallback");
        let audio_path = root.join("track.flac");
        let embedded = "[00:02.00]内嵌歌词";

        let missing_sidecar = select_local_lyrics(&audio_path, Some(embedded));
        assert_eq!(missing_sidecar.len(), 1);
        assert_eq!(missing_sidecar[0].text, "内嵌歌词");

        std::fs::write(root.join("track.lrc"), "metadata without timed lines")
            .expect("write empty sidecar");
        let empty_sidecar = select_local_lyrics(&audio_path, Some(embedded));
        assert_eq!(empty_sidecar.len(), 1);
        assert_eq!(empty_sidecar[0].text, "内嵌歌词");

        std::fs::remove_dir_all(root).expect("remove temporary lyrics directory");
    }

    #[test]
    fn switching_to_track_without_lyrics_clears_mini_player_text() {
        let mut state = AppState::new();
        state.load_lyrics("[00:00.00]上一首歌词\n[00:05.00]下一句");
        assert_eq!(state.mini_player.current_lyric, "上一首歌词");

        state
            .play_queue_at(vec![test_track(91, 10_000)], 0)
            .expect("simulated track should start without an audio device");

        assert!(state.lyrics_lines.is_empty());
        assert!(state.active_lyric.is_none());
        assert!(state.mini_player.current_lyric.is_empty());
        assert!(state.mini_player.next_lyric.is_empty());
    }

    fn temporary_lyrics_directory(label: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock should be after Unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "kunyin-app-lyrics-{label}-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("create temporary lyrics directory");
        root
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
        assert_eq!(
            state.search_source_tab,
            crate::components::SearchSourceTab::All
        );
        state.set_search_tab(crate::components::SearchSourceTab::Qq);
        assert_eq!(
            state.search_source_tab,
            crate::components::SearchSourceTab::Qq
        );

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
        assert_eq!(
            state.library_model.current_tab,
            crate::components::LibraryCategoryTab::Tracks
        );
        state.switch_library_tab(crate::components::LibraryCategoryTab::Albums);
        assert_eq!(
            state.library_model.current_tab,
            crate::components::LibraryCategoryTab::Albums
        );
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
