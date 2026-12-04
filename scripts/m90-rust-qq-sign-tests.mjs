import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M90_FIXTURE_ROOT ? path.resolve(process.env.M90_FIXTURE_ROOT) : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const provider = fs.readFileSync(path.join(appRoot, 'provider_qq.rs'), 'utf8')
const lib = fs.readFileSync(path.join(appRoot, 'lib.rs'), 'utf8')
const tsSignPath = path.join(root, 'src/main/providers/qq/sign.ts')
const tsSign = fs.existsSync(tsSignPath) ? fs.readFileSync(tsSignPath, 'utf8') : ''
// 只读参照：kw 的档位顺序与 core 里 add_special 的音质名，用来锁住 QQ 侧的一致性。
const searchProviderPath = path.join(appRoot, 'provider_search.rs')
const searchProvider = fs.existsSync(searchProviderPath)
  ? fs.readFileSync(searchProviderPath, 'utf8')
  : ''
const coreProviderPath = path.join(root, 'crates/aurora-core/src/provider.rs')
const coreProvider = fs.existsSync(coreProviderPath) ? fs.readFileSync(coreProviderPath, 'utf8') : ''

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

function numbers(source, name) {
  const match = source.match(new RegExp(`${name}\\s*(?::\\s*\\[[^\\]]*\\])?\\s*=\\s*\\[([^\\]]*)\\]`))
  if (!match) return null
  return match[1]
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map(Number)
}

// 测试模块之前的部分才是生产代码，守卫只针对它。
const production = provider.slice(0, provider.indexOf('#[cfg(test)]'))

const tsPart1 = numbers(tsSign, 'PART_1_INDEXES')
const tsPart2 = numbers(tsSign, 'PART_2_INDEXES')
const tsScramble = numbers(tsSign, 'SCRAMBLE_VALUES')
const rustPart1 = numbers(production, 'PART_1_INDEXES')
const rustPart2 = numbers(production, 'PART_2_INDEXES')
const rustScramble = numbers(production, 'SCRAMBLE_VALUES')

const searchFn = between(production, 'pub fn search_qq(', 'fn search_qq_with_agent(')
const requestFn = between(production, 'fn search_qq_with_agent(', 'fn qq_search_body(')
const signFn = between(production, 'pub fn zzc_sign(', 'pub fn search_qq(')
const parser = between(production, 'fn parse_qq_search_response(', 'fn to_search_result(')
const pickFn = between(production, 'fn pick(', 'fn zzc_parts(')
const labelFn = between(production, 'fn quality_label(', 'fn quality_ids(')
const idsFn = between(production, 'fn quality_ids(', 'fn size_new_field(')
const resultFn = between(production, 'fn to_search_result(', 'fn text_field(')

// 从数组/表字面量里按出现顺序取出被双引号包住的字符串。
function quoted(source) {
  return [...source.matchAll(/"([^"]*)"/g)].map((match) => match[1])
}

const rustQualityIds = quoted(idsFn.slice(idsFn.indexOf('['), idsFn.indexOf(']')))
const kwBlock = searchProvider.match(/let quality_ids = \[([^\]]*)\]/)
const kwQualityIds = kwBlock ? quoted(kwBlock[1]) : []
const labelPairs = [...labelFn.matchAll(/\(\s*"([^"]+)",\s*"([^"]+)"\s*\)/g)].map((match) => [
  match[1],
  match[2],
])
const specialKeys = ['master', 'atmos_plus', 'atmos']
const coreSpecialNames = specialKeys.map((key) => {
  const match = coreProvider.match(
    new RegExp('add_special\\(\\s*&mut qualities,\\s*"' + key + '",\\s*"([^"]+)"'),
  )
  return match ? match[1] : null
})
const scrambleFn = production.slice(production.indexOf('fn zzc_parts('))

