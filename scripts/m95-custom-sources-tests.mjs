import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M95_FIXTURE_ROOT
  ? path.resolve(process.env.M95_FIXTURE_ROOT)
  : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app')
const sourceRoot = path.join(root, 'crates/aurora-source')
const read = (file) => fs.readFileSync(path.join(appRoot, file), 'utf8')
const windowSource = read('src/window.rs')
const manager = read('src/source_window.rs')
const registry = read('src/custom_sources.rs')
const remote = read('src/remote_audio.rs')
const lx = fs.readFileSync(path.join(sourceRoot, 'src/lib.rs'), 'utf8')
let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass++
    console.log('  ok   ' + name)
  } catch (error) {
    fail++
    console.log('  FAIL ' + name + ' -> ' + error.message)
  }
}

// Match the actual named Rust function and stop at the next function at the
// same indentation. Assertions must not accidentally match later tests/comments.
function rustFunction(source, name) {
  const start = new RegExp(
    `^([ \\t]*)(?:pub(?:\\([^)]*\\))?\\s+)?(?:unsafe\\s+)?(?:extern\\s+"[^"]+"\\s+)?fn ${name}\\b`,
    'm'
  ).exec(source)
  assert.ok(start, 'missing production function: ' + name)
  const tail = source.slice(start.index + start[0].length)
  const next = new RegExp(
    `^${start[1]}(?:pub(?:\\([^)]*\\))?\\s+)?(?:unsafe\\s+)?(?:extern\\s+"[^"]+"\\s+)?fn \\w+\\b`,
    'm'
  ).exec(tail)
  return source.slice(start.index, next ? start.index + start[0].length + next.index : undefined)
}

// 0. 判据：先核对真实 UI/四个平台的播放 worker，避免只测试独立解析器。
for (const source of ['kg', 'kw', 'qq', 'wy']) {
  check(`${source} 真实播放线程先经当前音源路由，再进入渐进播放`, () => {
    const worker = rustFunction(windowSource, `start_${source}_playback`)
    const spawn = worker.indexOf('.spawn(')
    const preferred = worker.indexOf('crate::custom_sources::resolve_preferred_url(')
    const stream = worker.indexOf('crate::remote_audio::stream_audio(')
    assert.ok(spawn >= 0 && preferred > spawn && stream > preferred)
    assert.match(worker, new RegExp(`resolve_preferred_url\\(\\s*"${source}"`))
    assert.match(worker, new RegExp(`lx_music_info\\(&track,\\s*"${source}"\\)`))
    if (source !== 'kg') {
      const credential = worker.indexOf('crate::credential_store::load_authst()')
      assert.ok(credential > preferred, 'built-in credential was read before custom routing')
      assert.match(worker.slice(preferred, credential), /\|\|\s*match\s*$/)
    }
  })
}

check('原生设置可打开音源管理，事件循环支持原生控件键盘导航', () => {
  assert.match(windowSource, /crate::source_window::open\(hwnd\)/)
  assert.match(windowSource, /crate::source_window::translate\(&msg\)/)
  assert.match(windowSource, /自定义音源管理/)
  const open = rustFunction(manager, 'open')
  assert.match(open, /"LISTBOX"/)
  assert.match(open, /"EDIT"/)
  assert.match(open, /WS_TABSTOP/)
  for (const action of [
    'IMPORT_FILE',
    'IMPORT_LINK',
    'ADD_HTTP',
    'ACTIVATE',
    'DISABLE',
    'REMOVE',
    'BUILTIN'
  ]) {
    assert.ok(open.includes(action), 'missing real manager control: ' + action)
  }
})

