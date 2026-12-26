use std::{collections::HashSet, path::Path, time::Duration};

use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Statement, Transaction, TransactionBehavior,
};
use serde::Deserialize;

use super::{LibraryError, Result};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveSong<'a> {
    pub(crate) storage_id: i64,
    pub(crate) source: String,
    #[serde(borrow)]
    pub(crate) item: &'a serde_json::value::RawValue,
    #[serde(default)]
    pub(crate) collection_key: Option<String>,
}

pub(crate) fn open_writer(path: impl AsRef<Path>) -> Result<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(Duration::from_secs(2))?;
    connection.pragma_update(None, "foreign_keys", true)?;
    // Electron's better-sqlite3 connection commits WAL writes with NORMAL sync; match it
    // so Rust commands do not pay an extra fsync per transaction.
    let journal_mode: String =
        connection.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
    if journal_mode.eq_ignore_ascii_case("wal") {
        connection.pragma_update(None, "synchronous", 1)?;
    }
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version != 9 {
        return Err(LibraryError::InvalidSong(format!(
            "unsupported Electron library schema version {version}"
        )));
    }
    Ok(connection)
}

fn require_playlist(transaction: &Transaction<'_>, playlist_id: i64) -> Result<()> {
    let exists = transaction
        .query_row(
            "SELECT 1 FROM playlists WHERE playlist_id = ?1",
            [playlist_id],
            |_| Ok(()),
        )
        .optional()?;
    if exists.is_none() {
        return Err(LibraryError::InvalidSong("playlist does not exist".into()));
    }
    Ok(())
}

pub(crate) fn synthetic_identity(source: &str, json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    if value["type"] != source {
        return None;
    }
    match source {
        "kg" if value["id"].as_i64() == Some(0) => value["hash"]
            .as_str()
            .map(str::trim)
            .filter(|hash| !hash.is_empty())
            .map(str::to_lowercase),
        "qs" => value["trackId"].as_str().map(str::trim).map(str::to_owned),
        _ => None,
    }
}

fn check_storage_id(current: &mut Statement<'_>, song: &LiveSong<'_>) -> Result<()> {
    if song.storage_id >= 0 || !matches!(song.source.as_str(), "kg" | "qs") {
        return Ok(());
    }
    let old: Option<String> = current
        .query_row(params![song.storage_id, song.source], |row| row.get(0))
        .optional()?;
    if let Some(old) = old {
        let old = synthetic_identity(&song.source, &old).filter(|identity| {
            song.source != "qs"
                || (!identity.is_empty() && identity.bytes().all(|byte| byte.is_ascii_digit()))
        });
        let incoming = synthetic_identity(&song.source, song.item.get());
        if old != incoming {
            let provider = if song.source == "kg" {
                "Kugou"
            } else {
                "Qishui"
            };
            return Err(LibraryError::InvalidSong(format!(
                "{provider} storage ID collision"
            )));
        }
    }
    Ok(())
}

/// Replace an Electron v9 playlist without modifying its schema or touching the search sidecar.
pub fn replace_live_playlist_songs(
    path: impl AsRef<Path>,
    playlist_id: i64,
    songs_json: &str,
    added_at: i64,
) -> Result<()> {
    let songs: Vec<LiveSong<'_>> = serde_json::from_str(songs_json)
        .map_err(|error| LibraryError::InvalidSong(error.to_string()))?;
    let mut connection = open_writer(path)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_playlist(&transaction, playlist_id)?;
    transaction.execute(
        "DELETE FROM playlist_songs WHERE playlist_id = ?1",
        [playlist_id],
    )?;
    {
        let mut current = transaction
            .prepare_cached("SELECT song_json FROM songs WHERE song_id = ?1 AND source = ?2")?;
        let mut upsert = transaction.prepare_cached(
            "INSERT OR REPLACE INTO songs (song_id, source, song_json) VALUES (?1, ?2, ?3)",
        )?;
        let mut insert = transaction.prepare_cached(
            "INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, source, added_at, position)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for (position, song) in songs.into_iter().enumerate() {
            check_storage_id(&mut current, &song)?;
            upsert.execute(params![song.storage_id, song.source, song.item.get()])?;
            insert.execute(params![
                playlist_id,
                song.storage_id,
                song.source,
                added_at,
                position as i64
            ])?;
        }
    }
    transaction.commit()?;
    Ok(())
}

