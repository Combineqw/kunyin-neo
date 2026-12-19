use std::{fmt::Write, path::Path};

use rusqlite::{
    functions::FunctionFlags, params, params_from_iter, types::Value, Connection, OpenFlags,
    OptionalExtension,
};

use super::{list_playlists, IndexedPlaylistPage, LibraryError, Playlist, Result};

const PLAYLIST_ORDER: &str = "p.position, p.song_id, p.source";

fn open_live(path: impl AsRef<Path>) -> rusqlite::Result<Connection> {
    // This is the host's database. Keep WAL visible and never run Library migrations.
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

pub fn live_library_playlists(path: impl AsRef<Path>) -> Result<Vec<Playlist>> {
    list_playlists(&open_live(path)?)
}

/// Preserve raw rows here since the legacy full-song API skips bad JSON after pagination.
pub fn live_library_songs(
    path: impl AsRef<Path>,
    playlist_id: i64,
    limit: Option<i64>,
    offset: i64,
) -> Result<Vec<String>> {
    let connection = open_live(path)?;
    let mut statement = connection.prepare(&format!(
        "SELECT s.song_json FROM playlist_songs p JOIN songs s USING(song_id, source)
         WHERE p.playlist_id = ?1 ORDER BY {PLAYLIST_ORDER} LIMIT ?2 OFFSET ?3"
    ))?;
    let offset = if limit.is_some() { offset } else { 0 };
    let rows = statement.query_map(params![playlist_id, limit.unwrap_or(-1), offset], |row| {
        row.get(0)
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum SongKeyId<'a> {
    Integer(i64),
    Text(#[serde(borrow)] std::borrow::Cow<'a, str>),
}

#[derive(serde::Deserialize)]
struct SongIdentity<'a> {
    #[serde(borrow)]
    id: SongKeyId<'a>,
    #[serde(borrow, rename = "type")]
    source: std::borrow::Cow<'a, str>,
    #[serde(borrow)]
    hash: Option<std::borrow::Cow<'a, str>>,
    #[serde(borrow, rename = "trackId")]
    track_id: Option<std::borrow::Cow<'a, str>>,
}

pub fn live_library_song_keys(path: impl AsRef<Path>, playlist_id: i64) -> Result<Vec<String>> {
    let connection = open_live(path)?;
    let mut statement = connection.prepare(&format!(
        "SELECT s.song_json FROM playlist_songs p JOIN songs s USING(song_id, source)
         WHERE p.playlist_id = ?1 ORDER BY {PLAYLIST_ORDER}"
    ))?;
    let mut rows = statement.query([playlist_id])?;
    let mut keys = Vec::new();
    while let Some(row) = rows.next()? {
        let json = row.get_ref(0)?.as_str().map_err(rusqlite::Error::from)?;
        // Read the payload identity, which also preserves the key used for older imports.
        // Unusual but valid legacy JSON is left to the host's JS coercion.
        let identity: SongIdentity<'_> = match serde_json::from_str(json) {
            Ok(identity) => identity,
            Err(error) if error.is_syntax() || error.is_eof() => continue,
            Err(error) => return Err(LibraryError::InvalidSong(error.to_string())),
        };
        if identity.source == "qs" {
            if let Some(track_id) = identity.track_id.filter(|id| !id.is_empty()) {
                keys.push(format!("{track_id}_qs"));
                continue;
            }
        }
        let id = match identity.id {
            SongKeyId::Integer(id) if id.unsigned_abs() > (1 << 53) - 1 => {
                return Err(LibraryError::InvalidSong("unsafe numeric song ID".into()));
            }
            SongKeyId::Integer(0) if identity.source == "kg" => {
                if let Some(hash) = identity
                    .hash
                    .as_deref()
                    .map(str::trim)
                    .filter(|hash| !hash.is_empty())
                {
                    keys.push(format!("0_kg_{}", hash.to_lowercase()));
                    continue;
                }
                "0".into()
            }
            SongKeyId::Integer(id) => id.to_string(),
            SongKeyId::Text(id) => id.into_owned(),
        };
        keys.push(format!("{id}_{}", identity.source));
    }
    Ok(keys)
}

/// `query` contains the host's normalized, lowercased terms separated by ASCII spaces.
pub fn live_playlist_page(
    path: impl AsRef<Path>,
    playlist_id: i64,
    query: &str,
    limit: u32,
    offset: u32,
    locate: Option<(i64, &str)>,
) -> Result<IndexedPlaylistPage> {
    let mut connection = open_live(path)?;
    if !query.is_empty() {
        connection.create_scalar_function(
            "kunyin_lower",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| Ok(ctx.get_raw(0).as_str().unwrap_or_default().to_lowercase()),
        )?;
    }

    let mut from = String::from(
        " FROM playlist_songs p JOIN songs s USING(song_id, source)
          WHERE p.playlist_id = ?1 AND json_valid(s.song_json)",
    );
    let mut values = vec![Value::Integer(playlist_id)];
    if !query.is_empty() {
        for term in query.split(' ').take(16) {
            values.push(term.to_owned().into());
            let slot = values.len();
            from.push_str(" AND (");
            for (index, field) in ["title", "artist", "album"].into_iter().enumerate() {
                if index > 0 {
                    from.push_str(" OR ");
                }
                write!(
                    from,
                    "instr(kunyin_lower(IIF(json_valid(s.song_json), json_extract(s.song_json, '$.{field}'), NULL)), ?{slot})"
                )
                .expect("write SQL string");
            }
            from.push(')');
        }
    }

    let transaction = connection.transaction()?;
    let total = transaction.query_row(
        &format!("SELECT count(*){from}"),
        params_from_iter(&values),
        |row| row.get(0),
    )?;
    let position = if let Some((song_id, source)) = locate {
        let count = values.len();
        values.push(song_id.into());
        values.push(source.to_owned().into());
        let position = transaction
            .query_row(
                &format!(
                    "SELECT idx FROM (SELECT p.song_id, p.source,
                        row_number() OVER (ORDER BY {PLAYLIST_ORDER}) - 1 AS idx {from})
                     WHERE song_id = ?{} AND source = ?{}",
                    count + 1,
                    count + 2
                ),
                params_from_iter(&values),
                |row| row.get(0),
            )
            .optional()?;
        values.truncate(count);
        position
    } else {
        None
    };
    let songs = if limit == 0 {
        Vec::new()
    } else {
        let count = values.len();
        values.push(i64::from(limit).into());
        values.push(i64::from(offset).into());
        let mut statement = transaction.prepare(&format!(
            "SELECT s.song_json{from} ORDER BY {PLAYLIST_ORDER} LIMIT ?{} OFFSET ?{}",
            count + 1,
            count + 2
        ))?;
        let rows = statement.query_map(params_from_iter(&values), |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    transaction.commit()?;
    Ok(IndexedPlaylistPage {
        songs,
        total,
        position,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_reads_preserve_electron_v9_and_see_committed_wal_rows() {
        let directory =
            std::env::temp_dir().join(format!("aurora-library-live-v9-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("library.sqlite");
        let mut writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 PRAGMA wal_autocheckpoint=0;
                 PRAGMA user_version=9;
                 CREATE TABLE songs (song_id INTEGER NOT NULL, source TEXT NOT NULL,
                     song_json TEXT NOT NULL, PRIMARY KEY(song_id, source));
                 CREATE TABLE playlist_songs (playlist_id INTEGER NOT NULL, song_id INTEGER NOT NULL,
                     source TEXT NOT NULL, added_at INTEGER NOT NULL, position INTEGER NOT NULL,
                     PRIMARY KEY(playlist_id, song_id, source));
                 CREATE INDEX idx_playlist_songs_order ON playlist_songs(playlist_id, position, song_id, source);
                 CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY, name TEXT NOT NULL,
                     created_at INTEGER NOT NULL, remote_source TEXT, remote_id TEXT,
                     auto_refresh INTEGER NOT NULL, is_system INTEGER NOT NULL, system_kind TEXT,
                     sort_order INTEGER NOT NULL);
                 INSERT INTO playlists VALUES (5, 'Favorites', 1, NULL, NULL, 0, 1, 'favorites', 0),
                     (6, 'Remote', 8, 'qq', '012', 1, 0, NULL, 1),
                     (7, 'First custom', 2, NULL, NULL, 0, 0, NULL, 0);
                 INSERT INTO songs VALUES (1, 'wy', 'broken'),
                     (10, 'wy', '{\"id\":10,\"type\":\"wy\",\"title\":\"\u{0130}STANBUL\",\"album\":\"50%_\"}'),
                     (10, 'qq', '{\"id\":10,\"type\":\"qq\",\"title\":\"50%_\",\"artist\":\"\u{0130}stanbul\",\"cover\":\"qq.jpg\"}');
                 INSERT INTO playlist_songs VALUES (5, 10, 'wy', 3, 3), (5, 10, 'qq', 2, 3),
                     (5, 1, 'wy', 1, 1), (5, 999, 'wy', 0, 0), (6, 10, 'qq', 4, 0);",
            )
            .unwrap();

        let playlists = live_library_playlists(&path).unwrap();
        assert_eq!(
            playlists.iter().map(|item| item.id).collect::<Vec<_>>(),
            [5, 7, 6]
        );
        assert_eq!(playlists[0].song_count, 4);
        assert_eq!(playlists[0].cover_url, None);
        assert_eq!(playlists[2].cover_url.as_deref(), Some("qq.jpg"));
        assert_eq!(playlists[2].remote_id.as_deref(), Some("012"));
        assert!(playlists[2].auto_refresh);

        let songs = live_library_songs(&path, 5, None, 99).unwrap();
        assert_eq!(songs.len(), 3);
        assert_eq!(songs[0], "broken");
        assert!(songs[1].contains("\"type\":\"qq\""));
        assert_eq!(
            live_library_songs(&path, 5, Some(1), 0).unwrap(),
            ["broken"]
        );
        assert_eq!(
            live_library_songs(&path, 5, Some(-1), 1).unwrap(),
            songs[1..]
        );

        let query = "i\u{0307}stanbul 50%_";
        let first = live_playlist_page(&path, 5, query, 1, 0, Some((10, "wy"))).unwrap();
        assert_eq!((first.total, first.position), (2, Some(1)));
        assert_eq!(first.songs, songs[1..2]);
        let locate_only = live_playlist_page(&path, 5, query, 0, 5, Some((1, "wy"))).unwrap();
        assert_eq!((locate_only.total, locate_only.position), (2, None));
        assert!(locate_only.songs.is_empty());
        assert_eq!(
            live_playlist_page(&path, 5, "51%_", 1, 0, None)
                .unwrap()
                .total,
            0
        );

        let transaction = writer.transaction().unwrap();
        transaction
            .execute_batch(
                "INSERT INTO songs VALUES (20, 'wy', '{\"id\":20,\"type\":\"wy\"}');
                 INSERT INTO playlist_songs VALUES (5, 20, 'wy', 5, 4);",
            )
            .unwrap();
        let before_commit = live_playlist_page(&path, 5, "", 1, 2, Some((20, "wy"))).unwrap();
        assert_eq!((before_commit.total, before_commit.position), (2, None));
        assert!(before_commit.songs.is_empty());
        transaction.commit().unwrap();
        let after_commit = live_playlist_page(&path, 5, "", 1, 2, Some((20, "wy"))).unwrap();
        assert_eq!((after_commit.total, after_commit.position), (3, Some(2)));
        assert_eq!(after_commit.songs, [r#"{"id":20,"type":"wy"}"#]);
        let version: i64 = writer
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 9);
        let search_tables: i64 = writer
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE name LIKE 'song_search%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(search_tables, 0);
        let read_only = open_live(&path).unwrap();
        assert!(read_only.execute("DELETE FROM songs", []).is_err());
        drop((read_only, writer));
        std::fs::remove_dir_all(directory).unwrap();
    }
}
