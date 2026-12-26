//! List bridge merge/diff planning (pure port of the list-mutation logic in
//! src/main/modules/sync/listBridge.ts).
//!
//! The planner receives a snapshot of playlists, song rows and the incoming
//! payload/action, simulates the exact legacy `store.*Direct` semantics in
//! memory, and returns the ordered primitive store operations for TypeScript
//! to execute. Storage IDs, remote-id assignments and key ordering all mirror
//! `song-storage.ts` and `src/common/types/music.ts`.

use std::collections::HashMap;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::codec::{song_from_json_value, song_to_json_value};
use super::js::{
    is_js_space, js_to_number, js_to_string, js_trim, js_truthy, map_with, member, number_to_value,
    object_value,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PidRef {
    Real(i64),
    New(usize),
}

impl PidRef {
    fn to_value(self) -> Value {
        match self {
            PidRef::Real(id) => Value::Number(id.into()),
            PidRef::New(index) => Value::String(format!("@{index}")),
        }
    }

    fn is_positive(self) -> bool {
        !matches!(self, PidRef::Real(id) if id <= 0)
    }
}

#[derive(Clone)]
struct SimPlaylist {
    id: PidRef,
    name: String,
    is_system: bool,
    remote_source: Option<String>,
    remote_id: Option<String>,
}

#[derive(Clone)]
struct SimMember {
    song_id: f64,
    source: String,
    added_at: f64,
    position: f64,
}

#[derive(Clone)]
struct SimSong {
    item: Value,
}

struct SimStore {
    playlists: Vec<SimPlaylist>,
    members: HashMap<String, Vec<SimMember>>,
    songs: HashMap<(String, String), SimSong>,
    ops: Vec<Value>,
    new_counter: usize,
}

fn pid_key(pid: PidRef) -> String {
    match pid {
        PidRef::Real(id) => format!("p:{id}"),
        PidRef::New(index) => format!("n:{index}"),
    }
}

fn zero_id_kg_hash(item: &Value) -> Option<String> {
    let kind = member(item, "type").and_then(Value::as_str)?;
    let id = member(item, "id").and_then(Value::as_f64)?;
    if kind != "kg" || id != 0.0 {
        return None;
    }
    let hash = member(item, "hash").and_then(Value::as_str)?;
    let trimmed = js_trim(hash).to_lowercase();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn is_digits_only(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

pub fn storage_id_value(item: &Value) -> Value {
    let hash = zero_id_kg_hash(item);
    let qishui_id: String = match (
        member(item, "type").and_then(Value::as_str),
        member(item, "trackId").and_then(Value::as_str),
    ) {
        (Some("qs"), Some(track)) => js_trim(track).to_owned(),
        _ => String::new(),
    };
    if hash.is_none() && !is_digits_only(&qishui_id) {
        return member(item, "id").cloned().unwrap_or(Value::Null);
    }
    let seed = hash.unwrap_or(qishui_id);
    let digest = Sha256::digest(seed.as_bytes());
    let u48 = u64::from_be_bytes([
        0, 0, digest[0], digest[1], digest[2], digest[3], digest[4], digest[5],
    ]);
    let magnitude = (u48 as f64) * 16.0 + f64::from(digest[6] >> 4);
    number_to_value(-(4_503_599_627_370_496.0) - magnitude)
}

fn storage_id_num(item: &Value) -> f64 {
    storage_id_value(item).as_f64().unwrap_or(0.0)
}

fn item_type(item: &Value) -> String {
    member(item, "type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn get_music_item_key(item: &Value) -> String {
    let kind = item_type(item);
    if kind == "qs" {
        if let Some(track) = member(item, "trackId").and_then(Value::as_str) {
            if !track.is_empty() {
                return format!("qs_{track}");
            }
        }
    }
    if kind == "kg" {
        if let Some(hash) = member(item, "hash").and_then(Value::as_str) {
            if !hash.is_empty() {
                return format!("kg_{hash}");
            }
        }
        if let Some(dl) = member(item, "lyricDownloadId").and_then(Value::as_str) {
            if !dl.is_empty() {
                return format!("kg_lyric_{dl}");
            }
        }
    }
    let id_text = js_to_string(member(item, "id").unwrap_or(&Value::Null));
    format!("{kind}_{id_text}")
}

fn sync_song_key(item: &Value) -> String {
    match zero_id_kg_hash(item) {
        Some(hash) => format!("kg_{hash}"),
        None => get_music_item_key(item),
    }
}

fn is_lx_syncable(play: &SimPlaylist) -> bool {
    !play.is_system
        && match play.remote_source.as_deref() {
            None => true,
            Some("lx") => true,
            Some(_) => false,
        }
}

fn playlist_from_value(value: &Value) -> SimPlaylist {
    let num_id = member(value, "id").and_then(Value::as_f64).unwrap_or(0.0) as i64;
    let remote_id = member(value, "remoteId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    SimPlaylist {
        id: PidRef::Real(num_id),
        name: member(value, "name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        is_system: member(value, "isSystem")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        remote_source: member(value, "remoteSource")
            .and_then(Value::as_str)
            .map(str::to_owned),
        remote_id,
    }
}

impl SimStore {
    fn new(input: &Value) -> Self {
        let mut playlists = Vec::new();
        if let Some(list) = member(input, "playlists").and_then(Value::as_array) {
            for item in list {
                playlists.push(playlist_from_value(item));
            }
        }
        let mut members = HashMap::new();
        let mut songs = HashMap::new();
        if let Some(map) = member(input, "songsRaw").and_then(Value::as_object) {
            for (pid_text, rows) in map {
                let pid_num: i64 = pid_text.parse().unwrap_or(0);
                let mut list = Vec::new();
                if let Some(arr) = rows.as_array() {
                    for row in arr {
                        let song_json = member(row, "songJson")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let Ok(item) = serde_json::from_str::<Value>(song_json) else {
                            continue;
                        };
                        if !item.is_object() {
                            continue;
                        }
                        let song_id = storage_id_num(&item);
                        let source = item_type(&item);
                        let added_at = member(row, "addedAt")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0);
                        let position = member(row, "position")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0);
                        // queryPlaylistSongsRaw joins songs; INSERT OR REPLACE updates song_json
                        songs.insert(
                            (format!("{song_id}"), source.clone()),
                            SimSong { item: item.clone() },
                        );
                        // If two rows share song_id+source the last wins in songs table.
                        if let Some(existing) = list
                            .iter_mut()
                            .find(|m: &&mut SimMember| m.song_id == song_id && m.source == source)
                        {
                            existing.added_at = added_at;
                            existing.position = position;
                            continue;
                        }
                        list.push(SimMember {
                            song_id,
                            source,
                            added_at,
                            position,
                        });
                    }
                }
                members.insert(format!("p:{pid_num}"), list);
            }
        }
        Self {
            playlists,
            members,
            songs,
            ops: Vec::new(),
            new_counter: 0,
        }
    }

    fn members_of(&self, pid: PidRef) -> Vec<SimMember> {
        self.members.get(&pid_key(pid)).cloned().unwrap_or_default()
    }

    fn rows_for(&self, pid: PidRef) -> Vec<(SimMember, Value)> {
        let mut list = self.members_of(pid);
        // queryPlaylistSongsRaw ORDER BY position ASC (stable insertion order otherwise)
        list.sort_by(|a, b| {
            a.position
                .partial_cmp(&b.position)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        list.into_iter()
            .map(|m| {
                let key = (format!("{}", m.song_id), m.source.clone());
                let item = self
                    .songs
                    .get(&key)
                    .map(|s| s.item.clone())
                    .unwrap_or(Value::Null);
                (m, item)
            })
            .collect()
    }

    fn playlist_songs(&self, pid: PidRef) -> Vec<Value> {
        // queryPlaylistSongs ORDER BY position ASC, song_id ASC, source ASC
        let mut list = self.rows_for(pid);
        list.sort_by(|a, b| {
            a.0.position
                .partial_cmp(&b.0.position)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    a.0.song_id
                        .partial_cmp(&b.0.song_id)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| a.0.source.cmp(&b.0.source))
        });
        list.into_iter().map(|(_, item)| item).collect()
    }

    fn create_playlist(&mut self, name: &str, created_at: f64) -> PidRef {
        let index = self.new_counter;
        self.new_counter += 1;
        let handle = PidRef::New(index);
        self.ops.push(object_value(vec![
            ("op", Value::String("createPlaylist".into())),
            ("ref", Value::String(format!("@{index}"))),
            ("name", Value::String(name.to_owned())),
            ("createdAt", number_to_value(created_at)),
        ]));
        self.playlists.push(SimPlaylist {
            id: handle,
            name: name.to_owned(),
            is_system: false,
            remote_source: None,
            remote_id: None,
        });
        self.members.insert(pid_key(handle), Vec::new());
        handle
    }

    fn set_remote_id(&mut self, pid: PidRef, source: &str, remote_id: &str) {
        self.ops.push(object_value(vec![
            ("op", Value::String("setRemoteId".into())),
            ("playlist", pid.to_value()),
            ("remoteSource", Value::String(source.to_owned())),
            ("remoteId", Value::String(remote_id.to_owned())),
        ]));
        for play in self.playlists.iter_mut().filter(|p| p.id == pid) {
            play.remote_source = Some(source.to_owned());
            play.remote_id = Some(remote_id.to_owned());
        }
    }

    fn rename_playlist(&mut self, pid: PidRef, name: &str) {
        self.ops.push(object_value(vec![
            ("op", Value::String("renamePlaylist".into())),
            ("playlist", pid.to_value()),
            ("newName", Value::String(name.to_owned())),
        ]));
        for play in self
            .playlists
            .iter_mut()
            .filter(|p| p.id == pid && !p.is_system)
        {
            play.name = name.to_owned();
        }
    }

    fn delete_playlist(&mut self, pid: PidRef) {
        self.ops.push(object_value(vec![
            ("op", Value::String("deletePlaylist".into())),
            ("playlist", pid.to_value()),
        ]));
        let mut keep = Vec::new();
        for play in self.playlists.drain(..) {
            if play.id == pid && !play.is_system {
                self.members.remove(&pid_key(pid));
                continue;
            }
            keep.push(play);
        }
        self.playlists = keep;
    }

    fn upsert_song(&mut self, item: &Value, json_text: &str) {
        let _ = json_text;
        let id = storage_id_num(item);
        let source = item_type(item);
        self.songs
            .insert((format!("{id}"), source), SimSong { item: item.clone() });
    }

    fn add_to_playlist(&mut self, pid: PidRef, item: &Value, added_at: f64, position: f64) {
        self.upsert_song(item, "");
        let json_text = serde_json::to_string(item).unwrap_or_else(|_| "{}".into());
        self.ops.push(object_value(vec![
            ("op", Value::String("addSong".into())),
            ("playlist", pid.to_value()),
            ("songJson", Value::String(json_text)),
            ("addedAt", number_to_value(added_at)),
            ("position", number_to_value(position.trunc())),
        ]));
        let song_id = storage_id_num(item);
        let source = item_type(item);
        let rows = self.members.entry(pid_key(pid)).or_default();
        if !rows
            .iter()
            .any(|m| m.song_id == song_id && m.source == source)
        {
            rows.push(SimMember {
                song_id,
                source,
                added_at,
                position: position.trunc(),
            });
        }
    }

    fn append_song(&mut self, pid: PidRef, item: &Value, added_at: f64) {
        // JS appendSongDirect reads MAX(position)+1 on playlist_songs then delegates.
        let max_pos = self.members_of(pid).iter().map(|m| m.position).fold(
            None::<f64>,
            |acc: Option<f64>, p| {
                Some(match acc {
                    Some(v) if v >= p => v,
                    _ => p,
                })
            },
        );
        let next_pos = max_pos.map_or(0.0, |p| p + 1.0);
        self.upsert_song(item, "");
        let json_text = serde_json::to_string(item).unwrap_or_else(|_| "{}".into());
        self.ops.push(object_value(vec![
            ("op", Value::String("appendSong".into())),
            ("playlist", pid.to_value()),
            ("songJson", Value::String(json_text)),
            ("addedAt", number_to_value(added_at)),
        ]));
        let song_id = storage_id_num(item);
        let source = item_type(item);
        let rows = self.members.entry(pid_key(pid)).or_default();
        if !rows
            .iter()
            .any(|m| m.song_id == song_id && m.source == source)
        {
            rows.push(SimMember {
                song_id,
                source,
                added_at,
                position: next_pos,
            });
        }
    }

    fn remove_from_playlist(&mut self, pid: PidRef, song_id: f64, source: &str) {
        self.ops.push(object_value(vec![
            ("op", Value::String("removeSong".into())),
            ("playlist", pid.to_value()),
            ("songId", number_to_value(song_id)),
            ("source", Value::String(source.to_owned())),
        ]));
        if let Some(rows) = self.members.get_mut(&pid_key(pid)) {
            rows.retain(|m| !(m.song_id == song_id && m.source == source));
        }
    }

    fn clear_playlist(&mut self, pid: PidRef) {
        self.ops.push(object_value(vec![
            ("op", Value::String("clearPlaylist".into())),
            ("playlist", pid.to_value()),
        ]));
        self.members.insert(pid_key(pid), Vec::new());
    }

    fn move_song(&mut self, pid: PidRef, song_id: f64, source: &str, target_pos: f64) {
        let normalized = if target_pos.is_finite() {
            target_pos
        } else if target_pos.is_sign_positive() {
            9_007_199_254_740_991.0
        } else {
            0.0
        };
        self.ops.push(object_value(vec![
            ("op", Value::String("moveSong".into())),
            ("playlist", pid.to_value()),
            ("songId", number_to_value(song_id)),
            ("source", Value::String(source.to_owned())),
            ("targetPos", number_to_value(normalized)),
        ]));
        let mut rows = self.members_of(pid);
        rows.sort_by(|a, b| {
            a.position
                .partial_cmp(&b.position)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let Some(index) = rows
            .iter()
            .position(|m| m.song_id == song_id && m.source == source)
        else {
            return;
        };
        let entry = rows.remove(index);
        let insert_at = normalized.max(0.0).min(rows.len() as f64) as usize;
        rows.insert(insert_at.min(rows.len()), entry);
        for (idx, m) in rows.iter_mut().enumerate() {
            m.position = idx as f64;
        }
        self.members.insert(pid_key(pid), rows);
    }

    fn reorder_playlist(&mut self, pid: PidRef, order: &[(f64, String)]) {
        let ordered_json: Vec<Value> = order
            .iter()
            .map(|(id, source)| {
                object_value(vec![
                    ("id", number_to_value(*id)),
                    ("source", Value::String(source.clone())),
                ])
            })
            .collect();
        self.ops.push(object_value(vec![
            ("op", Value::String("reorderPlaylist".into())),
            ("playlist", pid.to_value()),
            ("ordered", Value::Array(ordered_json)),
        ]));
        let mut entries = self.members_of(pid);
        entries.sort_by(|a, b| {
            a.position
                .partial_cmp(&b.position)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut result: Vec<SimMember> = Vec::new();
        let mut used = vec![false; entries.len()];
        for (id, source) in order {
            if let Some((idx, _)) = entries
                .iter()
                .enumerate()
                .find(|(i, m)| !used[*i] && m.song_id == *id && &m.source == source)
            {
                used[idx] = true;
                result.push(entries[idx].clone());
            }
        }
        for (idx, entry) in entries.iter().enumerate() {
            if !used[idx] {
                result.push(entry.clone());
            }
        }
        for (idx, m) in result.iter_mut().enumerate() {
            m.position = idx as f64;
        }
        self.members.insert(pid_key(pid), result);
    }

    fn shift_positions(&mut self, pid: PidRef, delta: f64) {
        self.ops.push(object_value(vec![
            ("op", Value::String("shiftPositions".into())),
            ("playlist", pid.to_value()),
            ("delta", number_to_value(delta.trunc())),
        ]));
        if delta == 0.0 {
            return;
        }
        if let Some(rows) = self.members.get_mut(&pid_key(pid)) {
            for m in rows.iter_mut() {
                m.position += delta.trunc();
            }
        }
    }

    fn replace_playlist(
        &mut self,
        pid: PidRef,
        lx_songs: &[Value],
        remove_missing: bool,
        now: f64,
    ) {
        let mut existing: Vec<(String, Value)> = Vec::new();
        for (_, item) in self.rows_for(pid) {
            if !item.is_object() {
                continue;
            }
            let key = sync_song_key(&item);
            if let Some(slot) = existing.iter_mut().find(|(k, _)| k == &key) {
                slot.1 = item;
            } else {
                existing.push((key, item));
            }
        }

        let mut pos = 0_i64;
        let mut seen: Vec<String> = Vec::new();
        let mut order: Vec<(f64, String)> = Vec::new();
        for el in lx_songs {
            if !el.is_object() && !el.is_array() {
                continue;
            }
            let Some(item) = song_from_json_value(el) else {
                continue;
            };
            let key = sync_song_key(&item);
            if seen.contains(&key) {
                continue;
            }
            seen.push(key.clone());
            if let Some(idx) = existing.iter().position(|(k, _)| k == &key) {
                existing.remove(idx);
            } else {
                self.add_to_playlist(pid, &item, now + pos as f64, pos as f64);
            }
            order.push((storage_id_num(&item), item_type(&item)));
            pos += 1;
        }

        if remove_missing && !existing.is_empty() {
            for (_, item) in &existing {
                let song = song_to_json_value(item);
                if member(&song, "id").is_none() || member(&song, "source").is_none() {
                    continue;
                }
                self.remove_from_playlist(pid, storage_id_num(item), &item_type(item));
            }
        }
        self.reorder_playlist(pid, &order);
    }

    fn lx_id_map(&self, pid: PidRef) -> Vec<(String, Value)> {
        let mut map: Vec<(String, Value)> = Vec::new();
        for item in self.playlist_songs(pid) {
            let lx_id = member(&song_to_json_value(&item), "id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(id) = lx_id {
                if let Some(slot) = map.iter_mut().find(|(k, _)| k == &id) {
                    slot.1 = item;
                } else {
                    map.push((id, item));
                }
            }
        }
        map
    }

    fn current_position(&self, pid: PidRef, song_id: f64, source: &str) -> f64 {
        for (member_row, item) in self.rows_for(pid) {
            if member_row.song_id == song_id && member_row.source == source && !item.is_null() {
                return member_row.position;
            }
        }
        -1.0
    }
}

fn pick_list_id(data: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        let value = member(data, key);
        if let Some(v) = value {
            if v.is_string() || v.is_number() {
                let s = js_to_string(v);
                if s.chars().any(|c| !is_js_space(c)) {
                    return Some(s);
                }
            }
        }
    }
    None
}

fn resolve_playlist_id(store: &SimStore, list_id: &str, trial_pid: f64, fav_pid: f64) -> PidRef {
    if list_id == "default" {
        return if trial_pid > 0.0 {
            PidRef::Real(trial_pid as i64)
        } else {
            PidRef::Real(0)
        };
    }
    if list_id == "love" {
        return if fav_pid > 0.0 {
            PidRef::Real(fav_pid as i64)
        } else {
            PidRef::Real(0)
        };
    }
    for play in &store.playlists {
        if play.remote_source.as_deref() == Some("lx")
            && play.remote_id.as_deref() == Some(list_id)
            && !play.is_system
        {
            return play.id;
        }
    }
    PidRef::Real(0)
}

fn resolve_from_data(store: &SimStore, data: &Value, trial_pid: f64, fav_pid: f64) -> PidRef {
    match pick_list_id(data, &["id", "listId"]) {
        Some(raw) => resolve_playlist_id(store, &raw, trial_pid, fav_pid),
        None => PidRef::Real(0),
    }
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn on_music_add(store: &mut SimStore, data: &Value, now: f64, trial_pid: f64, fav_pid: f64) {
    let pid = resolve_from_data(store, data, trial_pid, fav_pid);
    if !pid.is_positive() {
        return;
    }
    let empty = Vec::new();
    let musics = member(data, "musicInfos")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let loc = member(data, "addMusicLocationType")
        .and_then(Value::as_str)
        .unwrap_or("bottom");
    let items: Vec<Value> = musics.iter().filter_map(song_from_json_value).collect();
    if loc == "top" {
        store.shift_positions(pid, items.len() as f64);
        for (idx, item) in items.iter().enumerate() {
            store.add_to_playlist(pid, item, now + idx as f64, idx as f64);
        }
    } else {
        for (idx, item) in items.iter().enumerate() {
            store.append_song(pid, item, now + idx as f64);
        }
    }
}

fn on_music_remove(store: &mut SimStore, data: &Value, trial_pid: f64, fav_pid: f64) {
    let pid = resolve_from_data(store, data, trial_pid, fav_pid);
    if !pid.is_positive() {
        return;
    }
    let empty = Vec::new();
    let ids = match member(data, "ids").and_then(Value::as_array) {
        Some(arr) => arr.as_slice(),
        None => member(data, "musicInfos")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&empty),
    };
    let id_to_local = store.lx_id_map(pid);
    for el in ids {
        let Some(lx_id) = el.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some((_, item)) = id_to_local.iter().find(|(k, _)| k == lx_id) {
            store.remove_from_playlist(pid, storage_id_num(item), &item_type(item));
        }
    }
}

fn on_music_overwrite(store: &mut SimStore, data: &Value, now: f64, trial_pid: f64, fav_pid: f64) {
    let pid = resolve_from_data(store, data, trial_pid, fav_pid);
    if !pid.is_positive() {
        return;
    }
    let empty = Vec::new();
    let musics = member(data, "musicInfos")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    store.clear_playlist(pid);
    for (idx, el) in musics.iter().enumerate() {
        if let Some(item) = song_from_json_value(el) {
            store.add_to_playlist(pid, &item, now + idx as f64, idx as f64);
        }
    }
}

fn on_music_clear(store: &mut SimStore, data: &Value, trial_pid: f64, fav_pid: f64) {
    let pid = resolve_from_data(store, data, trial_pid, fav_pid);
    if pid.is_positive() {
        store.clear_playlist(pid);
    }
}

fn on_music_update(store: &mut SimStore, data: &Value, now: f64, trial_pid: f64, fav_pid: f64) {
    let pid = resolve_from_data(store, data, trial_pid, fav_pid);
    if !pid.is_positive() {
        return;
    }
    let empty = Vec::new();
    let musics = member(data, "musicInfos")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let id_to_local = store.lx_id_map(pid);
    for el in musics {
        if !el.is_object() {
            continue;
        }
        let Some(lx_id) = non_empty_string(member(el, "id")) else {
            continue;
        };
        let Some((_, old)) = id_to_local.iter().find(|(k, _)| k == &lx_id) else {
            continue;
        };
        let Some(updated) = song_from_json_value(el) else {
            continue;
        };
        let id = storage_id_num(old);
        let source = item_type(old);
        let pos = store.current_position(pid, id, &source);
        store.remove_from_playlist(pid, id, &source);
        if pos >= 0.0 {
            store.add_to_playlist(pid, &updated, now, pos);
        } else {
            store.append_song(pid, &updated, now);
        }
    }
}

fn on_music_move(store: &mut SimStore, data: &Value, now: f64, trial_pid: f64, fav_pid: f64) {
    let from_raw = pick_list_id(data, &["fromId", "fromListId"]);
    let to_raw = pick_list_id(data, &["toId", "toListId"]);
    let (Some(from_raw), Some(to_raw)) = (from_raw, to_raw) else {
        return;
    };
    let from_pid = resolve_playlist_id(store, &from_raw, trial_pid, fav_pid);
    let to_pid = resolve_playlist_id(store, &to_raw, trial_pid, fav_pid);
    if !from_pid.is_positive() || !to_pid.is_positive() {
        return;
    }
    let empty = Vec::new();
    let musics = member(data, "musicInfos")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let by_lx_id = store.lx_id_map(from_pid);
    for el in musics {
        if !el.is_object() {
            continue;
        }
        let Some(lx_id) = non_empty_string(member(el, "id")) else {
            continue;
        };
        let Some((_, item)) = by_lx_id.iter().find(|(k, _)| k == &lx_id) else {
            continue;
        };
        store.remove_from_playlist(from_pid, storage_id_num(item), &item_type(item));
        store.append_song(to_pid, item, now);
    }
}

fn on_music_update_position(store: &mut SimStore, data: &Value, trial_pid: f64, fav_pid: f64) {
    let pid = resolve_from_data(store, data, trial_pid, fav_pid);
    if !pid.is_positive() {
        return;
    }
    let Some(position) = member(data, "position").and_then(Value::as_f64) else {
        return;
    };
    let empty = Vec::new();
    let ids = member(data, "ids")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let by_lx_id = store.lx_id_map(pid);
    for (offset, el) in ids.iter().enumerate() {
        let Some(lx_id) = el.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some((_, item)) = by_lx_id.iter().find(|(k, _)| k == lx_id) {
            store.move_song(
                pid,
                storage_id_num(item),
                &item_type(item),
                (position + offset as f64).max(0.0),
            );
        }
    }
}

fn on_list_add(store: &mut SimStore, data: &Value, now: f64) {
    let empty = Vec::new();
    let lists = member(data, "list")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    for o in lists {
        if !o.is_object() {
            continue;
        }
        let Some(name) = non_empty_string(member(o, "name")) else {
            continue;
        };
        let remote_id = non_empty_string(member(o, "id"));
        if let Some(remote) = &remote_id {
            if store.playlists.iter().any(|p| {
                p.remote_source.as_deref() == Some("lx")
                    && p.remote_id.as_deref() == Some(remote.as_str())
                    && !p.is_system
            }) {
                continue;
            }
        }
        let new_pid = store.create_playlist(&name, now);
        if !new_pid.is_positive() {
            continue;
        }
        if let Some(remote) = &remote_id {
            store.set_remote_id(new_pid, "lx", remote);
        }
        let songs_arr = member(o, "list")
            .and_then(Value::as_array)
            .unwrap_or(&empty);
        for (idx, se) in songs_arr.iter().enumerate() {
            if let Some(item) = song_from_json_value(se) {
                store.add_to_playlist(new_pid, &item, now + idx as f64, idx as f64);
            }
        }
    }
}

fn on_list_remove(store: &mut SimStore, data: &Value) {
    let empty = Vec::new();
    let ids = member(data, "ids")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    for el in ids {
        let Some(remote_id) = el.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let found = store.playlists.iter().find(|p| {
            p.remote_source.as_deref() == Some("lx")
                && p.remote_id.as_deref() == Some(remote_id)
                && !p.is_system
        });
        if let Some(play) = found {
            store.delete_playlist(play.id);
        }
    }
}

fn on_list_update(store: &mut SimStore, data: &Value) {
    let empty = Vec::new();
    let lists = member(data, "list")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    for o in lists {
        if !o.is_object() {
            continue;
        }
        let remote_id = non_empty_string(member(o, "id"));
        let name = non_empty_string(member(o, "name"));
        let (Some(remote_id), Some(name)) = (remote_id, name) else {
            continue;
        };
        let found = store
            .playlists
            .iter()
            .find(|p| {
                p.remote_source.as_deref() == Some("lx")
                    && p.remote_id.as_deref() == Some(remote_id.as_str())
                    && !p.is_system
            })
            .cloned();
        if let Some(play) = found {
            if play.name != name {
                store.rename_playlist(play.id, &name);
            }
        }
    }
}

fn payload_array<'a>(payload: &'a Value, key: &str) -> &'a [Value] {
    member(payload, key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn apply_list_data(
    store: &mut SimStore,
    payload: &Value,
    remove_missing: bool,
    now: f64,
    trial_pid: f64,
    fav_pid: f64,
) {
    let def = payload_array(payload, "defaultList");
    let love = payload_array(payload, "loveList");
    let user = payload_array(payload, "userList");

    let trial_id = if trial_pid > 0.0 {
        PidRef::Real(trial_pid as i64)
    } else {
        PidRef::Real(0)
    };
    if trial_id.is_positive() {
        store.replace_playlist(trial_id, def, remove_missing, now);
    }
    let fav_id = if fav_pid > 0.0 {
        PidRef::Real(fav_pid as i64)
    } else {
        PidRef::Real(0)
    };
    if fav_id.is_positive() {
        store.replace_playlist(fav_id, love, remove_missing, now);
    }

    let mut by_remote_id: Vec<(String, PidRef)> = Vec::new();
    let mut by_name: Vec<(String, PidRef)> = Vec::new();
    for play in &store.playlists {
        if play.remote_source.as_deref() == Some("lx") && !play.is_system {
            if let Some(rid) = &play.remote_id {
                if !rid.is_empty() {
                    by_remote_id.retain(|(k, _)| k != rid);
                    by_remote_id.push((rid.clone(), play.id));
                }
            }
        }
        if is_lx_syncable(play) {
            by_name.retain(|(k, _)| k != &play.name);
            by_name.push((play.name.clone(), play.id));
        }
    }

    for el in user {
        if !el.is_object() && !el.is_array() {
            continue;
        }
        let remote_id = non_empty_string(member(el, "id"));
        let Some(name) = non_empty_string(member(el, "name")) else {
            continue;
        };
        let songs_el: Vec<Value> = member(el, "list")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut pid = remote_id
            .as_ref()
            .and_then(|rid| by_remote_id.iter().find(|(k, _)| k == rid).map(|(_, p)| *p))
            .or_else(|| by_name.iter().find(|(k, _)| k == &name).map(|(_, p)| *p));

        if pid.is_none() {
            let created = store.create_playlist(&name, now);
            if let Some(rid) = &remote_id {
                store.set_remote_id(created, "lx", rid);
                by_remote_id.retain(|(k, _)| k != rid);
                by_remote_id.push((rid.clone(), created));
            }
            by_name.retain(|(k, _)| k != &name);
            by_name.push((name.clone(), created));
            pid = Some(created);
        }
        let Some(pid) = pid else { continue };
        if !pid.is_positive() {
            continue;
        }
        if let Some(rid) = &remote_id {
            let mapped = by_remote_id.iter().find(|(k, _)| k == rid).map(|(_, p)| *p);
            if mapped != Some(pid) {
                store.set_remote_id(pid, "lx", rid);
                by_remote_id.retain(|(k, _)| k != rid);
                by_remote_id.push((rid.clone(), pid));
            }
        }
        store.replace_playlist(pid, &songs_el, remove_missing, now);
    }
}

/// Build the LX ListData payload from a local snapshot.
/// Input: `{ playlists: [...], songsByPlaylist: { "pid": MusicItem[] } }`.
/// Output JSON: `{ data, remoteAssignments: [{ playlistId, remoteSource, remoteId }] }`.
pub fn build_list_data_json(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let empty_list = Vec::new();
    let plays = member(&input, "playlists")
        .and_then(Value::as_array)
        .unwrap_or(&empty_list);
    let songs_map = member(&input, "songsByPlaylist").and_then(Value::as_object);

    let find_system = |kind: &str| -> i64 {
        plays
            .iter()
            .find(|p| member(p, "systemKind").and_then(Value::as_str) == Some(kind))
            .and_then(|p| member(p, "id").and_then(Value::as_f64))
            .map(|v| v as i64)
            .unwrap_or(0)
    };
    let songs_for = |pid: i64| -> Vec<Value> {
        let list = songs_map
            .and_then(|m| m.get(&pid.to_string()))
            .and_then(Value::as_array)
            .unwrap_or(&empty_list);
        songs_as_lx(list)
    };

    let trial_pid = find_system("trial");
    let fav_pid = find_system("favorites");
    let default_list = if trial_pid > 0 {
        songs_for(trial_pid)
    } else {
        Vec::new()
    };
    let love_list = if fav_pid > 0 {
        songs_for(fav_pid)
    } else {
        Vec::new()
    };

    let mut user_list: Vec<Value> = Vec::new();
    let mut assignments: Vec<Value> = Vec::new();
    for pl in plays {
        let is_system = member(pl, "isSystem")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let remote_source = member(pl, "remoteSource").and_then(Value::as_str);
        let syncable = !is_system && (remote_source.is_none() || remote_source == Some("lx"));
        if !syncable {
            continue;
        }
        let pid = member(pl, "id").and_then(Value::as_f64).unwrap_or(0.0) as i64;
        let mut id = member(pl, "remoteId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if id.is_none() {
            id = Some(format!("local_{pid}"));
            assignments.push(object_value(vec![
                ("playlistId", Value::Number(pid.into())),
                ("remoteSource", Value::String("lx".into())),
                ("remoteId", Value::String(id.clone().unwrap_or_default())),
            ]));
        }
        user_list.push(object_value(vec![
            ("id", Value::String(id.unwrap_or_default())),
            (
                "name",
                member(pl, "name")
                    .cloned()
                    .unwrap_or(Value::String(String::new())),
            ),
            ("list", Value::Array(songs_for(pid))),
            (
                "locationUpdateTime",
                member(pl, "createdAt").cloned().unwrap_or(Value::Null),
            ),
        ]));
    }

    let data = object_value(vec![
        ("defaultList", Value::Array(default_list)),
        ("loveList", Value::Array(love_list)),
        ("userList", Value::Array(user_list)),
    ]);
    let root = object_value(vec![
        ("data", data),
        ("remoteAssignments", Value::Array(assignments)),
    ]);
    serde_json::to_string(&root).map_err(|e| e.to_string())
}

fn songs_as_lx(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for item in items {
        let song = song_to_json_value(item);
        if member(&song, "id").is_some() && member(&song, "source").is_some() {
            out.push(song);
        }
    }
    out
}

/// Plan `applyListData` (from `list_sync_set_list_data`).
/// Input: `{ payload, removeMissing, now, trialPid, favPid, playlists, songsRaw }`.
pub fn plan_list_data_json(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let null_payload = Value::Null;
    let payload = member(&input, "payload").unwrap_or(&null_payload);
    if !payload.is_object() {
        return Err("list_sync_set_list_data: missing payload".into());
    }
    let mut store = SimStore::new(&input);
    let remove_missing = member(&input, "removeMissing")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let now = member(&input, "now").and_then(Value::as_f64).unwrap_or(0.0);
    let trial_pid = member(&input, "trialPid")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let fav_pid = member(&input, "favPid")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    apply_list_data(&mut store, payload, remove_missing, now, trial_pid, fav_pid);
    finish_ops(store)
}

fn finish_ops(store: SimStore) -> Result<String, String> {
    let has_create = store
        .ops
        .iter()
        .any(|op| member(op, "op").and_then(Value::as_str) == Some("createPlaylist"));
    let mut extra = vec![("ops", Value::Array(store.ops))];
    if has_create {
        extra.push(("hasNewPlaylists", Value::Bool(true)));
    }
    serde_json::to_string(&object_value(extra)).map_err(|e| e.to_string())
}

/// Plan `onListSyncAction` (`dispatchAction`). Input:
/// `{ action, removeMissingOnInitial, now, trialPid, favPid, playlists, songsRaw }`.
/// Output `{ handled: bool, ops: [...] }` (`handled: false` means the caller
/// must not advance its synchronization baseline).
pub fn plan_sync_action_json(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let kind = match member(&input, "action").and_then(Value::as_str) {
        Some(k) if !k.is_empty() => k.to_owned(),
        _ => return Ok(object_value(vec![("handled", Value::Bool(false))]).to_string()),
    };
    let data = member(&input, "data")
        .filter(|d| d.is_object() || d.is_array())
        .cloned()
        .unwrap_or_else(|| object_value(vec![]));
    let mut store = SimStore::new(&input);
    let now = member(&input, "now").and_then(Value::as_f64).unwrap_or(0.0);
    let trial_pid = member(&input, "trialPid")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let fav_pid = member(&input, "favPid")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let remove_missing = member(&input, "removeMissingOnInitial")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    match kind.as_str() {
        "list_data_overwire" | "list_data_overwrite" => {
            apply_list_data(&mut store, &data, remove_missing, now, trial_pid, fav_pid)
        }
        "list_music_add" => on_music_add(&mut store, &data, now, trial_pid, fav_pid),
        "list_music_remove" => on_music_remove(&mut store, &data, trial_pid, fav_pid),
        "list_music_move" => on_music_move(&mut store, &data, now, trial_pid, fav_pid),
        "list_music_update" => on_music_update(&mut store, &data, now, trial_pid, fav_pid),
        "list_music_overwrite" => on_music_overwrite(&mut store, &data, now, trial_pid, fav_pid),
        "list_music_clear" => on_music_clear(&mut store, &data, trial_pid, fav_pid),
        "list_music_update_position" => {
            on_music_update_position(&mut store, &data, trial_pid, fav_pid)
        }
        "list_add" => on_list_add(&mut store, &data, now),
        "list_remove" => on_list_remove(&mut store, &data),
        "list_update" => on_list_update(&mut store, &data),
        _ => {}
    }

    let out = object_value(vec![
        ("handled", Value::Bool(true)),
        ("kind", Value::String(kind)),
        ("ops", Value::Array(store.ops)),
    ]);
    serde_json::to_string(&out).map_err(|e| e.to_string())
}

#[allow(dead_code)]
fn keep_imports_used(v: &Value) -> bool {
    js_truthy(Some(v)) || map_with(vec![]).is_empty() && js_to_number(&Value::Null) == 0.0
}
