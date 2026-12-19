use rusqlite::{params, Connection};
use serde::Serialize;

use super::Result;

const MAX_PAGE_SIZE: u32 = 200;

/// One recorded play event paired with the stored `MusicItem` snapshot.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayHistoryItem {
    pub id: i64,
    pub item: serde_json::Value,
    pub played_at: i64,
    pub duration_ms: i64,
    pub played_ms: i64,
    pub completion: f64,
    pub skipped: i64,
}

/// A page of play events ordered by their insertion id, newest first.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayHistoryPage {
    pub items: Vec<PlayHistoryItem>,
    pub next_cursor: Option<i64>,
    pub has_more: bool,
}

/// Read recent play events without depending on playlist membership.
///
/// `before_id` is an exclusive event-id cursor. The cursor advances over every
/// scanned event, including rows with missing songs or invalid JSON, so a bad
/// row cannot prevent callers from reaching older valid events.
pub fn recent_play_history(
    connection: &Connection,
    before_id: Option<i64>,
    limit: u32,
) -> Result<PlayHistoryPage> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let mut statement = connection.prepare_cached(
        "SELECT e.id, e.played_at, e.duration_ms, e.played_ms, e.completion,
                e.skipped, s.song_json
         FROM play_events e
         LEFT JOIN songs s ON s.song_id = e.song_id AND s.source = e.source
         WHERE (?1 IS NULL OR e.id < ?1)
         ORDER BY e.id DESC
         LIMIT ?2",
    )?;
    let fetch_limit = i64::from(limit) + 1;
    let rows = statement.query_map(params![before_id, fetch_limit], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, f64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, Option<String>>(6)?,
        ))
    })?;
    let mut scanned = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    let has_more = scanned.len() > limit as usize;
    scanned.truncate(limit as usize);
    let next_cursor = if has_more {
        scanned.last().map(|row| row.0)
    } else {
        None
    };

    let mut items = Vec::with_capacity(scanned.len());
    for (id, played_at, duration_ms, played_ms, completion, skipped, song_json) in scanned {
        let Some(item) = song_json
            .as_deref()
            .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
            .filter(serde_json::Value::is_object)
        else {
            continue;
        };

        items.push(PlayHistoryItem {
            id,
            item,
            played_at,
            duration_ms,
            played_ms,
            completion,
            skipped,
        });
    }

    Ok(PlayHistoryPage {
        items,
        next_cursor,
        has_more,
    })
}

#[cfg(test)]
mod tests {
    use rusqlite::{params, Connection};

    use super::recent_play_history;

    fn connection_with_history() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE songs (
                   song_id INTEGER NOT NULL,
                   source TEXT NOT NULL,
                   song_json TEXT NOT NULL,
                   PRIMARY KEY(song_id, source)
                 );
                 CREATE TABLE play_events (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   song_id INTEGER NOT NULL,
                   source TEXT NOT NULL,
                   played_at INTEGER NOT NULL,
                   duration_ms INTEGER NOT NULL,
                   played_ms INTEGER NOT NULL,
                   completion REAL NOT NULL DEFAULT 0,
                   skipped INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
        connection
    }

    fn insert_song(connection: &Connection, id: i64, json: &str) {
        connection
            .execute(
                "INSERT INTO songs (song_id, source, song_json) VALUES (?1, 'wy', ?2)",
                params![id, json],
            )
            .unwrap();
    }

    fn insert_event(connection: &Connection, song_id: i64, played_at: i64) {
        connection
            .execute(
                "INSERT INTO play_events
                   (song_id, source, played_at, duration_ms, played_ms, completion, skipped)
                 VALUES (?1, 'wy', ?2, 240000, 180000, 0.75, 1)",
                params![song_id, played_at],
            )
            .unwrap();
    }

    #[test]
    fn pages_by_event_id_and_preserves_event_fields() {
        let connection = connection_with_history();
        insert_song(&connection, 1, r#"{"id":1,"type":"wy","title":"First"}"#);
        insert_event(&connection, 1, 100);
        insert_event(&connection, 1, 200);
        insert_event(&connection, 1, 300);

        let page = recent_play_history(&connection, None, 2).unwrap();
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].id, 3);
        assert_eq!(page.items[0].played_at, 300);
        assert_eq!(page.items[0].duration_ms, 240_000);
        assert_eq!(page.items[0].played_ms, 180_000);
        assert_eq!(page.items[0].completion, 0.75);
        assert_eq!(page.items[0].skipped, 1);
        assert_eq!(page.items[0].item["title"], "First");
        assert_eq!(page.next_cursor, Some(2));
        assert!(page.has_more);

        let older = recent_play_history(&connection, page.next_cursor, 2).unwrap();
        assert_eq!(older.items.len(), 1);
        assert_eq!(older.items[0].id, 1);
        assert!(!older.has_more);
        assert_eq!(older.next_cursor, None);
    }

    #[test]
    fn advances_cursor_across_missing_songs_and_invalid_json() {
        let connection = connection_with_history();
        insert_song(&connection, 1, r#"{"id":1,"type":"wy","title":"Valid"}"#);
        insert_song(&connection, 2, "not json");
        insert_event(&connection, 1, 100);
        insert_event(&connection, 2, 200);
        insert_event(&connection, 99, 300);
        insert_event(&connection, 1, 400);
        insert_event(&connection, 1, 500);

        let first = recent_play_history(&connection, None, 3).unwrap();
        assert_eq!(
            first.items.iter().map(|item| item.id).collect::<Vec<_>>(),
            [5, 4]
        );
        assert_eq!(first.next_cursor, Some(3));
        assert!(first.has_more);

        let second = recent_play_history(&connection, first.next_cursor, 3).unwrap();
        assert_eq!(
            second.items.iter().map(|item| item.id).collect::<Vec<_>>(),
            [1]
        );
        assert_eq!(second.next_cursor, None);
        assert!(!second.has_more);
    }

    #[test]
    fn clamps_page_size_to_a_bounded_range() {
        let connection = connection_with_history();
        insert_song(&connection, 1, r#"{"id":1,"type":"wy","title":"Track"}"#);
        for played_at in 0..205 {
            insert_event(&connection, 1, played_at);
        }

        let page = recent_play_history(&connection, None, u32::MAX).unwrap();
        assert_eq!(page.items.len(), 200);
        assert_eq!(page.next_cursor, Some(6));
        assert!(page.has_more);
    }
}
