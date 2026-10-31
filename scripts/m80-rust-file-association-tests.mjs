import fs from 'node:fs'
import path from 'node:path'

const root = process.env.M80_FIXTURE_ROOT ? path.resolve(process.env.M80_FIXTURE_ROOT) : process.cwd()
const main = fs.readFileSync(path.join(root, 'crates/aurora-app/src/main.rs'), 'utf8')
const app = fs.readFileSync(path.join(root, 'crates/aurora-app/src/lib.rs'), 'utf8')
const installer = fs.readFileSync(path.join(root, 'crates/aurora-app/installer/kunyin-rust-setup.nsi'), 'utf8')
const window = fs.readFileSync(path.join(root, 'crates/aurora-app/src/window.rs'), 'utf8')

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

check('Windows startup reads lossless argv with args_os', main.includes('env::args_os()'))
check('launch parser retains positional audio path as PathBuf', main.includes('audio_file: Option<PathBuf>') && main.includes('PathBuf::from(arg)'))
check('existing diagnostics and light-theme flags remain parsed', ['--version', '--self-check', '--audio-info', '--light'].every(flag => main.includes(flag)))
check('main passes the received file path into app startup', main.includes('app.open_audio_file(&path)'))
check('app startup reaches local playback and stores visible errors', app.includes('self.state.open_local_file(path)') && app.includes('self.state.playback_error = Some(error.clone())'))
check('player bar renders startup playback errors', window.includes('app.state.playback_error.as_deref()'))
check('missing-file failure is tested without an audio device', app.includes('missing_startup_audio_path_is_reported_without_audio_device'))
check('argv tests cover spaces and non-Unicode paths', main.includes('launch_args_preserve_audio_paths_with_spaces_and_flags') && main.includes('launch_args_retain_non_unicode_file_paths'))
check('installer association passes a quoted file path', installer.includes('"%1"'))

console.log(`M80 Rust file association: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
