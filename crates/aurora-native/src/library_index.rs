use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;

pub struct PrepareLibraryIndex {
    path: String,
}

impl Task for PrepareLibraryIndex {
    type Output = (i64, i64, i64);
    type JsValue = Vec<i64>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let library = aurora_library::Library::open(&self.path).map_err(library_error)?;
        let connection = library.connection();
        let count = |query| {
            connection
                .query_row(query, [], |row| row.get(0))
                .map_err(|error| napi::Error::from_reason(error.to_string()))
        };
        Ok((
            count("SELECT count(*) FROM songs WHERE json_valid(song_json)")?,
            count("SELECT count(*) FROM song_search_fields")?,
            count(
                "SELECT count(*) FROM songs s JOIN song_search_fields f USING(song_id, source)
                 WHERE json_valid(s.song_json)",
            )?,
        ))
    }

    fn resolve(
        &mut self,
        _env: Env,
        (raw, indexed, matched): Self::Output,
    ) -> napi::Result<Self::JsValue> {
        Ok(vec![raw, indexed, matched])
    }
}

#[napi(js_name = "prepareLibraryIndex", ts_return_type = "Promise<number[]>")]
pub fn prepare_library_index(path: String) -> AsyncTask<PrepareLibraryIndex> {
    AsyncTask::new(PrepareLibraryIndex { path })
}

pub struct ReadLibraryPage {
    path: String,
    playlist_id: i64,
    query: String,
    limit: u32,
    offset: u32,
    song_id: Option<i64>,
    source: Option<String>,
}

impl Task for ReadLibraryPage {
    type Output = aurora_library::IndexedPlaylistPage;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_library::indexed_playlist_page(
            &self.path,
            self.playlist_id,
            &self.query,
            self.limit,
            self.offset,
            self.song_id.zip(self.source.as_deref()),
        )
        .map_err(library_error)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        serde_json::to_string(&output).map_err(|error| napi::Error::from_reason(error.to_string()))
    }
}

#[napi(js_name = "readLibraryPage", ts_return_type = "Promise<string>")]
pub fn read_library_page(
    path: String,
    playlist_id: i64,
    query: String,
    limit: u32,
    offset: u32,
    song_id: Option<i64>,
    source: Option<String>,
) -> AsyncTask<ReadLibraryPage> {
    AsyncTask::new(ReadLibraryPage {
        path,
        playlist_id,
        query,
        limit,
        offset,
        song_id,
        source,
    })
}

enum LiveQuery {
    Playlists,
    SongKeys {
        playlist_id: i64,
    },
    Songs {
        playlist_id: i64,
        limit: Option<i64>,
        offset: i64,
    },
    Page {
        playlist_id: i64,
        query: String,
        limit: u32,
        offset: u32,
        song_id: Option<i64>,
        source: Option<String>,
    },
}

pub struct ReadLiveLibrary {
    path: String,
    query: LiveQuery,
}

impl Task for ReadLiveLibrary {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        match &self.query {
            LiveQuery::Playlists => serde_json::to_string(
                &aurora_library::live_library_playlists(&self.path).map_err(library_error)?,
            ),
            LiveQuery::SongKeys { playlist_id } => serde_json::to_string(
                &aurora_library::live_library_song_keys(&self.path, *playlist_id)
                    .map_err(library_error)?,
            ),
            LiveQuery::Songs {
                playlist_id,
                limit,
                offset,
            } => serde_json::to_string(
                &aurora_library::live_library_songs(&self.path, *playlist_id, *limit, *offset)
                    .map_err(library_error)?,
            ),
            LiveQuery::Page {
                playlist_id,
                query,
                limit,
                offset,
                song_id,
                source,
            } => serde_json::to_string(
                &aurora_library::live_playlist_page(
                    &self.path,
                    *playlist_id,
                    query,
                    *limit,
                    *offset,
                    song_id.zip(source.as_deref()),
                )
                .map_err(library_error)?,
            ),
        }
        .map_err(|error| napi::Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(
    js_name = "readLiveLibraryPlaylists",
    ts_return_type = "Promise<string>"
)]
pub fn read_live_library_playlists(path: String) -> AsyncTask<ReadLiveLibrary> {
    AsyncTask::new(ReadLiveLibrary {
        path,
        query: LiveQuery::Playlists,
    })
}

#[napi(js_name = "readLiveLibrarySongs", ts_return_type = "Promise<string>")]
pub fn read_live_library_songs(
    path: String,
    playlist_id: i64,
    limit: Option<i64>,
    offset: Option<i64>,
) -> AsyncTask<ReadLiveLibrary> {
    AsyncTask::new(ReadLiveLibrary {
        path,
        query: LiveQuery::Songs {
            playlist_id,
            limit,
            offset: offset.unwrap_or(0),
        },
    })
}

#[napi(
    js_name = "readLiveLibrarySongKeys",
    ts_return_type = "Promise<string>"
)]
pub fn read_live_library_song_keys(path: String, playlist_id: i64) -> AsyncTask<ReadLiveLibrary> {
    AsyncTask::new(ReadLiveLibrary {
        path,
        query: LiveQuery::SongKeys { playlist_id },
    })
}

