use std::path::Path;

use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;
use rusqlite::{Connection, OpenFlags};

pub struct ReadRecentPlayHistory {
    path: String,
    before_id: Option<i64>,
    limit: u32,
}

impl Task for ReadRecentPlayHistory {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let connection = Connection::open_with_flags(
            Path::new(&self.path),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| napi::Error::from_reason(error.to_string()))?;
        let page = aurora_library::recent_play_history(&connection, self.before_id, self.limit)
            .map_err(|error| napi::Error::from_reason(error.to_string()))?;
        serde_json::to_string(&page).map_err(|error| napi::Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, page_json: String) -> napi::Result<Self::JsValue> {
        Ok(page_json)
    }
}

#[napi(js_name = "readRecentPlayHistory", ts_return_type = "Promise<string>")]
pub fn read_recent_play_history(
    path: String,
    before_id: Option<i64>,
    limit: u32,
) -> AsyncTask<ReadRecentPlayHistory> {
    AsyncTask::new(ReadRecentPlayHistory {
        path,
        before_id,
        limit,
    })
}
