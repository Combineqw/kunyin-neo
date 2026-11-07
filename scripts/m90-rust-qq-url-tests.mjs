import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M90_QQ_FIXTURE_ROOT ? path.resolve(process.env.M90_QQ_FIXTURE_ROOT) : process.cwd()
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const remote = read('crates/aurora-app/src/remote_audio.rs')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

// 文档注释在函数之上，切片必须从注释起，才能一并校验限制说明。
const resolver = between(remote, '/// QQ 音乐高音质普遍返回 ekey 加密流', 'fn resolve_qq_url_at_endpoint(')
const resolverImpl = between(remote, 'fn resolve_qq_url_at_endpoint(', 'fn resolve_backend_url(')
const backend = between(remote, 'fn resolve_backend_url(', 'pub fn download_audio(')
// 定义在调用点之后，所以锚定行首，避免命中 resolve_backend_url 里的调用。
const parser = between(remote, '\nfn parse_remote_resolve_response(', '\nfn validate_http_url(')

const checks = [
  [
    'QQ resolver exists with the same signature as the other providers',
    resolver.includes('pub fn resolve_qq_url(') &&
      resolver.includes('music_id: &str') &&
      resolver.includes('quality_id: &str') &&
      resolver.includes('authst: &str') &&
      resolver.includes('-> Result<ResolvedKugouUrl, String>') &&
      resolver.includes('resolve_qq_url_at_endpoint(GET_URL_ENDPOINT, music_id, quality_id, authst)'),
  ],
  [
    'QQ resolver accepts alphanumeric mids but rejects empty, short, long, and punctuated ones',
    // 校验体在 at_endpoint 里，包装函数只有转发——断言必须打在实际实现上。
    resolverImpl.includes('music_id.len() < 8') &&
      resolverImpl.includes('music_id.len() > 32') &&
      resolverImpl.includes('byte.is_ascii_alphanumeric()') &&
      !resolverImpl.includes('byte.is_ascii_digit()') &&
      resolverImpl.includes('QQ 音乐歌曲 ID 无效'),
  ],
  [
    'QQ resolver rejects an empty quality and enforces the shared authst size limit',
    resolverImpl.includes('QQ 音乐音质档不能为空') &&
      resolverImpl.includes('crate::credential_store::MAX_CREDENTIAL_BYTES') &&
      resolverImpl.includes('QQ 音乐凭证长度超出限制'),
  ],
  [
    'QQ resolver dispatches to the shared getUrl backend with platform "qq" and label "QQ音乐"',
    resolverImpl.includes('resolve_backend_url(endpoint, "qq", music_id, quality_id, authst, "qq", "QQ音乐")') &&
      !resolverImpl.includes('"qqc"') &&
      !resolverImpl.includes('"wyy"') &&
      !resolverImpl.includes('"kuwo"') &&
      backend.includes('.redirects(0)') &&
      backend.includes('.send_bytes(&body)') &&
      backend.includes('error.replace(authst, "[已隐藏]")'),
  ],
  [
    'QQ resolver documents the encrypted-stream limit instead of silently claiming full quality support',
    // 整句锚定：只有这几个词同时出现在这句里才算文档还在，改词或改断行都会红。
    resolver.includes('/// isEncrypt=true 或 ekey 非空一律拒绝') &&
      resolver.includes('/// QQ 音乐高音质普遍返回 ekey 加密流') &&
      parser.includes('encryptionInfo') &&
      parser.includes('加密流'),
  ],
  [
    'QQ tests cover the fake backend body and the authst-free error path',
    remote.includes('fn qq_resolver_sends_platform_id_quality_and_authst_without_logging_them()') &&
      remote.includes('fn qq_backend_errors_do_not_echo_authst()') &&
      remote.includes('fn qq_resolver_accepts_alphanumeric_mids_and_rejects_malformed_ones()') &&
      remote.includes('assert!(!error.contains(secret))') &&
      remote.includes('assert_eq!(request["platform"], "qq")'),
  ],
  [
    'No dead-code suppression or TODO left behind in the new resolver',
    !(resolver + resolverImpl).includes('allow(dead_code)') &&
      !(resolver + resolverImpl).includes('TODO') &&
      !(resolver + resolverImpl).includes('FIXME'),
  ],
]

let failures = 0
for (const [name, passed] of checks) {
  if (!passed) failures += 1
  console.log(`  ${passed ? 'ok' : 'FAIL'} ${name}`)
}

if (process.env.M90_QQ_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M90 Rust QQ url fixture: ${checks.length - failures} passed, ${failures} failed`)
  process.exit(failures === 0 ? 0 : 1)
}

assert.equal(failures, 0)

function runNegativeControl(label, mutate, expectedFailure) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-qq-url-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    const mutated = mutate(remote)
    assert.notEqual(mutated, remote, `negative control must change remote_audio.rs: ${label}`)
    fs.writeFileSync(path.join(fixtureApp, 'remote_audio.rs'), mutated)

    const child = spawnSync(process.execPath, [path.resolve('scripts/m90-rust-qq-url-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M90_QQ_FIXTURE_ROOT: tempRoot,
        M90_QQ_NEGATIVE_CONTROL_CHILD: '1',
      },
    })
    assert.equal(child.status, 1, `negative control must fail the guard: ${label}`)
    assert.match(child.stdout, expectedFailure)
    console.log(`  ok Negative control rejected: ${label}`)
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

runNegativeControl(
  'platform literal switched from "qq" to "wyy"',
  (source) => source.replace(
    'resolve_backend_url(endpoint, "qq", music_id, quality_id, authst, "qq", "QQ音乐")',
    'resolve_backend_url(endpoint, "wyy", music_id, quality_id, authst, "qq", "QQ音乐")',
  ),
  /FAIL QQ resolver dispatches to the shared getUrl backend/,
)

runNegativeControl(
  'mid validation narrowed to ASCII digits only',
  (source) => source.replace('byte.is_ascii_alphanumeric()', 'byte.is_ascii_digit()'),
  /FAIL QQ resolver accepts alphanumeric mids/,
)

console.log(`M90 Rust QQ url: ${checks.length + 2} passed, 0 failed`)