check('导入和初始化在后台执行，持久化成功后才替换窗口内状态', () => {
  const worker = rustFunction(manager, 'start_job')
  assert.match(worker, /manager\.registry\.clone\(\)/)
  assert.match(worker, /\.spawn\(move\s*\|\|\s*\{/)
  assert.match(worker, /job\(registry,\s*path\)/)
  assert.match(worker, /PostMessageW/)
  const procedure = rustFunction(manager, 'procedure')
  for (const operation of ['import_path', 'import_bytes', 'add_http']) {
    assert.match(
      procedure,
      new RegExp(`r\\.${operation}\\([^;]+\\)\\?;\\s*r\\.save\\(&path\\)\\?;`)
    )
  }
  assert.match(
    procedure,
    /Ok\(\(registry,\s*message\)\)\s*=>\s*\{\s*manager\.registry\s*=\s*registry/
  )
  assert.match(procedure, /Err\(error\)\s*=>\s*label\(manager\.status,\s*&error\)/)
  const imported = rustFunction(registry, 'import_bytes')
  assert.equal(
    (imported.match(/enabled:\s*false/g) || []).length,
    2,
    'HTTP and LX imports must both start disabled'
  )
  assert.match(imported, /crate::lx_source::inspect_script\(text\)/)
})

check('HTTP 和 LX 源进入真实解析器，内建卡密只在惰性回退闭包使用', () => {
  const preferred = rustFunction(registry, 'resolve_preferred_url')
  assert.match(preferred, /SourceRegistry::load_default\(\)\?/)
  assert.match(preferred, /resolve_with_registry\(/)
  const resolve = rustFunction(registry, 'resolve_with_registry')
  assert.match(resolve, /registry\.active_for\(platform\)\?/)
  assert.match(resolve, /else\s*\{\s*return built_in\(\)/)
  assert.match(resolve, /SourceKind::Http\s*\{\s*endpoint\s*\}/)
  assert.match(resolve, /crate::remote_audio::resolve_custom_http_url\(/)
  assert.match(resolve, /SourceKind::Lx\s*\{\s*script\s*\}/)
  assert.match(resolve, /crate::lx_source::resolve_script\(/)
  assert.match(resolve, /result\.map_err\(/)
  assert.doesNotMatch(resolve, /load_authst|currentAuthst|\.or_else\([^;]*built_in/)
  const http = rustFunction(remote, 'post_custom_http')
  assert.match(http, /"platform":\s*platform,\s*"musicId":\s*music_id,\s*"quality":\s*quality_id/)
  assert.doesNotMatch(http, /authst|load_authst/)
  const customHttp = rustFunction(remote, 'resolve_custom_http_url')
  assert.match(customHttp, /validate_endpoint\(endpoint\)\?/)
  assert.match(customHttp, /\.redirects\(0\)/)
  assert.match(customHttp, /\.timeout\(/)
})

const m95Tests = [
  'm95_http_import_is_inactive_until_selected_and_persists',
  'm95_import_validation_is_atomic',
  'm95_selection_disable_remove_and_platform_boundary',
  'm95_invalid_registry_does_not_silently_reset',
  'm95_lx_import_routes_to_real_script_without_builtin_credentials',
  'm95_custom_http_sends_public_fields_and_parses_actual_response',
  'm95_custom_http_refuses_redirect_and_untrusted_endpoint',
  'm95_custom_http_failure_and_encryption_are_not_silently_accepted'
]
const lxTests = [
  'lx_http_rejects_unsafe_request_before_network',
  'lx_script_inspection_executes_handshake_and_normalizes_tx',
  'lx_script_executes_promises_and_music_info',
  'lx_script_has_no_node_or_filesystem_apis',
  'lx_script_refuses_network_during_import',
  'lx_script_buffer_and_hash_helpers_are_real',
  'lx_script_request_callbacks_and_preflight_cancel_execute',
  'lx_script_rejects_invalid_or_unsafe_results',
  'lx_script_limits_request_count_and_handler_cpu',
  'lx_script_limits_size_cpu_memory_and_jobs'
]

check('生产模块保留 HTTP/注册表和 LX 的真实行为测试与资源约束', () => {
  for (const name of m95Tests) assert.match(registry + remote, new RegExp(`fn ${name}\\(\\)`))
  for (const name of lxTests) assert.match(lx, new RegExp(`fn ${name}\\(\\)`))
  assert.match(lx, /runtime\.set_memory_limit\(MEMORY_LIMIT\)/)
  assert.match(lx, /runtime\.set_interrupt_handler\(/)
  assert.match(lx, /runtime\.set_max_stack_size\(/)
  assert.match(lx, /if !allow_network\s*\{/)
  const validateUrl = rustFunction(lx, 'validate_https_url')
  assert.match(validateUrl, /parsed\.scheme\(\)\s*!=\s*"https"/)
  assert.match(validateUrl, /!parsed\.username\(\)\.is_empty\(\)/)
})

function runRust(filter, minimum, names, crateRoot = appRoot) {
  const installedCargo = path.join(os.homedir(), '.cargo/bin/cargo.exe')
  const cargo = process.env.CARGO || (fs.existsSync(installedCargo) ? installedCargo : 'cargo')
  const result = spawnSync(
    cargo,
    [
      'test',
      '--locked',
      '--manifest-path',
      path.join(crateRoot, 'Cargo.toml'),
      '--lib',
      filter,
      '--',
      '--nocapture'
    ],
    { cwd: root, encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024 }
  )
  const output = (result.stdout || '') + (result.stderr || '')
  if (result.error) throw result.error
  assert.equal(result.status, 0, output)
  const summary = /test result: ok\. (\d+) passed; 0 failed/.exec(output)
  assert.ok(summary && Number(summary[1]) >= minimum, 'too few real Rust behavior tests: ' + output)
  for (const name of names)
    assert.match(output, new RegExp(`test [^\\r\\n]*::${name} \\.{3} ok`), output)
}

// A fixture with broken wiring must fail before Cargo can accidentally exercise
// a different, intact checkout. Both successful groups must execute real tests.
if (fail === 0) {
  check('Rust 注册表/HTTP 真实 TCP 行为测试至少 8 项执行通过', () => runRust('m95_', 8, m95Tests))
  check('Rust LX 真实脚本、回调与资源限制至少 10 项执行通过', () =>
    runRust('tests::', 10, lxTests, sourceRoot)
  )
}

console.log(`M95 自定义音源：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
