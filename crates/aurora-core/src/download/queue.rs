//! Pure download queue state-machine, scheduling and segmented-range planning.
//!
//! IO (network bodies, filesystem, AbortController handles and persistence
//! timers) stays in `src/main/modules/download/manager.ts`; these planners decide
//! which tasks start, what state patches to apply and which byte ranges to fetch.

use serde::Deserialize;
use serde_json::{json, Value};

pub const DOWNLOAD_STATUSES: [&str; 5] =
    ["waiting", "downloading", "paused", "completed", "failed"];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueTaskInfo {
    pub task_key: String,
    pub status: String,
    #[serde(default)]
    pub has_controller: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleInput {
    pub tasks: Vec<QueueTaskInfo>,
    pub max_concurrent: i64,
}

/// Mirrors `scheduleNext`: count currently downloading tasks once, then pick
/// `waiting` tasks (in insertion order, skipping any with an active controller)
/// until `running >= max(1, maxConcurrent)`.
pub fn plan_queue_schedule(input: &ScheduleInput) -> Value {
    let max_concurrent = input.max_concurrent.max(1);
    let mut running = input
        .tasks
        .iter()
        .filter(|t| t.status == "downloading")
        .count() as i64;
    let mut start = Vec::new();
    for task in &input.tasks {
        if running >= max_concurrent {
            break;
        }
        if task.status != "waiting" || task.has_controller {
            continue;
        }
        start.push(Value::String(task.task_key.clone()));
        running += 1;
    }
    json!({ "start": start })
}

/// Valid status transitions for queue control operations.
/// Action names match the exported manager helpers (`pause`, `resume`, `retry`, `remove`, `clearCompleted`).
pub fn is_valid_queue_action(action: &str) -> bool {
    matches!(
        action,
        "pause" | "resume" | "retry" | "remove" | "clearCompleted"
    )
}

/// Compute the state patch for a single task given a queue control action.
/// Returns `{"changed": bool, "patch": {...} | null, "remove": bool}`.
pub fn plan_task_transition(status: &str, action: &str) -> Value {
    match action {
        "pause" => {
            if status == "downloading" || status == "waiting" {
                json!({ "changed": true, "remove": false, "patch": { "status": "paused", "speedBytesPerSec": 0 } })
            } else {
                json!({ "changed": false, "remove": false, "patch": null })
            }
        }
        "resume" => {
            if status == "paused" {
                json!({ "changed": true, "remove": false, "patch": { "status": "waiting", "speedBytesPerSec": 0 } })
            } else {
                json!({ "changed": false, "remove": false, "patch": null })
            }
        }
        "retry" => {
            if status == "failed" {
                json!({ "changed": true, "remove": false, "patch": { "status": "waiting", "speedBytesPerSec": 0, "errorMessage": "" } })
            } else {
                json!({ "changed": false, "remove": false, "patch": null })
            }
        }
        "remove" | "clearCompleted" => json!({ "changed": true, "remove": true, "patch": null }),
        _ => json!({ "changed": false, "remove": false, "patch": null }),
    }
}

/// Normalize persisted tasks on startup (`loadTasks`): downloading -> waiting
/// with zero progress/downloadedBytes. Returns list of normalized statuses.
pub fn plan_load_tasks(tasks: &[Value]) -> Value {
    let out: Vec<Value> = tasks
        .iter()
        .map(|task| {
            let status = task
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("waiting");
            let mut item = task.clone();
            if status == "downloading" {
                if let Some(map) = item.as_object_mut() {
                    map.insert("status".into(), Value::String("waiting".into()));
                    map.insert("progress".into(), json!(0));
                    map.insert("downloadedBytes".into(), json!(0));
                }
            }
            item
        })
        .collect();
    Value::Array(out)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentPlanInput {
    pub total_bytes: f64,
    #[serde(default)]
    pub segment_bytes: Option<u64>,
}

pub const DEFAULT_SEGMENT_BYTES: u64 = 1024 * 1024;
pub const DEFAULT_MAX_SEGMENT_BYTES: u64 = 4 * 1024 * 1024 * 1024;
pub const MIN_SEGMENTED_BYTES: u64 = 2 * 1024 * 1024;

/// Plan `[start, end]` byte ranges for multi-connection download given total size.
pub fn plan_segment_ranges(input: &SegmentPlanInput) -> Value {
    let seg = input.segment_bytes.unwrap_or(DEFAULT_SEGMENT_BYTES).max(1);
    let total = if input.total_bytes.is_finite() && input.total_bytes > 0.0 {
        input.total_bytes.trunc() as u64
    } else {
        0
    };
    let mut ranges = Vec::new();
    let mut start = 0_u64;
    while start < total {
        let end = start.saturating_add(seg).saturating_sub(1).min(total - 1);
        ranges.push(json!([start, end]));
        start = start.saturating_add(seg);
    }
    json!({
        "ranges": ranges,
        "segmentBytes": seg,
        "totalBytes": total
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShouldSegmentInput {
    pub resume_from: f64,
    pub fallback_total: f64,
    pub probe_unknown_size: bool,
    #[serde(default)]
    pub max_bytes: Option<f64>,
}

/// Mirrors `downloadToFile`'s precondition for trying a fresh ranged transfer.
pub fn should_try_segmented(input: &ShouldSegmentInput) -> bool {
    let offset = input.resume_from.max(0.0);
    if offset != 0.0 {
        return false;
    }
    let max_bytes = input.max_bytes.unwrap_or(DEFAULT_MAX_SEGMENT_BYTES as f64);
    let fb = input.fallback_total;
    (fb >= MIN_SEGMENTED_BYTES as f64 || (fb == 0.0 && input.probe_unknown_size)) && fb <= max_bytes
}