#[napi(js_name = "readLiveLibraryPage", ts_return_type = "Promise<string>")]
pub fn read_live_library_page(
    path: String,
    playlist_id: i64,
    query: String,
    limit: u32,
    offset: u32,
    song_id: Option<i64>,
    source: Option<String>,
) -> AsyncTask<ReadLiveLibrary> {
    AsyncTask::new(ReadLiveLibrary {
        path,
        query: LiveQuery::Page {
            playlist_id,
            query,
            limit,
            offset,
            song_id,
            source,
        },
    })
}

pub(crate) fn library_error(error: aurora_library::LibraryError) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}

pub struct ReplaceLivePlaylistSongs {
    path: String,
    playlist_id: i64,
    songs_json: String,
    added_at: i64,
}

impl Task for ReplaceLivePlaylistSongs {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_library::replace_live_playlist_songs(
            &self.path,
            self.playlist_id,
            &self.songs_json,
            self.added_at,
        )
        .map_err(library_error)
    }

    fn resolve(&mut self, _env: Env, (): Self::Output) -> napi::Result<Self::JsValue> {
        Ok(())
    }
}

#[napi(js_name = "replaceLivePlaylistSongs", ts_return_type = "Promise<void>")]
pub fn replace_live_playlist_songs(
    path: String,
    playlist_id: i64,
    songs_json: String,
    added_at: i64,
) -> AsyncTask<ReplaceLivePlaylistSongs> {
    AsyncTask::new(ReplaceLivePlaylistSongs {
        path,
        playlist_id,
        songs_json,
        added_at,
    })
}

pub struct AddLivePlaylistSongs {
    path: String,
    playlist_id: i64,
    songs_json: String,
    added_at: i64,
    at_top: bool,
}

impl Task for AddLivePlaylistSongs {
    type Output = Vec<u32>;
    type JsValue = Vec<u32>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_library::add_live_playlist_songs(
            &self.path,
            self.playlist_id,
            &self.songs_json,
            self.added_at,
            self.at_top,
        )
        .map_err(library_error)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(js_name = "addLivePlaylistSongs", ts_return_type = "Promise<number[]>")]
pub fn add_live_playlist_songs(
    path: String,
    playlist_id: i64,
    songs_json: String,
    added_at: i64,
    at_top: bool,
) -> AsyncTask<AddLivePlaylistSongs> {
    AsyncTask::new(AddLivePlaylistSongs {
        path,
        playlist_id,
        songs_json,
        added_at,
        at_top,
    })
}

/// Copy the live WAL database and build the search index into the snapshot in one worker task.
pub struct SnapshotLiveLibraryIndex {
    source: String,
    destination: String,
}

impl Task for SnapshotLiveLibraryIndex {
    type Output = (i64, i64, i64);
    type JsValue = Vec<i64>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_library::snapshot_live_library_index(&self.source, &self.destination)
            .map_err(library_error)
    }

    fn resolve(
        &mut self,
        _env: Env,
        (raw, indexed, matched): Self::Output,
    ) -> napi::Result<Self::JsValue> {
        Ok(vec![raw, indexed, matched])
    }
}

#[napi(
    js_name = "snapshotLiveLibraryIndex",
    ts_return_type = "Promise<number[]>"
)]
pub fn snapshot_live_library_index(
    source_path: String,
    dest_path: String,
) -> AsyncTask<SnapshotLiveLibraryIndex> {
    AsyncTask::new(SnapshotLiveLibraryIndex {
        source: source_path,
        destination: dest_path,
    })
}
