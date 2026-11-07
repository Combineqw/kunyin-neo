import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M90_FIXTURE_ROOT ? path.resolve(process.env.M90_FIXTURE_ROOT) : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const provider = fs.readFileSync(path.join(appRoot, 'provider_wy.rs'), 'utf8')
const remoteAudio = fs.readFileSync(path.join(appRoot, 'remote_audio.rs'), 'utf8')
const lib = fs.readFileSync(path.join(appRoot, 'lib.rs'), 'utf8')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
}

// 测试模块之前的部分才是生产代码，守卫只针对它。
const production = provider.slice(0, provider.indexOf('#[cfg(test)]'))
// 注释里会解释「为什么不用 eapi」，所以加密符号的反面断言只看代码。
const productionCode = stripComments(production)

const searchFn = between(production, 'pub fn search_wy(', 'fn search_wy_with_agent(')
const requestFn = between(production, 'fn search_wy_with_agent(', 'fn wy_search_url(')
const urlFn = between(production, 'fn wy_search_url(', 'fn read_bounded_text(')
const parser = between(production, 'fn parse_wy_search_response(', 'fn wy_search_result(')
const resultFn = between(production, 'fn wy_search_result(', 'fn wy_song_to_eapi_shape(')
const shapeFn = between(production, 'fn wy_song_to_eapi_shape(', 'fn id_text(')
// 注释里会点名被禁止的写法（"不要手拼 format!(\"?s=" / 不要照抄 items.len() >= size），
// 所以反面断言只看去掉注释后的代码。
const urlFnCode = stripComments(urlFn)
const parserCode = stripComments(parser)

const wyResolver = between(
  remoteAudio,
  'pub fn resolve_wy_url(',
  'fn resolve_wy_url_at_endpoint(',
)
const wyResolverInner = between(
  remoteAudio,
  'fn resolve_wy_url_at_endpoint(',
  'fn resolve_backend_url(',
)