const checks = [
  [
    'QQ provider module is registered without touching the existing provider search client',
    /pub mod provider_qq;/.test(lib) && /pub mod provider_search;/.test(lib),
  ],
  [
    'zzc signature index tables and scramble values match the TypeScript source verbatim',
    JSON.stringify(rustPart1) === JSON.stringify(tsPart1) &&
      JSON.stringify(rustPart2) === JSON.stringify(tsPart2) &&
      JSON.stringify(rustScramble) === JSON.stringify(tsScramble) &&
      JSON.stringify(tsPart1) === JSON.stringify([23, 14, 6, 36, 16, 40, 7, 19]) &&
      JSON.stringify(tsScramble) ===
        JSON.stringify([89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179]),
  ],
  [
    'the out-of-range index 40 is preserved verbatim and not silently corrected to 39',
    production.includes('const PART_1_INDEXES: [usize; 8] = [23, 14, 6, 36, 16, 40, 7, 19];') &&
      !production.includes('[23, 14, 6, 36, 16, 39, 7, 19]') &&
      pickFn.includes('.filter_map(|index| hash.as_bytes().get(*index))') &&
      provider.includes('part1 实际只有 7 个字符'),
  ],
  [
    'zzc sign assembles zzc + part1 + base64 + part2 and lowercases the whole string',
    signFn.includes('zzc_parts(text)') &&
      signFn.includes('format!("zzc{part1}{b64_part}{part2}").to_lowercase()') &&
      scrambleFn.includes('BASE64_STANDARD.encode(scrambled)') &&
      scrambleFn.includes("!matches!(character, '\\\\' | '/' | '+' | '=')") &&
      scrambleFn.includes('SCRAMBLE_VALUES[index] ^ byte'),
  ],
  [
    'search request signs the exact body it sends to the musics.fcg endpoint',
    production.includes('const QQ_SEARCH_ENDPOINT: &str = "https://u6.y.qq.com/cgi-bin/musics.fcg";') &&
      requestFn.includes('let body = qq_search_body(keyword, page, size);') &&
      requestFn.includes('format!("{endpoint}?sign={}", zzc_sign(&body))') &&
      requestFn.includes('.post(&url)') &&
      requestFn.includes('.send_string(&body)') &&
      requestFn.includes('.set("Content-Type", "application/json")') &&
      production.includes('const QQ_USER_AGENT: &str = "QQMusic/2104583050";') &&
      production.includes('const QQ_REFERER: &str = "https://y.qq.com/";'),
  ],
  [
    'search body carries the DoSearchForQQMusicDesktop contract with a 37-character searchid',
    production.includes('const QQ_SERVICE_KEY: &str = "music.search.SearchCgiService";') &&
      production.includes('"method": "DoSearchForQQMusicDesktop"') &&
      production.includes('"remoteplace": "txt.newclient.top"') &&
      production.includes('"page_num": page.saturating_add(1)') &&
      !production.includes('"pagenum":') &&
      production.includes('const QQ_GUID: &str = "1F70E520B2EAA7D25E11760783C53CA9";') &&
      production.includes('format!("{high:016X}{low:016X}{:05}", sequence % 100_000)'),
  ],
  [
    'HTTP client keeps the 5s connect and 15s read timeouts of the existing providers',
    searchFn.includes('.timeout_connect(Duration::from_secs(5))') &&
      searchFn.includes('.timeout_read(Duration::from_secs(15))'),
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
      searchFn.includes('QQ 音乐搜索页大小必须介于 1 和 {MAX_PAGE_SIZE} 之间'),
  ],
  [
    'tracks are parsed by the shared aurora-core QQ parser instead of a local copy',
    parser.includes('filter_map(aurora_core::provider::parse_qq_track)') &&
      !production.includes('size_320mp3') &&
      !production.includes('size_flac'),
  ],
  [
    'the search result DTO carries the cover built by the core parser instead of re-deriving it',
    production.includes('pub cover: String,') &&
      resultFn.includes('cover: text_field(track, "cover"),') &&
      !production.includes('T002R800x800M000'),
  ],
  [
    'all seven quality tiers are listed, in the same high-to-low order as the kw provider',
    JSON.stringify(rustQualityIds) ===
      JSON.stringify(['master', 'atmos_plus', 'atmos', 'hires', 'flac', '320k', '128k']) &&
      JSON.stringify(rustQualityIds) === JSON.stringify(kwQualityIds) &&
      idsFn.includes('qualities.and_then(|items| items.get(*key)).is_some()'),
  ],
  [
    'the quality order is documented as the playback preference order, because window.rs tries tiers in array order',
    idsFn.includes('window.rs') && idsFn.includes('高→低'),
  ],
  [
    'the three 臻品 labels are byte-identical to the names the core add_special writes',
    coreSpecialNames.length === 3 &&
      coreSpecialNames.every((name) => typeof name === 'string' && name.length > 0) &&
      JSON.stringify(labelPairs.map((pair) => pair[0])) ===
        JSON.stringify(['master', 'atmos_plus', 'atmos', 'hires', 'flac', '320k', '128k']) &&
      labelPairs
        .slice(0, 3)
        .every(([key, label], index) => key === specialKeys[index] && label === coreSpecialNames[index]) &&
      labelPairs[1][1] === '臻品全景声 2.0' &&
      labelPairs[2][1] === '臻品全景声' &&
      labelPairs[1][1] !== labelPairs[2][1],
  ],
  [
    'the label table and the id list share one order, so the displayed tier is always the tier played first',
    JSON.stringify(labelPairs.map((pair) => pair[0])) === JSON.stringify(rustQualityIds),
  ],
  [
    'pagination reads data.meta.nextpage instead of guessing from page fullness',
    parser.includes('let has_next = next_page > 0 && (next_page as u64) > page as u64;') &&
      !production.includes('pub total'),
  ],
  [
    'meta.nextpage is read from data.meta with a -1 default so a missing meta block means no next page',
    parser.includes('.and_then(|data| data.get("meta"))') &&
      parser.includes('.and_then(|meta| meta.get("nextpage"))') &&
      parser.includes('.and_then(Value::as_i64)') &&
      parser.includes('.unwrap_or(-1);'),
  ],
  [
    'the page-fullness fallback is gone for good: it over-reports full last pages and under-reports empty out-of-range pages',
    !parser.includes('items.len() >= size') &&
      !parser.includes('没有 totalNum') &&
      parser.includes('meta.nextpage'),
  ],
  [
    'network failures return Err without unwrap or panic in production code',
    !/\bunwrap\(\)/.test(production) &&
      !/\bexpect\(/.test(production) &&
      !/panic!/.test(production) &&
      requestFn.includes('map_err(|error| match error {') &&
      requestFn.includes('QQ 音乐搜索请求失败'),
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
  console.log(`M90 Rust QQ sign: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-qq-sign-nc-'))
try {
  const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
  fs.mkdirSync(fixtureApp, { recursive: true })
  const fixtureTsSign = path.join(tempRoot, 'src/main/providers/qq/sign.ts')
  fs.mkdirSync(path.dirname(fixtureTsSign), { recursive: true })
  fs.writeFileSync(fixtureTsSign, tsSign)

  function runFixture(name, providerSource) {
    fs.writeFileSync(path.join(fixtureApp, 'provider_qq.rs'), providerSource)
    fs.writeFileSync(path.join(fixtureApp, 'lib.rs'), lib)
    return spawnSync(process.execPath, [path.resolve('scripts/m90-rust-qq-sign-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M90_FIXTURE_ROOT: tempRoot,
        M90_NEGATIVE_CONTROL_CHILD: '1',
      },
    })
  }

  const signRemoved = provider.replace(
    'format!("{endpoint}?sign={}", zzc_sign(&body))',
    'format!("{endpoint}?sign={}", QQ_GUID)',
  )
  assert.notEqual(signRemoved, provider, 'negative control must stop signing the request body')
  const unsignedChild = runFixture('unsigned', signRemoved)
  assert.equal(unsignedChild.status, 1, 'negative control must fail when the body is not signed')
  assert.match(unsignedChild.stdout, /FAIL search request signs the exact body/)
  console.log('  ok   negative control rejects an unsigned musics.fcg request')
  pass += 1

  const indexCorrected = provider.replace(
    'const PART_1_INDEXES: [usize; 8] = [23, 14, 6, 36, 16, 40, 7, 19];',
    'const PART_1_INDEXES: [usize; 8] = [23, 14, 6, 36, 16, 39, 7, 19];',
  )
  assert.notEqual(indexCorrected, provider, 'negative control must rewrite index 40 as 39')
  const correctedChild = runFixture('corrected', indexCorrected)
  assert.equal(correctedChild.status, 1, 'negative control must fail when index 40 is corrected')
  assert.match(correctedChild.stdout, /FAIL zzc signature index tables/)
  console.log('  ok   negative control rejects correcting index 40 to 39')
  pass += 1

  // 回归 1：把 page_num 改回 pagenum 必须让守卫失败（否则翻页会静默原地踏步）。
  const pagenumBack = provider.replace(
    '"page_num": page.saturating_add(1)',
    '"pagenum": page.saturating_add(1)',
  )
  assert.notEqual(pagenumBack, provider, 'negative control must rewrite page_num back to pagenum')
  const pagenumChild = runFixture('pagenum', pagenumBack)
  assert.equal(pagenumChild.status, 1, 'negative control must fail when page_num is renamed to pagenum')
  assert.match(pagenumChild.stdout, /FAIL search body carries the DoSearchForQQMusicDesktop contract/)
  console.log('  ok   negative control rejects renaming page_num back to pagenum')
  pass += 1

  // 回归 2：把 has_next 改回「满页即还有下一页」必须让守卫失败。
  const fullnessBack = provider.replace(
    'let has_next = next_page > 0 && (next_page as u64) > page as u64;',
    'let has_next = items.len() >= size;',
  )
  assert.notEqual(fullnessBack, provider, 'negative control must restore the page-fullness rule')
  const fullnessChild = runFixture('fullness', fullnessBack)
  assert.equal(fullnessChild.status, 1, 'negative control must fail when has_next guesses from page fullness')
  assert.match(fullnessChild.stdout, /FAIL pagination reads data.meta.nextpage/)
  console.log('  ok   negative control rejects the page-fullness has_next rule')
  pass += 1

  // 回归 3：把 nextpage 从 data.meta 挪到 data.body 读，必须让守卫失败。
  const wrongLevel = provider.replace(
    '.and_then(|data| data.get("meta"))',
    '.and_then(|data| data.get("body"))',
  )
  assert.notEqual(wrongLevel, provider, 'negative control must move nextpage out of data.meta')
  const wrongLevelChild = runFixture('wrong-level', wrongLevel)
  assert.equal(wrongLevelChild.status, 1, 'negative control must fail when nextpage is read off data.body')
  assert.match(wrongLevelChild.stdout, /FAIL meta.nextpage is read from data.meta/)
  console.log('  ok   negative control rejects reading nextpage off data.body')
  pass += 1

  // 回归 4：把 quality_ids 退回 4 档，臻品三档就会从搜索结果里消失（不可播放档直接被跳过）。
  const fourTiers = provider.replace(
    `    [
        "master",
        "atmos_plus",
        "atmos",
        "hires",
        "flac",
        "320k",
        "128k",
    ]`,
    '    ["hires", "flac", "320k", "128k"]',
  )
  assert.notEqual(fourTiers, provider, 'negative control must shrink quality_ids back to four tiers')
  const fourTierChild = runFixture('four-tiers', fourTiers)
  assert.equal(fourTierChild.status, 1, 'negative control must fail when quality_ids drops the 臻品 tiers')
  assert.match(fourTierChild.stdout, /FAIL all seven quality tiers are listed/)
  console.log('  ok   negative control rejects the four-tier quality_ids')
  pass += 1

  // 回归 5：把 atmos_plus 与 atmos 对调，播放会先试全景声再试全景声 2.0，顺序即偏好顺序。
  const swapped = provider.replace(
    `        "master",
        "atmos_plus",
        "atmos",`,
    `        "master",
        "atmos",
        "atmos_plus",`,
  )
  assert.notEqual(swapped, provider, 'negative control must swap atmos_plus and atmos')
  const swappedChild = runFixture('swapped', swapped)
  assert.equal(swappedChild.status, 1, 'negative control must fail when the two atmos tiers are swapped')
  assert.match(swappedChild.stdout, /FAIL all seven quality tiers are listed/)
  console.log('  ok   negative control rejects swapping atmos_plus and atmos')
  pass += 1

  // 回归 6：把 atmos_plus 的标签写成 atmos 的名字，用户就分不清 2.0 和普通全景声。
  const labelCollision = provider.replace(
    '("atmos_plus", "臻品全景声 2.0"),',
    '("atmos_plus", "臻品全景声"),',
  )
  assert.notEqual(labelCollision, provider, 'negative control must duplicate the atmos label')
  const labelCollisionChild = runFixture('label-collision', labelCollision)
  assert.equal(
    labelCollisionChild.status,
    1,
    'negative control must fail when atmos_plus reuses the atmos label',
  )
  assert.match(labelCollisionChild.stdout, /FAIL the three 臻品 labels are byte-identical/)
  console.log('  ok   negative control rejects duplicating the atmos label')
  pass += 1
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

console.log(`M90 Rust QQ sign: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
