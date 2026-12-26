//! Synchronous command surface for the Electron local library writes.
//!
//! Every command is described by a JSON argument object and returns a JSON
//! envelope (`{"ok":true,"value":...}` or `{"ok":false,"error":"..."}`) so the
//! TypeScript store can keep throwing the exact legacy messages. A standalone
//! command runs inside its own `BEGIN IMMEDIATE` transaction; callers that need
//! several commands to commit or roll back together open a write session first
//! and pass its id to each command.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

use super::live_write::{open_writer, synthetic_identity, LiveSong};
use super::{LibraryError, Result};

const MAX_PLAY_EVENTS: i64 = 10000;

struct CommandError(String);

impl From<rusqlite::Error> for CommandError {
    fn from(error: rusqlite::Error) -> Self {
        Self(error.to_string())
    }
}

impl From<LibraryError> for CommandError {
    fn from(error: LibraryError) -> Self {
        Self(match error {
            LibraryError::Sqlite(error) => error.to_string(),
            LibraryError::InvalidSong(message) => message,
        })
    }
}

type CommandResult<T> = std::result::Result<T, CommandError>;

fn invalid(message: &str) -> CommandError {
    CommandError(message.to_owned())
}

fn parse<'a, T: Deserialize<'a>>(args_json: &'a str) -> CommandResult<T> {
    serde_json::from_str(args_json)
        .map_err(|error| CommandError(format!("invalid command arguments: {error}")))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrderedEntry {
    id: i64,
    source: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistArgs {
    playlist_id: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnsureSystemPlaylistArgs {
    kind: String,
    name: String,
    created_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatePlaylistArgs {
    name: String,
    created_at: i64,
    remote_source: Option<String>,
    remote_id: Option<String>,
    auto_refresh: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatePlaylistDirectArgs {
    name: String,
    created_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MovePlaylistArgs {
    playlist_id: i64,
    target_index: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenamePlaylistArgs {
    playlist_id: i64,
    new_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoRefreshArgs {
    playlist_id: i64,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteIdArgs {
    playlist_id: i64,
    remote_source: String,
    remote_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertSongArgs<'a> {
    storage_id: i64,
    source: String,
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertSongsArgs<'a> {
    #[serde(borrow)]
    songs: Vec<UpsertSongArgs<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddToPlaylistArgs<'a> {
    playlist_id: i64,
    storage_id: i64,
    source: String,
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
    added_at: i64,
    at_top: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddToPlaylistBatchArgs<'a> {
    playlist_id: i64,
    #[serde(borrow)]
    songs: Vec<LiveSong<'a>>,
    added_at: i64,
    at_top: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveFromPlaylistArgs<'a> {
    playlist_id: i64,
    storage_id: i64,
    source: String,
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceTrackArgs<'a> {
    playlist_id: i64,
    old_id: i64,
    old_source: String,
    #[serde(borrow)]
    old_item: &'a serde_json::value::RawValue,
    new_id: i64,
    new_source: String,
    #[serde(borrow)]
    new_item: &'a serde_json::value::RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveSongArgs<'a> {
    playlist_id: i64,
    song_id: i64,
    source: String,
    target_pos: f64,
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveSongDirectArgs {
    playlist_id: i64,
    song_id: i64,
    source: String,
    target_pos: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyOrderArgs {
    playlist_id: i64,
    entries: Vec<OrderedEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReorderArgs {
    playlist_id: i64,
    ordered: Vec<OrderedEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrateLocalArgs<'a> {
    old_id: i64,
    new_id: i64,
    storage_id: i64,
    source: String,
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddDirectArgs {
    playlist_id: i64,
    song_json: String,
    storage_id: i64,
    source: String,
    added_at: i64,
    position: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppendDirectArgs {
    playlist_id: i64,
    song_json: String,
    storage_id: i64,
    source: String,
    added_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveDirectArgs {
    playlist_id: i64,
    song_id: i64,
    source: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShiftArgs {
    playlist_id: i64,
    delta: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRedirectArgs<'a> {
    source_id: i64,
    source_type: String,
    #[serde(borrow)]
    source_item: &'a serde_json::value::RawValue,
    target_json: String,
    created_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClearRedirectArgs<'a> {
    source_id: i64,
    source_type: String,
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordPlayEventArgs<'a> {
    #[serde(borrow)]
    item: &'a serde_json::value::RawValue,
    source: String,
    storage_id: i64,
    played_at: i64,
    duration_ms: i64,
    played_ms: i64,
    completion: f64,
    skipped: i64,
    tags_json: String,
}

struct DirectSong<'a> {
    playlist_id: i64,
    song_json: &'a str,
    storage_id: i64,
    source: &'a str,
    added_at: i64,
    position: i64,
}

/// Reject reusing a synthetic storage id for a different zero-id Kugou or Qishui track.
fn assert_storage_identity(
    connection: &Connection,
    storage_id: i64,
    source: &str,
    item_json: &str,
) -> CommandResult<()> {
    if storage_id >= 0 || !matches!(source, "kg" | "qs") {
        return Ok(());
    }
    let mut statement = connection
        .prepare_cached("SELECT song_json FROM songs WHERE song_id = ?1 AND source = ?2")?;
    let old: Option<String> = statement
        .query_row(params![storage_id, source], |row| row.get(0))
        .optional()?;
    if let Some(old) = old {
        let old = synthetic_identity(source, &old).filter(|identity| {
            source != "qs"
                || (!identity.is_empty() && identity.bytes().all(|byte| byte.is_ascii_digit()))
        });
        let incoming = synthetic_identity(source, item_json);
        if old != incoming {
            let provider = if source == "kg" { "酷狗" } else { "汽水" };
            return Err(CommandError(format!("{provider}歌曲的本地标识冲突")));
        }
    }
    Ok(())
}

fn upsert_song(
    connection: &Connection,
    storage_id: i64,
    source: &str,
    item_json: &str,
) -> CommandResult<()> {
    assert_storage_identity(connection, storage_id, source, item_json)?;
    connection.execute(
        "INSERT OR REPLACE INTO songs (song_id, source, song_json) VALUES (?1, ?2, ?3)",
        params![storage_id, source, item_json],
    )?;
    Ok(())
}

fn next_position(connection: &Connection, playlist_id: i64) -> CommandResult<i64> {
    Ok(connection.query_row(
        "SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_songs WHERE playlist_id = ?1",
        [playlist_id],
        |row| row.get(0),
    )?)
}

fn ensure_system_playlist(
    connection: &Connection,
    args: EnsureSystemPlaylistArgs,
) -> CommandResult<Value> {
    let existing: Option<i64> = connection
        .query_row(
            "SELECT playlist_id FROM playlists WHERE system_kind = ?1 LIMIT 1",
            [&args.kind],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        if id > 0 {
            return Ok(json!({ "id": id }));
        }
    }
    connection.execute(
        "INSERT INTO playlists (name, created_at, auto_refresh, is_system, system_kind)
         VALUES (?1, ?2, 0, 1, ?3)",
        params![args.name, args.created_at, args.kind],
    )?;
    Ok(json!({ "id": connection.last_insert_rowid() }))
}

fn create_playlist(connection: &Connection, args: CreatePlaylistArgs) -> CommandResult<Value> {
    connection.execute(
        "INSERT INTO playlists
           (name, created_at, remote_source, remote_id, auto_refresh, is_system, sort_order)
         VALUES (?1, ?2, ?3, ?4, ?5, 0,
           (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM playlists WHERE is_system = 0))",
        params![
            args.name,
            args.created_at,
            args.remote_source,
            args.remote_id,
            if args.auto_refresh { 1_i64 } else { 0 }
        ],
    )?;
    Ok(json!({ "id": connection.last_insert_rowid() }))
}

fn create_playlist_direct(
    connection: &Connection,
    args: CreatePlaylistDirectArgs,
) -> CommandResult<Value> {
    connection.execute(
        "INSERT INTO playlists (name, created_at, is_system, sort_order)
         VALUES (?1, ?2, 0,
           (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM playlists WHERE is_system = 0))",
        params![args.name, args.created_at],
    )?;
    Ok(json!({ "id": connection.last_insert_rowid() }))
}

fn move_playlist(connection: &Connection, args: MovePlaylistArgs) -> CommandResult<Value> {
    let mut ids: Vec<i64> = {
        let mut statement = connection.prepare(
            "SELECT playlist_id FROM playlists
             WHERE is_system = 0 ORDER BY sort_order ASC, created_at DESC",
        )?;
        let rows = statement.query_map([], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let Some(from) = ids.iter().position(|id| *id == args.playlist_id) else {
        return Ok(json!({ "moved": false }));
    };
    let moved = ids.remove(from);
    let max = ids.len() as f64;
    let requested = if args.target_index.is_nan() {
        0.0
    } else {
        args.target_index.max(0.0).min(max)
    };
    let insert_at = (requested.trunc() as usize).min(ids.len());
    ids.insert(insert_at, moved);
    let mut update =
        connection.prepare_cached("UPDATE playlists SET sort_order = ?1 WHERE playlist_id = ?2")?;
    for (index, id) in ids.iter().enumerate() {
        update.execute(params![index as i64, id])?;
    }
    Ok(json!({ "moved": true }))
}

fn delete_playlist(connection: &Connection, playlist_id: i64) -> CommandResult<Value> {
    let row: Option<i64> = connection
        .query_row(
            "SELECT is_system FROM playlists WHERE playlist_id = ?1",
            [playlist_id],
            |row| row.get(0),
        )
        .optional()?;
    if !matches!(row, Some(value) if value != 1) {
        return Ok(json!({ "deleted": false }));
    }
    connection.execute(
        "DELETE FROM playlist_songs WHERE playlist_id = ?1",
        [playlist_id],
    )?;
    connection.execute(
        "DELETE FROM playlists WHERE playlist_id = ?1",
        [playlist_id],
    )?;
    Ok(json!({ "deleted": true }))
}

fn rename_playlist(connection: &Connection, args: RenamePlaylistArgs) -> CommandResult<Value> {
    connection.execute(
        "UPDATE playlists SET name = ?1 WHERE playlist_id = ?2 AND is_system = 0",
        params![args.new_name, args.playlist_id],
    )?;
    Ok(Value::Null)
}

fn set_auto_refresh(connection: &Connection, args: AutoRefreshArgs) -> CommandResult<Value> {
    connection.execute(
        "UPDATE playlists SET auto_refresh = ?1 WHERE playlist_id = ?2",
        params![if args.enabled { 1_i64 } else { 0 }, args.playlist_id],
    )?;
    Ok(Value::Null)
}

fn set_remote_id(connection: &Connection, args: RemoteIdArgs) -> CommandResult<Value> {
    connection.execute(
        "UPDATE playlists SET remote_source = ?1, remote_id = ?2 WHERE playlist_id = ?3",
        params![args.remote_source, args.remote_id, args.playlist_id],
    )?;
    Ok(Value::Null)
}

fn upsert_songs(connection: &Connection, args: UpsertSongsArgs<'_>) -> CommandResult<Value> {
    for song in &args.songs {
        upsert_song(connection, song.storage_id, &song.source, song.item.get())?;
    }
    Ok(Value::Null)
}

fn update_songs_info_batch(
    connection: &Connection,
    args: UpsertSongsArgs<'_>,
) -> CommandResult<Value> {
    let mut statement =
        connection.prepare("UPDATE songs SET song_json = ?1 WHERE song_id = ?2 AND source = ?3")?;
    let mut changed = 0;
    for song in args.songs {
        changed += statement.execute(params![song.item.get(), song.storage_id, song.source])?;
    }
    Ok(json!(changed))
}

fn add_to_playlist(connection: &Connection, args: AddToPlaylistArgs<'_>) -> CommandResult<Value> {
    upsert_song(connection, args.storage_id, &args.source, args.item.get())?;
    let existing: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM playlist_songs WHERE playlist_id = ?1 AND song_id = ?2 AND source = ?3",
            params![args.playlist_id, args.storage_id, args.source],
            |row| row.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Ok(json!({ "added": false }));
    }
    if args.at_top {
        connection.execute(
            "UPDATE playlist_songs SET position = position + 1 WHERE playlist_id = ?1",
            [args.playlist_id],
        )?;
    }
    let position = if args.at_top {
        0
    } else {
        next_position(connection, args.playlist_id)?
    };
    connection.execute(
        "INSERT INTO playlist_songs (playlist_id, song_id, source, added_at, position)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            args.playlist_id,
            args.storage_id,
            args.source,
            args.added_at,
            position
        ],
    )?;
    Ok(json!({ "added": true }))
}

fn add_to_playlist_batch(
    connection: &Connection,
    args: AddToPlaylistBatchArgs<'_>,
) -> CommandResult<Value> {
    if args.songs.is_empty() {
        return Ok(json!({ "added": [] }));
    }
    let exists: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM playlists WHERE playlist_id = ?1",
            [args.playlist_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(invalid("歌单不存在"));
    }
    let mut existing: HashSet<(i64, String)> = HashSet::new();
    {
        let mut statement = connection
            .prepare("SELECT song_id, source FROM playlist_songs WHERE playlist_id = ?1")?;
        let mut rows = statement.query([args.playlist_id])?;
        while let Some(row) = rows.next()? {
            existing.insert((row.get(0)?, row.get(1)?));
        }
    }
    let mut added: Vec<u32> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for (index, song) in args.songs.iter().enumerate() {
        let key = song
            .collection_key
            .as_deref()
            .ok_or_else(|| invalid("missing playlist song identity"))?;
        assert_storage_identity(connection, song.storage_id, &song.source, song.item.get())?;
        if existing.contains(&(song.storage_id, song.source.clone())) {
            continue;
        }
        if !seen.insert(key) {
            continue;
        }
        let index =
            u32::try_from(index).map_err(|_| invalid("playlist batch exceeds supported length"))?;
        added.push(index);
    }
    if added.is_empty() {
        return Ok(json!({ "added": added }));
    }
    let first_position = if args.at_top {
        connection.execute(
            "UPDATE playlist_songs SET position = position + ?2 WHERE playlist_id = ?1",
            params![args.playlist_id, added.len() as i64],
        )?;
        0
    } else {
        next_position(connection, args.playlist_id)?
    };
    {
        let mut upsert = connection.prepare_cached(
            "INSERT OR REPLACE INTO songs (song_id, source, song_json) VALUES (?1, ?2, ?3)",
        )?;
        let mut insert = connection.prepare_cached(
            "INSERT INTO playlist_songs (playlist_id, song_id, source, added_at, position)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for (offset, &index) in added.iter().enumerate() {
            let song = &args.songs[index as usize];
            upsert.execute(params![song.storage_id, song.source, song.item.get()])?;
            insert.execute(params![
                args.playlist_id,
                song.storage_id,
                song.source,
                args.added_at,
                first_position + offset as i64
            ])?;
        }
    }
    Ok(json!({ "added": added }))
}

fn remove_from_playlist(
    connection: &Connection,
    args: RemoveFromPlaylistArgs<'_>,
) -> CommandResult<Value> {
    assert_storage_identity(connection, args.storage_id, &args.source, args.item.get())?;
    let changes = connection.execute(
        "DELETE FROM playlist_songs WHERE playlist_id = ?1 AND song_id = ?2 AND source = ?3",
        params![args.playlist_id, args.storage_id, args.source],
    )?;
    Ok(json!({ "removed": changes > 0 }))
}

fn replace_track(connection: &Connection, args: ReplaceTrackArgs<'_>) -> CommandResult<Value> {
    assert_storage_identity(
        connection,
        args.old_id,
        &args.old_source,
        args.old_item.get(),
    )?;
    assert_storage_identity(
        connection,
        args.new_id,
        &args.new_source,
        args.new_item.get(),
    )?;
    let playlist: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM playlists WHERE playlist_id = ?1",
            [args.playlist_id],
            |row| row.get(0),
        )
        .optional()?;
    if playlist.is_none() {
        return Ok(json!({ "status": "missing" }));
    }
    let original: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM playlist_songs WHERE playlist_id = ?1 AND song_id = ?2 AND source = ?3",
            params![args.playlist_id, args.old_id, args.old_source],
            |row| row.get(0),
        )
        .optional()?;
    if original.is_none() {
        return Ok(json!({ "status": "missing" }));
    }
    let duplicate: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM playlist_songs
             WHERE playlist_id = ?1 AND song_id = ?2 AND source = ?3
               AND NOT (song_id = ?4 AND source = ?5)",
            params![
                args.playlist_id,
                args.new_id,
                args.new_source,
                args.old_id,
                args.old_source
            ],
            |row| row.get(0),
        )
        .optional()?;
    if duplicate.is_some() {
        return Ok(json!({ "status": "duplicate" }));
    }
    upsert_song(
        connection,
        args.new_id,
        &args.new_source,
        args.new_item.get(),
    )?;
    connection.execute(
        "UPDATE playlist_songs SET song_id = ?1, source = ?2
         WHERE playlist_id = ?3 AND song_id = ?4 AND source = ?5",
        params![
            args.new_id,
            args.new_source,
            args.playlist_id,
            args.old_id,
            args.old_source
        ],
    )?;
    Ok(json!({ "status": "replaced" }))
}

fn move_song_core(
    connection: &Connection,
    playlist_id: i64,
    song_id: i64,
    source: &str,
    target_pos: f64,
) -> CommandResult<()> {
    let mut entries: Vec<(i64, String)> = {
        let mut statement = connection.prepare(
            "SELECT song_id, source FROM playlist_songs WHERE playlist_id = ?1 ORDER BY position ASC",
        )?;
        let rows = statement.query_map([playlist_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let Some(index) = entries
        .iter()
        .position(|(id, entry_source)| *id == song_id && entry_source == source)
    else {
        return Ok(());
    };
    let entry = entries.remove(index);
    let max = entries.len() as f64;
    let requested = if target_pos.is_nan() {
        0.0
    } else {
        target_pos.max(0.0).min(max)
    };
    let insert_at = (requested.trunc() as usize).min(entries.len());
    entries.insert(insert_at, entry);
    let mut update = connection.prepare_cached(
        "UPDATE playlist_songs SET position = ?1 WHERE playlist_id = ?2 AND song_id = ?3 AND source = ?4",
    )?;
    for (position, (id, entry_source)) in entries.iter().enumerate() {
        update.execute(params![position as i64, playlist_id, id, entry_source])?;
    }
    Ok(())
}

fn move_song(connection: &Connection, args: MoveSongArgs<'_>) -> CommandResult<Value> {
    assert_storage_identity(connection, args.song_id, &args.source, args.item.get())?;
    move_song_core(
        connection,
        args.playlist_id,
        args.song_id,
        &args.source,
        args.target_pos,
    )?;
    Ok(Value::Null)
}

fn move_song_direct(connection: &Connection, args: MoveSongDirectArgs) -> CommandResult<Value> {
    move_song_core(
        connection,
        args.playlist_id,
        args.song_id,
        &args.source,
        args.target_pos,
    )?;
    Ok(Value::Null)
}

fn apply_order(connection: &Connection, args: ApplyOrderArgs) -> CommandResult<Value> {
    let mut update = connection.prepare_cached(
        "UPDATE playlist_songs SET position = ?1 WHERE playlist_id = ?2 AND song_id = ?3 AND source = ?4",
    )?;
    for (position, entry) in args.entries.iter().enumerate() {
        update.execute(params![
            position as i64,
            args.playlist_id,
            entry.id,
            entry.source
        ])?;
    }
    Ok(Value::Null)
}

fn reorder_direct(connection: &Connection, args: ReorderArgs) -> CommandResult<Value> {
    struct Entry {
        song_id: i64,
        source: String,
        position: i64,
    }
    let entries: Vec<Entry> = {
        let mut statement = connection.prepare(
            "SELECT song_id, source, position FROM playlist_songs WHERE playlist_id = ?1 ORDER BY position ASC",
        )?;
        let rows = statement.query_map([args.playlist_id], |row| {
            Ok(Entry {
                song_id: row.get(0)?,
                source: row.get(1)?,
                position: row.get(2)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut by_key: HashMap<(i64, &str), usize> = HashMap::new();
    for (index, entry) in entries.iter().enumerate() {
        by_key
            .entry((entry.song_id, entry.source.as_str()))
            .or_insert(index);
    }
    let mut seen: HashSet<usize> = HashSet::new();
    let mut order: Vec<usize> = Vec::with_capacity(entries.len());
    for item in &args.ordered {
        if let Some(&index) = by_key.get(&(item.id, item.source.as_str())) {
            if seen.insert(index) {
                order.push(index);
            }
        }
    }
    for index in 0..entries.len() {
        if !seen.contains(&index) {
            order.push(index);
        }
    }
    let unchanged = order.iter().enumerate().all(|(index, &entry_index)| {
        entry_index == index && entries[entry_index].position == index as i64
    });
    if unchanged {
        return Ok(json!({ "changed": false }));
    }
    let mut update = connection.prepare_cached(
        "UPDATE playlist_songs SET position = ?1 WHERE playlist_id = ?2 AND song_id = ?3 AND source = ?4",
    )?;
    for (position, &entry_index) in order.iter().enumerate() {
        let entry = &entries[entry_index];
        update.execute(params![
            position as i64,
            args.playlist_id,
            entry.song_id,
            entry.source
        ])?;
    }
    Ok(json!({ "changed": true }))
}

fn shift_positions(connection: &Connection, args: ShiftArgs) -> CommandResult<Value> {
    if args.delta == 0 {
        return Ok(Value::Null);
    }
    connection.execute(
        "UPDATE playlist_songs SET position = position + ?1 WHERE playlist_id = ?2",
        params![args.delta, args.playlist_id],
    )?;
    Ok(Value::Null)
}

fn migrate_local_song(connection: &Connection, args: MigrateLocalArgs<'_>) -> CommandResult<Value> {
    let item_json = args.item.get();
    if args.old_id == args.new_id {
        upsert_song(connection, args.storage_id, &args.source, item_json)?;
        return Ok(json!({ "moved": false }));
    }
    let conflict: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM songs WHERE song_id = ?1 AND source = 'local'",
            [args.new_id],
            |row| row.get(0),
        )
        .optional()?;
    if conflict.is_some() {
        return Err(invalid("目标路径对应的歌曲已存在"));
    }
    connection.execute(
        "UPDATE playlist_songs SET song_id = ?1 WHERE song_id = ?2 AND source = 'local'",
        params![args.new_id, args.old_id],
    )?;
    connection.execute(
        "UPDATE song_redirects SET song_id = ?1 WHERE song_id = ?2 AND source = 'local'",
        params![args.new_id, args.old_id],
    )?;
    connection.execute(
        "UPDATE play_events SET song_id = ?1 WHERE song_id = ?2 AND source = 'local'",
        params![args.new_id, args.old_id],
    )?;
    connection.execute(
        "INSERT OR REPLACE INTO song_metadata (song_id, source, tags_json, updated_at)
         SELECT ?1, source, tags_json, updated_at
         FROM song_metadata WHERE song_id = ?2 AND source = 'local'",
        params![args.new_id, args.old_id],
    )?;
    connection.execute(
        "DELETE FROM song_metadata WHERE song_id = ?1 AND source = 'local'",
        [args.old_id],
    )?;
    connection.execute(
        "DELETE FROM songs WHERE song_id = ?1 AND source = 'local'",
        [args.old_id],
    )?;
    upsert_song(connection, args.storage_id, &args.source, item_json)?;
    Ok(json!({ "moved": true }))
}

fn insert_direct_membership(connection: &Connection, song: DirectSong<'_>) -> CommandResult<Value> {
    upsert_song(connection, song.storage_id, song.source, song.song_json)?;
    let changes = connection.execute(
        "INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, source, added_at, position)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            song.playlist_id,
            song.storage_id,
            song.source,
            song.added_at,
            song.position
        ],
    )?;
    Ok(json!({ "inserted": changes > 0 }))
}

fn add_direct(connection: &Connection, args: AddDirectArgs) -> CommandResult<Value> {
    insert_direct_membership(
        connection,
        DirectSong {
            playlist_id: args.playlist_id,
            song_json: &args.song_json,
            storage_id: args.storage_id,
            source: &args.source,
            added_at: args.added_at,
            position: args.position,
        },
    )
}

fn append_direct(connection: &Connection, args: AppendDirectArgs) -> CommandResult<Value> {
    let position = next_position(connection, args.playlist_id)?;
    insert_direct_membership(
        connection,
        DirectSong {
            playlist_id: args.playlist_id,
            song_json: &args.song_json,
            storage_id: args.storage_id,
            source: &args.source,
            added_at: args.added_at,
            position,
        },
    )
}

fn remove_direct(connection: &Connection, args: RemoveDirectArgs) -> CommandResult<Value> {
    connection.execute(
        "DELETE FROM playlist_songs WHERE playlist_id = ?1 AND song_id = ?2 AND source = ?3",
        params![args.playlist_id, args.song_id, args.source],
    )?;
    Ok(Value::Null)
}

fn clear_playlist(connection: &Connection, args: PlaylistArgs) -> CommandResult<Value> {
    connection.execute(
        "DELETE FROM playlist_songs WHERE playlist_id = ?1",
        [args.playlist_id],
    )?;
    Ok(Value::Null)
}

fn set_redirect(connection: &Connection, args: SetRedirectArgs<'_>) -> CommandResult<Value> {
    assert_storage_identity(
        connection,
        args.source_id,
        &args.source_type,
        args.source_item.get(),
    )?;
    connection.execute(
        "INSERT OR REPLACE INTO song_redirects (song_id, source, target_song_json, created_at)
         VALUES (?1, ?2, ?3, ?4)",
        params![
            args.source_id,
            args.source_type,
            args.target_json,
            args.created_at
        ],
    )?;
    Ok(Value::Null)
}

fn clear_redirect(connection: &Connection, args: ClearRedirectArgs<'_>) -> CommandResult<Value> {
    assert_storage_identity(
        connection,
        args.source_id,
        &args.source_type,
        args.item.get(),
    )?;
    connection.execute(
        "DELETE FROM song_redirects WHERE song_id = ?1 AND source = ?2",
        params![args.source_id, args.source_type],
    )?;
    Ok(Value::Null)
}

fn record_play_event(
    connection: &Connection,
    args: RecordPlayEventArgs<'_>,
) -> CommandResult<Value> {
    let item_json = args.item.get();
    assert_storage_identity(connection, args.storage_id, &args.source, item_json)?;
    connection.execute(
        "INSERT OR REPLACE INTO songs (song_id, source, song_json) VALUES (?1, ?2, ?3)",
        params![args.storage_id, args.source, item_json],
    )?;
    connection.execute(
        "INSERT INTO song_metadata (song_id, source, tags_json, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(song_id, source) DO UPDATE SET tags_json = excluded.tags_json, updated_at = excluded.updated_at",
        params![args.storage_id, args.source, args.tags_json, args.played_at],
    )?;
    connection.execute(
        "INSERT INTO play_events
           (song_id, source, played_at, duration_ms, played_ms, completion, skipped)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            args.storage_id,
            args.source,
            args.played_at,
            args.duration_ms,
            args.played_ms,
            args.completion,
            args.skipped
        ],
    )?;
    connection.execute(
        "DELETE FROM play_events WHERE id <=
           (SELECT id FROM play_events ORDER BY id DESC LIMIT 1 OFFSET ?1)",
        [MAX_PLAY_EVENTS],
    )?;
    Ok(Value::Null)
}

fn clear_play_history(connection: &Connection) -> CommandResult<Value> {
    connection.execute("DELETE FROM play_events", [])?;
    Ok(Value::Null)
}

fn run_op(connection: &Connection, op: &str, args_json: &str) -> CommandResult<Value> {
    match op {
        "ensureSystemPlaylist" => ensure_system_playlist(connection, parse(args_json)?),
        "createPlaylist" => create_playlist(connection, parse(args_json)?),
        "createPlaylistDirect" => create_playlist_direct(connection, parse(args_json)?),
        "movePlaylist" => move_playlist(connection, parse(args_json)?),
        "deletePlaylist" | "deletePlaylistDirect" => {
            delete_playlist(connection, parse::<PlaylistArgs>(args_json)?.playlist_id)
        }
        "renamePlaylist" | "renamePlaylistDirect" => rename_playlist(connection, parse(args_json)?),
        "setAutoRefresh" => set_auto_refresh(connection, parse(args_json)?),
        "setRemoteIdDirect" => set_remote_id(connection, parse(args_json)?),
        "upsertSong" => {
            let args: UpsertSongArgs<'_> = parse(args_json)?;
            upsert_song(connection, args.storage_id, &args.source, args.item.get())?;
            Ok(Value::Null)
        }
        "upsertSongs" => upsert_songs(connection, parse(args_json)?),
        "updateSongsInfoBatch" => update_songs_info_batch(connection, parse(args_json)?),
        "addToPlaylist" => add_to_playlist(connection, parse(args_json)?),
        "addToPlaylistBatch" => add_to_playlist_batch(connection, parse(args_json)?),
        "removeFromPlaylist" => remove_from_playlist(connection, parse(args_json)?),
        "replacePlaylistTrack" => replace_track(connection, parse(args_json)?),
        "moveSongInPlaylist" => move_song(connection, parse(args_json)?),
        "moveSongInPlaylistDirect" => move_song_direct(connection, parse(args_json)?),
        "applyPlaylistOrder" => apply_order(connection, parse(args_json)?),
        "reorderPlaylistDirect" => reorder_direct(connection, parse(args_json)?),
        "shiftPositionsDirect" => shift_positions(connection, parse(args_json)?),
        "migrateLocalSongPath" => migrate_local_song(connection, parse(args_json)?),
        "addToPlaylistDirect" => add_direct(connection, parse(args_json)?),
        "appendSongDirect" => append_direct(connection, parse(args_json)?),
        "removeFromPlaylistDirect" => remove_direct(connection, parse(args_json)?),
        "clearPlaylistDirect" => clear_playlist(connection, parse(args_json)?),
        "setRedirect" => set_redirect(connection, parse(args_json)?),
        "clearRedirect" => clear_redirect(connection, parse(args_json)?),
        "recordPlayEvent" => record_play_event(connection, parse(args_json)?),
        "clearPlayHistory" => clear_play_history(connection),
        _ => Err(CommandError(format!("unknown live write command: {op}"))),
    }
}

type WriterPool = Mutex<HashMap<String, Arc<Mutex<Connection>>>>;

fn writer_pool() -> &'static WriterPool {
    static WRITERS: OnceLock<WriterPool> = OnceLock::new();
    WRITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn writer_pool_error() -> LibraryError {
    LibraryError::InvalidSong("live write connection pool is unavailable".into())
}

/// Reuse one writable connection per database file so each command only pays for
/// its transaction instead of reopening SQLite and replaying the WAL header.
fn acquire_writer(path: &str) -> Result<Arc<Mutex<Connection>>> {
    let mut pool = writer_pool().lock().map_err(|_| writer_pool_error())?;
    if let Some(connection) = pool.get(path) {
        return Ok(Arc::clone(connection));
    }
    let connection = open_writer(path)?;
    let shared = Arc::new(Mutex::new(connection));
    pool.insert(path.to_owned(), Arc::clone(&shared));
    Ok(shared)
}

fn evict_writer(connection: &Arc<Mutex<Connection>>) {
    if let Ok(mut pool) = writer_pool().lock() {
        pool.retain(|_, pooled| !Arc::ptr_eq(pooled, connection));
    }
}

fn run_standalone(path: &str, op: &str, args_json: &str) -> CommandResult<Value> {
    let connection = acquire_writer(path).map_err(CommandError::from)?;
    let mut guard = connection
        .lock()
        .map_err(|_| CommandError("live write connection is unavailable".into()))?;
    let transaction = guard
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(CommandError::from)?;
    let value = run_op(&transaction, op, args_json)?;
    transaction.commit().map_err(CommandError::from)?;
    Ok(value)
}

type SessionMap = Mutex<HashMap<i64, Arc<Mutex<Connection>>>>;

fn sessions() -> &'static SessionMap {
    static SESSIONS: OnceLock<SessionMap> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_SESSION: AtomicI64 = AtomicI64::new(1);

fn session_registry_error() -> LibraryError {
    LibraryError::InvalidSong("live write session registry is unavailable".into())
}

/// Open a `BEGIN IMMEDIATE` transaction that later commands join by id.
pub fn begin_live_session(path: &str) -> Result<i64> {
    let connection = acquire_writer(path)?;
    {
        let guard = connection.lock().map_err(|_| session_registry_error())?;
        guard.execute_batch("BEGIN IMMEDIATE")?;
    }
    let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
    let mut registry = sessions().lock().map_err(|_| session_registry_error())?;
    registry.insert(id, connection);
    Ok(id)
}

/// Commit or roll back a session opened by [`begin_live_session`].
pub fn finish_live_session(session_id: i64, commit: bool) -> Result<()> {
    let connection = {
        let mut registry = sessions().lock().map_err(|_| session_registry_error())?;
        registry.remove(&session_id).ok_or_else(|| {
            LibraryError::InvalidSong(format!("live write session {session_id} is not active"))
        })?
    };
    let outcome = {
        let guard = connection.lock().map_err(|_| session_registry_error())?;
        let outcome = guard.execute_batch(if commit { "COMMIT" } else { "ROLLBACK" });
        if outcome.is_err() {
            let _ = guard.execute_batch("ROLLBACK");
        }
        outcome
    };
    if let Err(error) = outcome {
        evict_writer(&connection);
        return Err(error.into());
    }
    Ok(())
}

/// Drop every pooled writer and roll back any open session. Electron calls this from
/// `closeDb()` so Windows can delete or replace the database files afterwards.
pub fn close_live_connections() {
    if let Ok(mut registry) = sessions().lock() {
        registry.clear();
    }
    if let Ok(mut pool) = writer_pool().lock() {
        pool.clear();
    }
}

fn run_in_session(session_id: i64, op: &str, args_json: &str) -> CommandResult<Value> {
    let connection = {
        let registry = sessions()
            .lock()
            .map_err(|_| CommandError("live write session registry is unavailable".into()))?;
        registry.get(&session_id).cloned()
    }
    .ok_or_else(|| CommandError(format!("live write session {session_id} is not active")))?;
    let guard = connection
        .lock()
        .map_err(|_| CommandError("live write session is unavailable".into()))?;
    run_op(&guard, op, args_json)
}

/// Execute one library write command and return its JSON envelope.
pub fn execute_live_command(
    path: &str,
    session_id: Option<i64>,
    op: &str,
    args_json: &str,
) -> String {
    let result = match session_id {
        Some(id) => run_in_session(id, op, args_json),
        None => run_standalone(path, op, args_json),
    };
    let envelope = match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(CommandError(message)) => json!({ "ok": false, "error": message }),
    };
    serde_json::to_string(&envelope)
        .unwrap_or_else(|_| r#"{"ok":false,"error":"failed to encode command result"}"#.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", self.0.display()));
            }
        }
    }

    fn fixture() -> Fixture {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "kunyin-live-commands-{}-{nonce}.sqlite",
            std::process::id()
        ));
        let db = Connection::open(&path).expect("open fixture");
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA user_version = 9;
             CREATE TABLE songs (song_id INTEGER NOT NULL, source TEXT NOT NULL, song_json TEXT NOT NULL,
               PRIMARY KEY(song_id, source));
             CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
               created_at INTEGER NOT NULL, remote_source TEXT, remote_id TEXT,
               auto_refresh INTEGER NOT NULL DEFAULT 0, is_system INTEGER NOT NULL DEFAULT 0,
               system_kind TEXT, sort_order INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE playlist_songs (playlist_id INTEGER NOT NULL, song_id INTEGER NOT NULL,
               source TEXT NOT NULL, added_at INTEGER NOT NULL, position INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY(playlist_id, song_id, source));
             CREATE INDEX idx_playlist_songs_order ON playlist_songs (playlist_id, position, song_id, source);
             CREATE TABLE song_redirects (song_id INTEGER NOT NULL, source TEXT NOT NULL,
               target_song_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(song_id, source));
             CREATE TABLE play_events (id INTEGER PRIMARY KEY AUTOINCREMENT, song_id INTEGER NOT NULL,
               source TEXT NOT NULL, played_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
               played_ms INTEGER NOT NULL, completion REAL NOT NULL DEFAULT 0,
               skipped INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE song_metadata (song_id INTEGER NOT NULL, source TEXT NOT NULL,
               tags_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL,
               PRIMARY KEY(song_id, source));
             CREATE TABLE recommendation_cache (cache_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL,
               updated_at INTEGER NOT NULL);
             INSERT INTO playlists (name, created_at, auto_refresh, is_system, system_kind)
               VALUES ('试听列表', 2, 0, 1, 'trial'), ('我的收藏', 1, 0, 1, 'favorites');",
        )
        .expect("schema");
        Fixture(path)
    }

    fn call(path: &Path, op: &str, args: Value) -> Value {
        let raw = execute_live_command(path.to_str().expect("path"), None, op, &args.to_string());
        serde_json::from_str(&raw).expect("envelope")
    }

    fn ok(path: &Path, op: &str, args: Value) -> Value {
        let envelope = call(path, op, args);
        assert_eq!(envelope["ok"], json!(true), "{op}: {envelope}");
        envelope["value"].clone()
    }

    fn error(path: &Path, op: &str, args: Value) -> String {
        let envelope = call(path, op, args);
        assert_eq!(envelope["ok"], json!(false), "{op}: {envelope}");
        envelope["error"].as_str().expect("error text").to_owned()
    }

    fn open(path: &Path) -> Connection {
        Connection::open(path).expect("open fixture")
    }

    fn positions(path: &Path, playlist_id: i64) -> Vec<(i64, String, i64)> {
        let db = open(path);
        let mut statement = db
            .prepare(
                "SELECT song_id, source, position FROM playlist_songs
                 WHERE playlist_id = ?1 ORDER BY position, song_id, source",
            )
            .expect("prepare positions");
        statement
            .query_map([playlist_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .expect("query positions")
            .collect::<rusqlite::Result<Vec<_>>>()
            .expect("collect positions")
    }

    fn count(path: &Path, sql: &str) -> i64 {
        open(path)
            .query_row(sql, [], |row| row.get(0))
            .expect("count")
    }

    #[test]
    fn song_info_refresh_updates_only_existing_rows_and_is_atomic() {
        let fixture = fixture();
        let path = fixture.0.as_path();
        let db = open(path);
        db.execute_batch(
            "INSERT INTO songs VALUES (5, 'wy', '{}'), (5, 'qq', '{}');
             INSERT INTO playlist_songs VALUES (1, 5, 'wy', 100, 4), (2, 5, 'wy', 200, 9);",
        )
        .expect("seed songs");
        let updates = json!({"songs": [
            {"storageId": 5, "source": "wy", "item": {"title": "New"}},
            {"storageId": 6, "source": "wy", "item": {"title": "Removed"}}
        ]});
        assert_eq!(ok(path, "updateSongsInfoBatch", updates), json!(1));
        assert_eq!(count(path, "SELECT COUNT(*) FROM songs"), 2);
        assert_eq!(count(path, "SELECT COUNT(*) FROM playlist_songs"), 2);
        assert_eq!(positions(path, 1), vec![(5, "wy".into(), 4)]);
        assert_eq!(positions(path, 2), vec![(5, "wy".into(), 9)]);

        db.execute_batch(
            "CREATE TRIGGER reject_refresh BEFORE UPDATE ON songs WHEN NEW.source = 'qq'
               BEGIN SELECT RAISE(ABORT, 'reject refresh'); END;",
        )
        .expect("install failure trigger");
        let updates = json!({"songs": [
            {"storageId": 5, "source": "wy", "item": {"title": "Must roll back"}},
            {"storageId": 5, "source": "qq", "item": {"title": "Rejected"}}
        ]});
        assert!(error(path, "updateSongsInfoBatch", updates).contains("reject refresh"));
        let read = |source: &str| {
            db.query_row(
                "SELECT song_json FROM songs WHERE song_id = 5 AND source = ?1",
                [source],
                |row| row.get::<_, String>(0),
            )
            .expect("read song")
        };
        assert_eq!(read("wy"), r#"{"title":"New"}"#);
        assert_eq!(read("qq"), "{}");
    }

    #[test]
    fn playlist_crud_matches_legacy_order_and_system_rules() {
        let fixture = fixture();
        let path = fixture.0.as_path();
        let first = ok(
            path,
            "createPlaylist",
            json!({"name": "One", "createdAt": 10, "remoteSource": null, "remoteId": null, "autoRefresh": false}),
        );
        assert_eq!(first, json!({"id": 3}));
        let second = ok(
            path,
            "createPlaylist",
            json!({"name": "Two", "createdAt": 20, "remoteSource": "lx", "remoteId": "r2", "autoRefresh": true}),
        );
        assert_eq!(second, json!({"id": 4}));
        let direct = ok(
            path,
            "createPlaylistDirect",
            json!({"name": "Three", "createdAt": 30}),
        );
        assert_eq!(direct, json!({"id": 5}));
        assert_eq!(
            ok(
                path,
                "ensureSystemPlaylist",
                json!({"kind": "trial", "name": "x", "createdAt": 9})
            ),
            json!({"id": 1})
        );
        let custom = ok(
            path,
            "ensureSystemPlaylist",
            json!({"kind": "later", "name": "Later", "createdAt": 3}),
        );
        let custom_id = custom["id"].as_i64().expect("id");
        assert_eq!(custom_id, 6);
        assert_eq!(
            count(
                path,
                "SELECT is_system FROM playlists WHERE playlist_id = 6"
            ),
            1
        );
        assert_eq!(
            count(
                path,
                "SELECT auto_refresh FROM playlists WHERE playlist_id = 4"
            ),
            1
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlists WHERE playlist_id = 4 AND remote_source = 'lx' AND remote_id = 'r2'"
            ),
            1
        );

        assert_eq!(
            ok(
                path,
                "movePlaylist",
                json!({"playlistId": 5, "targetIndex": 0})
            ),
            json!({"moved": true})
        );
        let orders: Vec<(i64, i64)> = {
            let db = open(path);
            let mut statement = db
                .prepare("SELECT playlist_id, sort_order FROM playlists WHERE is_system = 0 ORDER BY sort_order")
                .expect("prepare");
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .expect("query")
                .collect::<rusqlite::Result<Vec<_>>>()
                .expect("collect")
        };
        assert_eq!(orders, vec![(5, 0), (3, 1), (4, 2)]);
        assert_eq!(
            ok(
                path,
                "movePlaylist",
                json!({"playlistId": 999, "targetIndex": 0})
            ),
            json!({"moved": false})
        );
        assert_eq!(
            ok(
                path,
                "movePlaylist",
                json!({"playlistId": 3, "targetIndex": 99})
            ),
            json!({"moved": true})
        );
        let tail: Vec<i64> = {
            let db = open(path);
            let mut statement = db
                .prepare(
                    "SELECT playlist_id FROM playlists WHERE is_system = 0 ORDER BY sort_order",
                )
                .expect("prepare");
            statement
                .query_map([], |row| row.get(0))
                .expect("query")
                .collect::<rusqlite::Result<Vec<_>>>()
                .expect("collect")
        };
        assert_eq!(tail, vec![5, 4, 3]);

        ok(
            path,
            "renamePlaylist",
            json!({"playlistId": 3, "newName": "Renamed"}),
        );
        ok(
            path,
            "renamePlaylist",
            json!({"playlistId": 1, "newName": "Nope"}),
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlists WHERE name = 'Renamed'"
            ),
            1
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM playlists WHERE name = 'Nope'"),
            0
        );
        ok(
            path,
            "setAutoRefresh",
            json!({"playlistId": 3, "enabled": false}),
        );
        ok(
            path,
            "setRemoteIdDirect",
            json!({"playlistId": 3, "remoteSource": "lx", "remoteId": "abc"}),
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlists WHERE playlist_id = 3 AND remote_id = 'abc'"
            ),
            1
        );

        ok(
            path,
            "addToPlaylist",
            json!({"playlistId": 3, "storageId": 10, "source": "wy", "item": {"id": 10, "type": "wy"}, "addedAt": 1, "atTop": false}),
        );
        assert_eq!(
            ok(path, "deletePlaylist", json!({"playlistId": 1})),
            json!({"deleted": false})
        );
        assert_eq!(
            ok(path, "deletePlaylistDirect", json!({"playlistId": 3})),
            json!({"deleted": true})
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlist_songs WHERE playlist_id = 3"
            ),
            0
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM playlists WHERE playlist_id = 3"),
            0
        );
        assert_eq!(
            ok(path, "deletePlaylist", json!({"playlistId": 404})),
            json!({"deleted": false})
        );
    }

    #[test]
    fn playlist_membership_batches_dedupe_refresh_and_roll_back() {
        let fixture = fixture();
        let path = fixture.0.as_path();
        let item = |id: i64, title: &str| json!({"id": id, "type": "wy", "title": title});
        assert_eq!(
            ok(
                path,
                "addToPlaylist",
                json!({"playlistId": 1, "storageId": 10, "source": "wy", "item": item(10, "A"), "addedAt": 100, "atTop": false})
            ),
            json!({"added": true})
        );
        assert_eq!(
            ok(
                path,
                "addToPlaylist",
                json!({"playlistId": 1, "storageId": 11, "source": "wy", "item": item(11, "B"), "addedAt": 101, "atTop": false})
            ),
            json!({"added": true})
        );
        // Duplicate membership still refreshes the stored song payload.
        assert_eq!(
            ok(
                path,
                "addToPlaylist",
                json!({"playlistId": 1, "storageId": 10, "source": "wy", "item": item(10, "A2"), "addedAt": 999, "atTop": false})
            ),
            json!({"added": false})
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM songs WHERE song_id = 10 AND song_json LIKE '%A2%'"
            ),
            1
        );
        assert_eq!(
            positions(path, 1),
            vec![(10, "wy".into(), 0), (11, "wy".into(), 1)]
        );
        assert_eq!(
            ok(
                path,
                "addToPlaylist",
                json!({"playlistId": 1, "storageId": 12, "source": "wy", "item": item(12, "C"), "addedAt": 102, "atTop": true})
            ),
            json!({"added": true})
        );
        assert_eq!(
            positions(path, 1),
            vec![
                (12, "wy".into(), 0),
                (10, "wy".into(), 1),
                (11, "wy".into(), 2)
            ]
        );
        assert_eq!(
            error(
                path,
                "addToPlaylistBatch",
                json!({"playlistId": 77, "addedAt": 1, "atTop": false, "songs": [{"storageId": 5, "source": "wy", "item": item(5, "X"), "collectionKey": "5_wy"}]})
            ),
            "歌单不存在"
        );
        let batch = ok(
            path,
            "addToPlaylistBatch",
            json!({"playlistId": 1, "addedAt": 200, "atTop": true, "songs": [
                {"storageId": 10, "source": "wy", "item": item(10, "dup"), "collectionKey": "10_wy"},
                {"storageId": 20, "source": "wy", "item": item(20, "D"), "collectionKey": "20_wy"},
                {"storageId": 21, "source": "wy", "item": item(21, "E"), "collectionKey": "21_wy"},
                {"storageId": 21, "source": "wy", "item": item(21, "E2"), "collectionKey": "21_wy"}
            ]}),
        );
        assert_eq!(batch, json!({"added": [1, 2]}));
        assert_eq!(
            positions(path, 1),
            vec![
                (20, "wy".into(), 0),
                (21, "wy".into(), 1),
                (12, "wy".into(), 2),
                (10, "wy".into(), 3),
                (11, "wy".into(), 4)
            ]
        );
        // Re-adding an existing item alone is a no-op and does not touch positions.
        let empty_batch = ok(
            path,
            "addToPlaylistBatch",
            json!({"playlistId": 1, "addedAt": 201, "atTop": true, "songs": [
                {"storageId": 20, "source": "wy", "item": item(20, "D"), "collectionKey": "20_wy"}
            ]}),
        );
        assert_eq!(empty_batch, json!({"added": []}));

        let db = open(path);
        db.execute_batch(
            "CREATE TRIGGER reject_batch BEFORE INSERT ON playlist_songs
             WHEN NEW.song_id = 30 BEGIN SELECT RAISE(FAIL, 'injected database write failure'); END;",
        )
        .expect("trigger");
        let before = positions(path, 1);
        let failed = error(
            path,
            "addToPlaylistBatch",
            json!({"playlistId": 1, "addedAt": 300, "atTop": true, "songs": [
                {"storageId": 29, "source": "wy", "item": item(29, "OK"), "collectionKey": "29_wy"},
                {"storageId": 30, "source": "wy", "item": item(30, "FAIL"), "collectionKey": "30_wy"}
            ]}),
        );
        assert_eq!(failed, "injected database write failure");
        assert_eq!(positions(path, 1), before);
        assert_eq!(
            count(path, "SELECT count(*) FROM songs WHERE song_id IN (29, 30)"),
            0
        );

        // Zero-ID Kugou identities: same synthetic id with another hash is rejected.
        let kg = |hash: &str| json!({"id": 0, "type": "kg", "hash": hash, "title": "zero"});
        ok(
            path,
            "addToPlaylist",
            json!({"playlistId": 2, "storageId": -9001, "source": "kg", "item": kg("AAAA"), "addedAt": 1, "atTop": false}),
        );
        assert_eq!(
            error(
                path,
                "addToPlaylist",
                json!({"playlistId": 2, "storageId": -9001, "source": "kg", "item": kg("BBBB"), "addedAt": 1, "atTop": false})
            ),
            "酷狗歌曲的本地标识冲突"
        );
        assert_eq!(
            error(
                path,
                "removeFromPlaylist",
                json!({"playlistId": 2, "storageId": -9001, "source": "kg", "item": kg("BBBB")})
            ),
            "酷狗歌曲的本地标识冲突"
        );
        let qs = |track: &str| json!({"id": 5, "type": "qs", "trackId": track});
        ok(
            path,
            "addToPlaylist",
            json!({"playlistId": 2, "storageId": -9002, "source": "qs", "item": qs("12345"), "addedAt": 1, "atTop": false}),
        );
        assert_eq!(
            error(
                path,
                "addToPlaylist",
                json!({"playlistId": 2, "storageId": -9002, "source": "qs", "item": qs("54321"), "addedAt": 1, "atTop": false})
            ),
            "汽水歌曲的本地标识冲突"
        );
        assert_eq!(
            ok(
                path,
                "addToPlaylist",
                json!({"playlistId": 2, "storageId": -9002, "source": "qs", "item": qs("12345"), "addedAt": 2, "atTop": false})
            ),
            json!({"added": false})
        );
        assert_eq!(
            ok(
                path,
                "removeFromPlaylist",
                json!({"playlistId": 2, "storageId": -9002, "source": "qs", "item": qs("12345")})
            ),
            json!({"removed": true})
        );
        assert_eq!(
            ok(
                path,
                "removeFromPlaylist",
                json!({"playlistId": 2, "storageId": -9002, "source": "qs", "item": qs("12345")})
            ),
            json!({"removed": false})
        );
    }

    #[test]
    fn replace_move_order_and_reorder_skip_unchanged() {
        let fixture = fixture();
        let path = fixture.0.as_path();
        let item = |id: i64| json!({"id": id, "type": "wy", "title": format!("T{id}")});
        for id in 1..=4 {
            ok(
                path,
                "addToPlaylist",
                json!({"playlistId": 1, "storageId": id, "source": "wy", "item": item(id), "addedAt": 10 + id, "atTop": false}),
            );
        }
        assert_eq!(
            ok(
                path,
                "replacePlaylistTrack",
                json!({"playlistId": 204, "oldId": 1, "oldSource": "wy", "oldItem": item(1), "newId": 8, "newSource": "wy", "newItem": item(8)})
            ),
            json!({"status": "missing"})
        );
        assert_eq!(
            ok(
                path,
                "replacePlaylistTrack",
                json!({"playlistId": 1, "oldId": 9, "oldSource": "wy", "oldItem": item(9), "newId": 8, "newSource": "wy", "newItem": item(8)})
            ),
            json!({"status": "missing"})
        );
        assert_eq!(
            ok(
                path,
                "replacePlaylistTrack",
                json!({"playlistId": 1, "oldId": 1, "oldSource": "wy", "oldItem": item(1), "newId": 2, "newSource": "wy", "newItem": item(2)})
            ),
            json!({"status": "duplicate"})
        );
        assert_eq!(
            ok(
                path,
                "replacePlaylistTrack",
                json!({"playlistId": 1, "oldId": 2, "oldSource": "wy", "oldItem": item(2), "newId": 8, "newSource": "wy", "newItem": {"id": 8, "type": "wy", "title": "Replaced"}})
            ),
            json!({"status": "replaced"})
        );
        assert_eq!(
            positions(path, 1),
            vec![
                (1, "wy".into(), 0),
                (8, "wy".into(), 1),
                (3, "wy".into(), 2),
                (4, "wy".into(), 3)
            ]
        );
        assert_eq!(
            count(
                path,
                "SELECT added_at FROM playlist_songs WHERE playlist_id = 1 AND song_id = 8"
            ),
            12
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM songs WHERE song_id = 8 AND song_json LIKE '%Replaced%'"
            ),
            1
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM songs WHERE song_id = 2"),
            1
        );

        ok(
            path,
            "moveSongInPlaylist",
            json!({"playlistId": 1, "songId": 1, "source": "wy", "targetPos": 2, "item": item(1)}),
        );
        assert_eq!(
            positions(path, 1),
            vec![
                (8, "wy".into(), 0),
                (3, "wy".into(), 1),
                (1, "wy".into(), 2),
                (4, "wy".into(), 3)
            ]
        );
        ok(
            path,
            "moveSongInPlaylistDirect",
            json!({"playlistId": 1, "songId": 4, "source": "wy", "targetPos": -5}),
        );
        assert_eq!(
            positions(path, 1)
                .into_iter()
                .map(|row| row.0)
                .collect::<Vec<_>>(),
            vec![4, 8, 3, 1]
        );
        ok(
            path,
            "moveSongInPlaylistDirect",
            json!({"playlistId": 1, "songId": 99, "source": "wy", "targetPos": 0}),
        );
        ok(
            path,
            "applyPlaylistOrder",
            json!({"playlistId": 1, "entries": [{"id": 1, "source": "wy"}, {"id": 99, "source": "wy"}, {"id": 4, "source": "wy"}]}),
        );
        assert_eq!(
            positions(path, 1)
                .into_iter()
                .map(|row| row.0)
                .collect::<Vec<_>>(),
            vec![1, 8, 3, 4]
        );

        // Remote reorder: listed entries first, local-only entries keep relative order.
        assert_eq!(
            ok(
                path,
                "reorderPlaylistDirect",
                json!({"playlistId": 1, "ordered": [{"id": 3, "source": "wy"}, {"id": 3, "source": "wy"}, {"id": 404, "source": "wy"}]})
            ),
            json!({"changed": true})
        );
        assert_eq!(
            positions(path, 1)
                .into_iter()
                .map(|row| row.0)
                .collect::<Vec<_>>(),
            vec![3, 1, 8, 4]
        );
        let observer = open(path);
        let version = |connection: &Connection| -> i64 {
            connection
                .query_row("PRAGMA data_version", [], |row| row.get(0))
                .expect("data_version")
        };
        let before = version(&observer);
        assert_eq!(
            ok(
                path,
                "reorderPlaylistDirect",
                json!({"playlistId": 1, "ordered": [{"id": 3, "source": "wy"}]})
            ),
            json!({"changed": false})
        );
        assert_eq!(
            version(&observer),
            before,
            "identical reorder must not write"
        );

        ok(
            path,
            "shiftPositionsDirect",
            json!({"playlistId": 1, "delta": 0}),
        );
        ok(
            path,
            "shiftPositionsDirect",
            json!({"playlistId": 1, "delta": 2}),
        );
        assert_eq!(
            positions(path, 1)
                .into_iter()
                .map(|row| row.2)
                .collect::<Vec<_>>(),
            vec![2, 3, 4, 5]
        );

        // Migrated local paths keep metadata, redirects and play events linked.
        let old_local = json!({"id": 100, "type": "local", "title": "Old", "filePath": "/a.mp3"});
        ok(
            path,
            "upsertSong",
            json!({"storageId": 100, "source": "local", "item": old_local}),
        );
        ok(
            path,
            "addToPlaylistDirect",
            json!({"playlistId": 2, "songJson": old_local.to_string(), "storageId": 100, "source": "local", "addedAt": 50, "position": 0}),
        );
        ok(
            path,
            "setRedirect",
            json!({"sourceId": 100, "sourceType": "local", "sourceItem": old_local, "targetJson": "{\"id\":7,\"type\":\"wy\"}", "createdAt": 60}),
        );
        ok(
            path,
            "recordPlayEvent",
            json!({"item": old_local, "source": "local", "storageId": 100, "playedAt": 70, "durationMs": 1000, "playedMs": 900, "completion": 0.9, "skipped": 0, "tagsJson": "[\"x\"]"}),
        );
        let new_local = json!({"id": 200, "type": "local", "title": "New", "filePath": "/b.mp3"});
        assert_eq!(
            ok(
                path,
                "migrateLocalSongPath",
                json!({"oldId": 100, "newId": 200, "storageId": 200, "source": "local", "item": new_local})
            ),
            json!({"moved": true})
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM songs WHERE song_id = 100"),
            0
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM songs WHERE song_id = 200"),
            1
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlist_songs WHERE song_id = 200 AND source = 'local'"
            ),
            1
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM song_redirects WHERE song_id = 200"
            ),
            1
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM play_events WHERE song_id = 200"),
            1
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM song_metadata WHERE song_id = 200 AND tags_json = '[\"x\"]'"
            ),
            1
        );
        assert_eq!(
            ok(
                path,
                "migrateLocalSongPath",
                json!({"oldId": 200, "newId": 200, "storageId": 200, "source": "local", "item": {"id": 200, "type": "local", "title": "Newer", "filePath": "/b.mp3"}})
            ),
            json!({"moved": false})
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM songs WHERE song_id = 200 AND song_json LIKE '%Newer%'"
            ),
            1
        );
        ok(
            path,
            "upsertSong",
            json!({"storageId": 300, "source": "local", "item": {"id": 300, "type": "local", "title": "Other"}}),
        );
        assert_eq!(
            error(
                path,
                "migrateLocalSongPath",
                json!({"oldId": 200, "newId": 300, "storageId": 300, "source": "local", "item": new_local})
            ),
            "目标路径对应的歌曲已存在"
        );

        // Direct helpers and redirects.
        let direct = ok(
            path,
            "createPlaylistDirect",
            json!({"name": "Direct", "createdAt": 500}),
        );
        let direct_id = direct["id"].as_i64().expect("id");
        let song = json!({"id": 501, "type": "wy", "title": "Direct song"});
        assert_eq!(
            ok(
                path,
                "addToPlaylistDirect",
                json!({"playlistId": direct_id, "songJson": song.to_string(), "storageId": 501, "source": "wy", "addedAt": 501, "position": 4})
            ),
            json!({"inserted": true})
        );
        assert_eq!(
            ok(
                path,
                "addToPlaylistDirect",
                json!({"playlistId": direct_id, "songJson": song.to_string(), "storageId": 501, "source": "wy", "addedAt": 501, "position": 4})
            ),
            json!({"inserted": false})
        );
        assert_eq!(
            ok(
                path,
                "appendSongDirect",
                json!({"playlistId": direct_id, "songJson": song.to_string(), "storageId": 501, "source": "wy", "addedAt": 502})
            ),
            json!({"inserted": false})
        );
        let second = json!({"id": 502, "type": "wy", "title": "Second"});
        assert_eq!(
            ok(
                path,
                "appendSongDirect",
                json!({"playlistId": direct_id, "songJson": second.to_string(), "storageId": 502, "source": "wy", "addedAt": 503})
            ),
            json!({"inserted": true})
        );
        assert_eq!(
            positions(path, direct_id),
            vec![(501, "wy".into(), 4), (502, "wy".into(), 5)]
        );
        ok(
            path,
            "removeFromPlaylistDirect",
            json!({"playlistId": direct_id, "songId": 501, "source": "wy"}),
        );
        ok(
            path,
            "clearPlaylistDirect",
            json!({"playlistId": direct_id}),
        );
        assert_eq!(positions(path, direct_id), vec![]);
        ok(
            path,
            "renamePlaylistDirect",
            json!({"playlistId": direct_id, "newName": "Renamed direct"}),
        );
        ok(
            path,
            "renamePlaylistDirect",
            json!({"playlistId": 1, "newName": "Nope"}),
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlists WHERE playlist_id = 1 AND name = 'Nope'"
            ),
            0
        );
        assert_eq!(
            ok(path, "deletePlaylistDirect", json!({"playlistId": 2})),
            json!({"deleted": false})
        );
        assert_eq!(
            ok(
                path,
                "deletePlaylistDirect",
                json!({"playlistId": direct_id})
            ),
            json!({"deleted": true})
        );

        ok(
            path,
            "setRedirect",
            json!({"sourceId": 501, "sourceType": "wy", "sourceItem": song, "targetJson": "{\"id\":9,\"type\":\"wy\"}", "createdAt": 600}),
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM song_redirects WHERE song_id = 501 AND source = 'wy'"
            ),
            1
        );
        ok(
            path,
            "clearRedirect",
            json!({"sourceId": 501, "sourceType": "wy", "item": song}),
        );
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM song_redirects WHERE song_id = 501 AND source = 'wy'"
            ),
            0
        );
    }

    #[test]
    fn play_events_are_atomic_pruned_and_clearable() {
        let fixture = fixture();
        let path = fixture.0.as_path();
        let item = json!({"id": 7, "type": "wy", "title": "Event", "tags": ["pop", "old"]});
        ok(
            path,
            "recordPlayEvent",
            json!({"item": item, "source": "wy", "storageId": 7, "playedAt": 1000, "durationMs": 10000, "playedMs": 2000, "completion": 0.2, "skipped": 1, "tagsJson": "[\"pop\",\"old\"]"}),
        );
        assert_eq!(count(path, "SELECT count(*) FROM play_events"), 1);
        assert_eq!(count(path, "SELECT count(*) FROM song_metadata WHERE song_id = 7 AND tags_json = '[\"pop\",\"old\"]'"), 1);
        let updated = json!({"id": 7, "type": "wy", "title": "Event 2", "tags": ["new"]});
        ok(
            path,
            "recordPlayEvent",
            json!({"item": updated, "source": "wy", "storageId": 7, "playedAt": 2000, "durationMs": 0, "playedMs": 0, "completion": 1.0, "skipped": 0, "tagsJson": "[\"new\"]"}),
        );
        assert_eq!(count(path, "SELECT count(*) FROM play_events"), 2);
        assert_eq!(count(path, "SELECT count(*) FROM song_metadata WHERE song_id = 7 AND tags_json = '[\"new\"]' AND updated_at = 2000"), 1);
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM songs WHERE song_id = 7 AND song_json LIKE '%Event 2%'"
            ),
            1
        );

        let db = open(path);
        db.execute_batch(
            "CREATE TRIGGER reject_event BEFORE INSERT ON play_events
             WHEN NEW.song_id = 8 BEGIN SELECT RAISE(FAIL, 'play event rejected'); END;",
        )
        .expect("trigger");
        let missing = json!({"id": 8, "type": "wy", "title": "Rejected"});
        assert_eq!(
            error(
                path,
                "recordPlayEvent",
                json!({"item": missing, "source": "wy", "storageId": 8, "playedAt": 3000, "durationMs": 10, "playedMs": 5, "completion": 0.5, "skipped": 1, "tagsJson": "[]"})
            ),
            "play event rejected"
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM songs WHERE song_id = 8"),
            0
        );
        assert_eq!(
            count(path, "SELECT count(*) FROM song_metadata WHERE song_id = 8"),
            0
        );
        assert_eq!(count(path, "SELECT count(*) FROM play_events"), 2);
        db.execute_batch("DROP TRIGGER reject_event")
            .expect("drop trigger");
        {
            let mut insert = db
                .prepare("INSERT INTO play_events (song_id, source, played_at, duration_ms, played_ms, completion, skipped) VALUES (1, 'wy', 0, 0, 0, 0, 0)")
                .expect("prepare insert");
            db.execute_batch("BEGIN").expect("begin");
            for _ in 0..10005 {
                insert.execute([]).expect("insert event");
            }
            db.execute_batch("COMMIT").expect("commit");
        }
        ok(
            path,
            "recordPlayEvent",
            json!({"item": updated, "source": "wy", "storageId": 7, "playedAt": 4000, "durationMs": 1, "playedMs": 1, "completion": 1.0, "skipped": 0, "tagsJson": "[\"new\"]"}),
        );
        assert_eq!(count(path, "SELECT count(*) FROM play_events"), 10000);
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM play_events WHERE played_at = 4000"
            ),
            1
        );
        ok(path, "clearPlayHistory", json!({}));
        assert_eq!(count(path, "SELECT count(*) FROM play_events"), 0);
    }

    #[test]
    fn sessions_commit_roll_back_and_reject_inactive_ids() {
        let fixture = fixture();
        let path = fixture.0.as_path();
        let db_text = path.to_str().expect("path");
        let committed = begin_live_session(db_text).expect("begin");
        let song = json!({"id": 1, "type": "wy", "title": "Session"});
        let created: Value = serde_json::from_str(&execute_live_command(
            db_text,
            Some(committed),
            "createPlaylistDirect",
            &json!({"name": "Session list", "createdAt": 10}).to_string(),
        ))
        .expect("envelope");
        assert_eq!(created["ok"], json!(true));
        let pid = created["value"]["id"].as_i64().expect("id");
        let added: Value = serde_json::from_str(&execute_live_command(
            db_text,
            Some(committed),
            "addToPlaylistDirect",
            &json!({"playlistId": pid, "songJson": song.to_string(), "storageId": 1, "source": "wy", "addedAt": 11, "position": 0}).to_string(),
        ))
        .expect("envelope");
        assert_eq!(added["value"], json!({"inserted": true}));
        // Uncommitted rows stay invisible to other connections.
        assert_eq!(
            count(path, "SELECT count(*) FROM playlists WHERE playlist_id = 3"),
            0
        );
        finish_live_session(committed, true).expect("commit");
        assert_eq!(
            count(path, "SELECT count(*) FROM playlists WHERE playlist_id = 3"),
            1
        );
        assert_eq!(positions(path, pid), vec![(1, "wy".into(), 0)]);

        let rolled_back = begin_live_session(db_text).expect("begin");
        let created: Value = serde_json::from_str(&execute_live_command(
            db_text,
            Some(rolled_back),
            "createPlaylistDirect",
            &json!({"name": "Rollback list", "createdAt": 20}).to_string(),
        ))
        .expect("envelope");
        assert_eq!(created["ok"], json!(true));
        finish_live_session(rolled_back, false).expect("rollback");
        assert_eq!(
            count(
                path,
                "SELECT count(*) FROM playlists WHERE name = 'Rollback list'"
            ),
            0
        );

        assert!(finish_live_session(rolled_back, true).is_err());
        let stale: Value = serde_json::from_str(&execute_live_command(
            db_text,
            Some(rolled_back),
            "clearPlayHistory",
            "{}",
        ))
        .expect("envelope");
        assert_eq!(stale["ok"], json!(false));
        assert!(stale["error"]
            .as_str()
            .expect("error")
            .contains("not active"));
    }

    #[test]
    fn snapshot_builds_index_in_copy_and_keeps_source_v9() {
        let fixture = fixture();
        let source = fixture.0.as_path();
        let destination = fixture.0.with_extension("snapshot.sqlite");
        let _cleanup = Fixture(destination.clone());
        let db = open(source);
        db.execute_batch(
            "PRAGMA wal_autocheckpoint = 0;
             INSERT INTO songs VALUES
               (10, 'wy', '{\"id\":10,\"type\":\"wy\",\"title\":\"春江南雨\",\"album\":\"50%_\"}'),
               (10, 'qq', '{\"id\":10,\"type\":\"qq\",\"title\":\"江南 50%_\"}'),
               (20, 'qq', 'broken-json');
             INSERT INTO playlist_songs VALUES (5, 10, 'wy', 1, 3), (5, 10, 'qq', 3, 3), (5, 20, 'qq', 4, 4);",
        )
        .expect("seed wal rows");
        assert!(
            source.with_extension("sqlite-wal").exists()
                || Path::new(&format!("{}-wal", source.display())).exists()
        );
        let (raw, indexed, matched) =
            super::super::snapshot_live_library_index(source, &destination).expect("snapshot");
        assert_eq!((raw, indexed, matched), (2, 2, 2));
        assert_eq!(count(source, "PRAGMA user_version"), 9);
        assert_eq!(
            count(
                source,
                "SELECT count(*) FROM sqlite_master WHERE name LIKE 'song_search%'"
            ),
            0
        );
        assert_eq!(count(&destination, "PRAGMA user_version"), 11);
        let page = super::super::indexed_playlist_page(
            &destination,
            5,
            "江南 50%_",
            1,
            0,
            Some((10, "wy")),
        )
        .expect("indexed page");
        assert_eq!(page.total, 2);
        assert_eq!(page.position, Some(1));
        assert_eq!(
            page.songs,
            vec!["{\"id\":10,\"type\":\"qq\",\"title\":\"江南 50%_\"}".to_owned()]
        );
    }
}