const checks = [
  [
    'WY provider module is registered without disturbing the existing provider search client',
    /pub mod provider_wy;/.test(lib) && /pub mod provider_search;/.test(lib),
  ],
  [
    'search endpoint is the unencrypted music.163.com/api/search/get API',
    production.includes('const WY_SEARCH_ENDPOINT: &str = "https://music.163.com/api/search/get";') &&
      !productionCode.includes('/eapi/') &&
      !productionCode.includes('/weapi/'),
  ],
  [
    'no eapi/weapi encryption is implemented (no AES, MD5 or persisted deviceId)',
    !/\baes\b/i.test(productionCode) &&
      !/\bmd5\b/i.test(productionCode) &&
      !/deviceid/i.test(productionCode) &&
      !/\bweapi\b/i.test(productionCode) &&
      production.includes('eapi 版本留待需要登录态') &&
      production.includes('免加密端点'),
  ],
  [
    'HTTP client keeps 5s connect, 15s read and 5s write timeouts',
    searchFn.includes('.timeout_connect(Duration::from_secs(5))') &&
      searchFn.includes('.timeout_read(Duration::from_secs(15))') &&
      searchFn.includes('.timeout_write(Duration::from_secs(5))'),
  ],
  [
    'response body is bounded to 2 MiB before parsing',
    production.includes('const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;') &&
      production.includes('.take((MAX_RESPONSE_BYTES + 1) as u64)') &&
      production.includes('bytes.len() > MAX_RESPONSE_BYTES'),
  ],
  [
    'page size is guarded to 1..=100 before any network work',
    production.includes('const MAX_PAGE_SIZE: usize = 100;') &&
      searchFn.includes('if size == 0 || size > MAX_PAGE_SIZE') &&
      searchFn.includes('网易云搜索页大小必须介于 1 和 {MAX_PAGE_SIZE} 之间'),
  ],
  [
    'empty keyword short-circuits without touching the network',
    searchFn.indexOf('if keyword.trim().is_empty()') > 0 &&
      searchFn.indexOf('if keyword.trim().is_empty()') < searchFn.indexOf('ureq::AgentBuilder::new()'),
  ],
  [
    'query string is built with the url crate instead of pasted into the path',
    production.includes('use url::Url;') &&
      urlFn.includes('Url::parse(endpoint)') &&
      urlFn.includes('url.query_pairs_mut()') &&
      urlFn.includes('.append_pair("s", keyword)') &&
      urlFn.includes('.append_pair("type", "1")') &&
      urlFn.includes('.append_pair("limit", &limit)') &&
      urlFn.includes('.append_pair("offset", &offset)') &&
      !/format!\("\?s=/.test(stripComments(production)),
  ],
  [
    'request sends the Mozilla UA and the music.163.com referer',
    production.includes('const WY_USER_AGENT: &str = "Mozilla/5.0";') &&
      production.includes('const WY_REFERER: &str = "https://music.163.com/";') &&
      requestFn.includes('.set("User-Agent", WY_USER_AGENT)') &&
      requestFn.includes('.set("Referer", WY_REFERER)'),
  ],
  [
    'tracks are parsed by the shared aurora-core WY parser instead of a local copy',
    resultFn.includes('aurora_core::provider::parse_wy_track(&wy_song_to_eapi_shape(item))') &&
      !production.includes('fn parse_wy_track') &&
      !production.includes('fn add_quality'),
  ],
  [
    'the endpoint payload is only renamed into the eapi field shape before parsing',
    shapeFn.includes('shaped.insert("ar".to_string()') &&
      shapeFn.includes('shaped.insert("al".to_string()') &&
      shapeFn.includes('shaped.insert("dt".to_string()') &&
      !shapeFn.includes('"title"') &&
      !shapeFn.includes('join("、")'),
  ],
  [
    'pagination uses the songCount total because the WY response carries one',
    parser.includes('result.get("songCount")') &&
      parser.includes('let consumed = (page.saturating_add(1) as u64).saturating_mul(size as u64);') &&
      parser.includes('let has_next = consumed < total;') &&
      !parserCode.includes('items.len() >= size') &&
      parser.includes('QQ 没有 total 用满页推断，网易云有 songCount 用总数推断') &&
      production.includes('pub total: u64,'),
  ],
  [
    'non-200 provider codes are surfaced as Chinese errors',
    parser.includes('if code != 200') && parser.includes('网易云搜索被拒绝（code={code}）'),
  ],
  [
    'network failures return Err without unwrap or panic in production code',
    !/\bunwrap\(\)/.test(production) &&
      !/\bexpect\(/.test(production) &&
      !/panic!/.test(production) &&
      requestFn.includes('map_err(|error| match error {') &&
      requestFn.includes('网易云搜索请求失败'),
  ],
  [
    'resolve_wy_url keeps the shared ResolvedKugouUrl contract and validates its inputs',
    wyResolver.includes('pub fn resolve_wy_url(') &&
      wyResolver.includes('authst: &str,') &&
      wyResolver.includes('Result<ResolvedKugouUrl, String>') &&
      wyResolverInner.includes('!music_id.bytes().all(|byte| byte.is_ascii_digit())') &&
      wyResolverInner.includes('网易云歌曲 ID 无效') &&
      wyResolverInner.includes('网易云音质档不能为空') &&
      wyResolverInner.includes('crate::credential_store::MAX_CREDENTIAL_BYTES'),
  ],
  [
    'resolve_wy_url delegates to resolve_backend_url with platform wyy and source wy',
    wyResolverInner.includes(
      'resolve_backend_url(endpoint, "wyy", music_id, quality_id, authst, "wy", "网易云")',
    ) &&
      wyResolver.includes('resolve_wy_url_at_endpoint(GET_URL_ENDPOINT, music_id, quality_id, authst)') &&
      !wyResolverInner.includes('"wy", music_id'),
  ],
]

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

for (const [name, condition] of checks) check(name, condition)

if (process.env.M90_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M90 Rust WY search: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-wy-search-nc-'))
try {
  const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
  fs.mkdirSync(fixtureApp, { recursive: true })

  function runFixture(name, { providerSource, remoteSource }) {
    fs.writeFileSync(path.join(fixtureApp, 'provider_wy.rs'), providerSource)
    fs.writeFileSync(path.join(fixtureApp, 'remote_audio.rs'), remoteSource)
    fs.writeFileSync(path.join(fixtureApp, 'lib.rs'), lib)
    return spawnSync(process.execPath, [path.resolve('scripts/m90-rust-wy-search-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M90_FIXTURE_ROOT: tempRoot,
        M90_NEGATIVE_CONTROL_CHILD: '1',
      },
    })
  }

  const platformRenamed = remoteAudio.replace(
    'resolve_backend_url(endpoint, "wyy", music_id, quality_id, authst, "wy", "网易云")',
    'resolve_backend_url(endpoint, "wy", music_id, quality_id, authst, "wy", "网易云")',
  )
  assert.notEqual(platformRenamed, remoteAudio, 'negative control must rename the platform to "wy"')
  const platformChild = runFixture('platform', {
    providerSource: provider,
    remoteSource: platformRenamed,
  })
  assert.equal(platformChild.status, 1, 'negative control must fail when the platform is "wy"')
  assert.match(platformChild.stdout, /FAIL resolve_wy_url delegates to resolve_backend_url/)
  console.log('  ok   negative control rejects platform "wy" instead of "wyy"')
  pass += 1

  const endpointSwapped = provider.replace(
    'const WY_SEARCH_ENDPOINT: &str = "https://music.163.com/api/search/get";',
    'const WY_SEARCH_ENDPOINT: &str = "https://music.163.com/eapi/search/get";',
  )
  assert.notEqual(endpointSwapped, provider, 'negative control must swap the endpoint to eapi')
  const endpointChild = runFixture('endpoint', {
    providerSource: endpointSwapped,
    remoteSource: remoteAudio,
  })
  assert.equal(endpointChild.status, 1, 'negative control must fail on an eapi endpoint')
  assert.match(endpointChild.stdout, /FAIL search endpoint is the unencrypted/)
  console.log('  ok   negative control rejects the eapi search endpoint')
  pass += 1

  const pageFullness = provider.replace(
    'let has_next = consumed < total;',
    'let has_next = items.len() >= size;',
  )
  assert.notEqual(pageFullness, provider, 'negative control must revert to the QQ page-fullness rule')
  const fullnessChild = runFixture('fullness', {
    providerSource: pageFullness,
    remoteSource: remoteAudio,
  })
  assert.equal(fullnessChild.status, 1, 'negative control must fail when has_next ignores songCount')
  assert.match(fullnessChild.stdout, /FAIL pagination uses the songCount total/)
  console.log('  ok   negative control rejects page-fullness pagination')
  pass += 1
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

console.log(`M90 Rust WY search: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