/// Add new memberships in input order and return the inserted input indexes.
pub fn add_live_playlist_songs(
    path: impl AsRef<Path>,
    playlist_id: i64,
    songs_json: &str,
    added_at: i64,
    at_top: bool,
) -> Result<Vec<u32>> {
    let songs: Vec<LiveSong<'_>> = serde_json::from_str(songs_json)
        .map_err(|error| LibraryError::InvalidSong(error.to_string()))?;
    if songs.is_empty() {
        return Ok(Vec::new());
    }
    let mut connection = open_writer(path)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_playlist(&transaction, playlist_id)?;
    let mut added = Vec::new();
    {
        let mut current = transaction
            .prepare_cached("SELECT song_json FROM songs WHERE song_id = ?1 AND source = ?2")?;
        let mut membership = transaction.prepare_cached(
            "SELECT 1 FROM playlist_songs WHERE playlist_id = ?1 AND song_id = ?2 AND source = ?3",
        )?;
        let mut seen = HashSet::new();
        for (index, song) in songs.iter().enumerate() {
            let key = song.collection_key.as_deref().ok_or_else(|| {
                LibraryError::InvalidSong("missing playlist song identity".into())
            })?;
            check_storage_id(&mut current, song)?;
            let exists = membership.exists(params![playlist_id, song.storage_id, song.source])?;
            if !exists && seen.insert(key) {
                let index = u32::try_from(index).map_err(|_| {
                    LibraryError::InvalidSong("playlist batch exceeds supported length".into())
                })?;
                added.push(index);
            }
        }
        if !added.is_empty() {
            let first_position: i64 = if at_top {
                transaction.execute(
                    "UPDATE playlist_songs SET position = position + ?2 WHERE playlist_id = ?1",
                    params![playlist_id, added.len() as i64],
                )?;
                0
            } else {
                transaction.query_row(
                    "SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_songs WHERE playlist_id = ?1",
                    [playlist_id],
                    |row| row.get(0),
                )?
            };
            let mut upsert = transaction.prepare_cached(
                "INSERT OR REPLACE INTO songs (song_id, source, song_json) VALUES (?1, ?2, ?3)",
            )?;
            let mut insert = transaction.prepare_cached(
                "INSERT INTO playlist_songs (playlist_id, song_id, source, added_at, position)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for (offset, &index) in added.iter().enumerate() {
                let song = &songs[index as usize];
                check_storage_id(&mut current, song)?;
                upsert.execute(params![song.storage_id, song.source, song.item.get()])?;
                insert.execute(params![
                    playlist_id,
                    song.storage_id,
                    song.source,
                    added_at,
                    first_position + offset as i64
                ])?;
            }
        }
    }
    transaction.commit()?;
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn replace_v9_is_atomic_and_retains_payload_and_first_position() -> Result<()> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "kunyin-library-replace-{}-{nonce}.sqlite",
            std::process::id()
        ));
        struct FixtureFile(std::path::PathBuf);
        impl Drop for FixtureFile {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
        let _file = FixtureFile(path.clone());
        let db = Connection::open(&path)?;
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA user_version = 9;
             CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY);
             CREATE TABLE songs (song_id INTEGER, source TEXT, song_json TEXT,
               PRIMARY KEY(song_id, source));
             CREATE TABLE playlist_songs (playlist_id INTEGER, song_id INTEGER, source TEXT,
               added_at INTEGER, position INTEGER, PRIMARY KEY(playlist_id, song_id, source));
             INSERT INTO playlists VALUES (7);
             INSERT INTO songs VALUES (1, 'wy', '{\"id\":1,\"type\":\"wy\"}');
             INSERT INTO playlist_songs VALUES (7, 1, 'wy', 100, 0);
             CREATE TRIGGER reject_second BEFORE INSERT ON playlist_songs
               WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;",
        )?;
        let payload = r#"[
          {"storageId":2,"source":"wy","item":{"id":2,"type":"wy","title":"First"}},
          {"storageId":3,"source":"wy","item":{"id":3,"type":"wy","title":"Second"}},
          {"storageId":2,"source":"wy","item":{"title":"Updated","type":"wy","id":2}}
        ]"#;
        assert!(replace_live_playlist_songs(&path, 7, payload, 200).is_err());
        let original: i64 =
            db.query_row("SELECT song_id FROM playlist_songs", [], |row| row.get(0))?;
        assert_eq!(original, 1);
        let original_songs: i64 =
            db.query_row("SELECT count(*) FROM songs", [], |row| row.get(0))?;
        assert_eq!(original_songs, 1);

        db.execute_batch("DROP TRIGGER reject_second")?;
        replace_live_playlist_songs(&path, 7, payload, 200)?;
        let mut statement = db.prepare(
            "SELECT p.position, p.added_at, s.song_json FROM playlist_songs p
             JOIN songs s USING(song_id, source) ORDER BY p.position",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            vec![
                (0, 200, r#"{"title":"Updated","type":"wy","id":2}"#.into()),
                (1, 200, r#"{"id":3,"type":"wy","title":"Second"}"#.into())
            ]
        );
        let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!(version, 9);
        assert!(replace_live_playlist_songs(&path, 99, payload, 200).is_err());
        Ok(())
    }
}
