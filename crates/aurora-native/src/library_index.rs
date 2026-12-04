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

fn library_error(error: aurora_library::LibraryError) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}
