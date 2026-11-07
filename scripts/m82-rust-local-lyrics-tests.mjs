import fs from 'node:fs'
import path from 'node:path'

const root = process.env.M82_FIXTURE_ROOT ? path.resolve(process.env.M82_FIXTURE_ROOT) : process.cwd()
const state = fs.readFileSync(path.join(root, 'crates/aurora-app/src/state.rs'), 'utf8')
const window = fs.readFileSync(path.join(root, 'crates/aurora-app/src/window.rs'), 'utf8')
const lyricView = fs.readFileSync(path.join(root, 'crates/aurora-app/src/components/lyric_view.rs'), 'utf8')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const selectLyrics = between(state, 'fn select_local_lyrics(', 'fn load_track_lyrics(')
const loadTrackLyrics = between(state, 'fn load_track_lyrics(', 'fn stable_local_track_id(')
const openLocalFile = between(state, 'pub fn open_local_file(', 'pub fn import_scanned_directory(')
const localQueueStart = between(
  state,
  'fn start_local_playback_in_queue(',
  'fn start_local_playback_in_queue_with_lyrics(',
)
const queuePlay = between(state, 'pub fn play_queue_at(', 'fn start_simulated_playback_in_queue(')
const queueAdvance = between(state, 'fn play_queue_index(', 'pub fn next_track(')
const setLyricLines = between(state, 'fn set_lyric_lines(', 'fn sync_lyric_position(')
const lyricRoute = between(window, 'AppRoute::Lyrics => {', 'AppRoute::Discover => {')
const playbackTimer = between(window, 'WM_TIMER => {', 'WM_APP_DIRECTORY_SCAN_COMPLETE => {')

let pass = 0
let fail = 0

function check(name, condition) {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}`)
  }
}

check(
  'same-stem LRC sidecar is parsed before embedded lyrics',
  selectLyrics.includes('path.with_extension("lrc")') &&
    selectLyrics.includes('parse_lrc_file(&sidecar_path)') &&
    selectLyrics.includes('if !lines.is_empty()') &&
    selectLyrics.includes('.map(parse_lrc)'),
)
check(
  'selected local files pass embedded tags and resolved lyrics into playback state',
  openLocalFile.includes('metadata.lyrics.as_deref()') &&
    openLocalFile.includes('select_local_lyrics(&path,') &&
    openLocalFile.includes('start_local_playback_in_queue_with_lyrics('),
)
check(
  'ordinary local queue playback resolves lyrics from track path and tags',
  loadTrackLyrics.includes('track.file_path') &&
    loadTrackLyrics.includes('read_audio_tags(path)') &&
    localQueueStart.includes('load_track_lyrics(track)') &&
    localQueueStart.includes('start_local_playback_in_queue_with_lyrics('),
)
check(
  'selected and automatically advanced local tracks use the lyrics resolver',
  queuePlay.includes('load_track_lyrics(&track)') &&
    queuePlay.includes('start_local_playback_in_queue_with_lyrics(') &&
    queueAdvance.includes('load_track_lyrics(&track)') &&
    queueAdvance.includes('start_local_playback_in_queue_with_lyrics('),
)
check(
  'empty lyric state clears active line and mini-player text',
  setLyricLines.includes('self.lyrics_lines = lines') &&
    setLyricLines.includes('self.sync_lyric_position(') &&
    state.includes('self.mini_player.update_lyrics(String::new(), String::new())'),
)
check(
  'Lyrics route passes its model-provided empty-state message to DrawTextW',
  lyricRoute.includes('app_ref.state.lyrics_lines.clone()') &&
    lyricRoute.includes('model.empty_state_message()') &&
    lyricRoute.includes('to_wide(message).as_ptr()') &&
    lyricRoute.includes('DrawTextW('),
)
check(
  'Lyrics route draws the actual lyric text from its viewport',
  lyricRoute.includes('model.build_viewport(cur_pos, 7)') &&
    lyricRoute.includes('to_wide(&item.text).as_ptr()') &&
    lyricRoute.includes('DrawTextW('),
)
check(
  'Lyrics route no longer substitutes demo lyrics',
  lyricRoute.length > 0 &&
    !lyricRoute.includes('default_lrc') &&
    !lyricRoute.includes('[00:00.00]') &&
    !lyricRoute.includes('纯原生无损音频引擎'),
)
check(
  'desktop lyric timer refreshes an empty frame when no line is active',
  playbackTimer.includes('active.map(|line| line.text.as_str()).unwrap_or_default()') &&
    // 正则而非子串：既容忍 rustfmt 在调用处换行，也不会被 refresh_desktop_lyric_v2 蒙混。
    /refresh_desktop_lyric\s*\(/.test(playbackTimer),
)
check(
  'lyric view empty-state helper is covered for empty and nonempty lines',
  lyricView.includes('pub fn empty_state_message(&self)') &&
    lyricView.includes('lyric_view_shows_empty_state_only_without_lyrics') &&
    lyricView.includes('Some("未找到本地歌词")'),
)
check(
  'Rust tests cover sidecar priority, embedded fallback, and switching to a silent track',
  state.includes('local_lyrics_prefer_nonempty_sidecar_over_embedded_tags') &&
    state.includes('local_lyrics_fall_back_to_embedded_tags_when_sidecar_is_missing_or_empty') &&
    state.includes('switching_to_track_without_lyrics_clears_mini_player_text'),
)

console.log(`M82 Rust local lyrics: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
