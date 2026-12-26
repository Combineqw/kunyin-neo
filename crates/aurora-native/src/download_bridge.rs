//! Node-API adapters for download naming, album-folder grouping and queue planning (MR-05).

use aurora_core::download::naming::{
    self, AlbumSubDirOptions, DiscInfo, ExtOptions, TrackFileNameOptions,
};
use aurora_core::download::queue::{self, ScheduleInput, SegmentPlanInput, ShouldSegmentInput};
use napi_derive::napi;
use serde_json::Value;

#[napi(js_name = "downloadSanitizeName")]
pub fn download_sanitize_name(name: String) -> String {
    naming::sanitize_download_name(&name)
}

#[napi(js_name = "downloadBuildAlbumSubDir")]
pub fn download_build_album_sub_dir(input_json: String) -> napi::Result<String> {
    let opts: AlbumSubDirOptions =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(naming::build_album_sub_dir(&opts))
}

#[napi(js_name = "downloadResolveAlbumAudioSummary")]
pub fn download_resolve_album_audio_summary(tasks_json: String) -> napi::Result<String> {
    let tasks: Vec<Value> =
        serde_json::from_str(&tasks_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(naming::resolve_album_audio_summary(&tasks).to_string())
}

#[napi(js_name = "downloadSanitizeDiscFolder")]
pub fn download_sanitize_disc_folder(input_json: String) -> napi::Result<String> {
    let disc: DiscInfo =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(naming::sanitize_disc_folder_name(&disc))
}

#[napi(js_name = "downloadRequiresAudioInspection")]
pub fn download_requires_audio_inspection(style: String, custom_template: Option<String>) -> bool {
    naming::requires_audio_inspection(&style, custom_template.as_deref())
}

#[napi(js_name = "downloadBuildTrackFileName")]
pub fn download_build_track_file_name(input_json: String) -> napi::Result<String> {
    let opts: TrackFileNameOptions =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(naming::build_track_file_name(&opts))
}

#[napi(js_name = "downloadExtForQuality")]
pub fn download_ext_for_quality(
    quality_id: String,
    source: String,
    options_json: String,
) -> napi::Result<String> {
    let opts: ExtOptions = if options_json.trim().is_empty() {
        ExtOptions {
            qq_master_super_resolution: false,
            apple_alac_to_flac: false,
            codec: None,
            hsr_mode: None,
            apple_stream: false,
            cenc: false,
            direct_m4a: false,
        }
    } else {
        serde_json::from_str(&options_json).map_err(|e| napi::Error::from_reason(e.to_string()))?
    };
    Ok(naming::ext_for_quality(&quality_id, &source, &opts).to_string())
}

#[napi(js_name = "downloadPlanQueueSchedule")]
pub fn download_plan_queue_schedule(input_json: String) -> napi::Result<String> {
    let input: ScheduleInput =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(queue::plan_queue_schedule(&input).to_string())
}

#[napi(js_name = "downloadPlanTaskTransition")]
pub fn download_plan_task_transition(status: String, action: String) -> String {
    queue::plan_task_transition(&status, &action).to_string()
}

#[napi(js_name = "downloadPlanLoadTasks")]
pub fn download_plan_load_tasks(tasks_json: String) -> napi::Result<String> {
    let tasks: Vec<Value> =
        serde_json::from_str(&tasks_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(queue::plan_load_tasks(&tasks).to_string())
}

#[napi(js_name = "downloadPlanSegmentRanges")]
pub fn download_plan_segment_ranges(input_json: String) -> napi::Result<String> {
    let input: SegmentPlanInput =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(queue::plan_segment_ranges(&input).to_string())
}

#[napi(js_name = "downloadShouldTrySegmented")]
pub fn download_should_try_segmented(input_json: String) -> napi::Result<bool> {
    let input: ShouldSegmentInput =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(queue::should_try_segmented(&input))
}
