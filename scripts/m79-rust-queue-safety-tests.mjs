import fs from "node:fs"
import path from "node:path"

const root = process.env.M79_FIXTURE_ROOT ? path.resolve(process.env.M79_FIXTURE_ROOT) : process.cwd()
const statePath = path.join(root, "crates", "aurora-app", "src", "state.rs")
const windowPath = path.join(root, "crates", "aurora-app", "src", "window.rs")
const state = fs.readFileSync(statePath, "utf8")
const window = fs.readFileSync(windowPath, "utf8")

let pass = 0
let fail = 0

function check(name, condition) {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}`)
  }
}

check("state queue entry point is present", state.includes("pub fn play_queue_at"))
check("state exposes previous and next transitions", state.includes("pub fn previous_track") && state.includes("pub fn next_track"))
check("natural end attempts automatic queue advance", state.includes("NativePlaybackStatus::Ended") && state.includes("self.next_track()"))
check("failed automatic transition is latched", state.includes("auto_advance_failure_index"))
check("fake backend regression covers native end", state.includes("fake_local_end_advances_without_audio_device"))
check("player bar wires previous control", window.includes("app.state.previous_track()"))
check("player bar wires next control", window.includes("app.state.next_track()"))
check("mini player no longer selects a fixed sample", !window.includes("let sample_songs = get_sample_tracks();"))
check("list rows pass queue context", (window.match(/play_queue_at\(/g) ?? []).length >= 6)

console.log(`M79 Rust queue safety: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
