//! Node-API adapters for synchronous local-library writes and write sessions.

use napi_derive::napi;

use crate::library_index::library_error;

/// Run one JSON-described library write command and return its JSON envelope.
#[napi(js_name = "executeLiveLibraryWrite")]
pub fn execute_live_library_write(
    path: String,
    session_id: Option<i64>,
    op: String,
    args_json: String,
) -> String {
    aurora_library::execute_live_command(&path, session_id, &op, &args_json)
}

/// Open a `BEGIN IMMEDIATE` write session used by multi-statement batches.
#[napi(js_name = "beginLiveLibraryWrite")]
pub fn begin_live_library_write(path: String) -> napi::Result<i64> {
    aurora_library::begin_live_session(&path).map_err(library_error)
}

/// Commit an active write session.
#[napi(js_name = "commitLiveLibraryWrite")]
pub fn commit_live_library_write(session_id: i64) -> napi::Result<bool> {
    aurora_library::finish_live_session(session_id, true)
        .map(|()| true)
        .map_err(library_error)
}

/// Roll back an active write session.
#[napi(js_name = "rollbackLiveLibraryWrite")]
pub fn rollback_live_library_write(session_id: i64) -> napi::Result<bool> {
    aurora_library::finish_live_session(session_id, false)
        .map(|()| true)
        .map_err(library_error)
}

/// Close pooled Rust writers so the database files can be removed on Windows.
#[napi(js_name = "closeLiveLibraryConnections")]
pub fn close_live_library_connections() {
    aurora_library::close_live_connections();
}
