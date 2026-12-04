/**
 * 批次 C 原生层与核心安全契约测试。
 *
 * 这里断言的是「跨语言/跨文件必须一致」的契约，以及 cargo 测试覆盖不到的接线错误：
 *  - Rust 的字符集、块头校验与 TS 降级实现必须同一套规则，否则原生可用与不可用时行为不同；
 *  - 会话/控制器的生命周期只能由 Rust 与 cargo test 之外的那一层保证；
 *  - 调用顺序（先挪 .tmp 再 abort、先备份再改名）无法用类型系统表达，只能在这里钉住。
 * 纯逻辑正确性由 crates/aurora-core 的 cargo test 覆盖，本文件不重复实现算法。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// 断言里有大量跨行正则：不同平台检出的行尾可能是 CRLF，先归一化再匹配。
const read = (rel) => readFileSync(resolve(rel), 'utf-8').replace(/\r\n/g, '\n')
const downloadRs = read('crates/aurora-core/src/download.rs')
const settingsRs = read('crates/aurora-core/src/settings_io.rs')
const lyricsRs = read('crates/aurora-core/src/lyrics.rs')
const errorRs = read('crates/aurora-core/src/error.rs')
const nativeRs = read('crates/aurora-native/src/lib.rs')
const managerTs = read('src/main/modules/download/manager.ts')
const bridgeTs = read('src/main/native/bridge.ts')
const providerRs = read('crates/aurora-core/src/provider.rs')
const metadataRs = read('crates/aurora-core/src/metadata.rs')

const failures = []
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  FAIL ${name}`)
    console.log(`       ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
  }
}
function section(title) {
  console.log(`\n${title}`)
}

console.log('Running native core safety contract tests...')

// —— 1. 错误变体：下载/设置/编码失败不许再串台成「音频标签解析失败」 ——
section('1. crates/aurora-core/src/error.rs 错误变体')
check('枚举包含 DownloadFailed / SettingsFailed / EncodingFailed', () => {
  for (const variant of ['DownloadFailed', 'SettingsFailed', 'EncodingFailed']) {
    assert.match(errorRs, new RegExp(`${variant} \\{ path: String, reason: String \\}`), `缺少 ${variant} 变体`)
  }
})
check('Display 分别给出下载/设置/编码失败文案', () => {
  assert.match(errorRs, /下载失败：\{path\}/)
  assert.match(errorRs, /设置文件读写失败：\{path\}/)
  assert.match(errorRs, /文本编码无法识别：\{path\}/)
})
check('tag() 只留给 metadata.rs 并写明理由', () => {
  assert.match(errorRs, /只留给 `metadata\.rs`/)
})

// —— 2. download.rs：提交事务、嗅探、FLAC 块头、标题归一化 ——
section('2. crates/aurora-core/src/download.rs 下载事务与解析')
check('备份名是追加 .bak + 进程内自增序号', () => {
  assert.match(downloadRs, /static BACKUP_SEQ: AtomicU64/)
  assert.match(downloadRs, /format!\("\{name\}\.\{seq\}\.bak"\)/)
})
check('commit 先备份旧文件、再改名临时文件', () => {
  const backupAt = downloadRs.indexOf('rename(&self.final_path, &backup_path)')
  const commitAt = downloadRs.indexOf('rename(&self.temp_path, &self.final_path)')
  assert.ok(backupAt > 0, '未找到把旧目标改成备份的 rename')
  assert.ok(commitAt > backupAt, '改名临时文件必须排在备份之后')
})
check('rename 失败会回滚备份并带出两个错误原文', () => {
  assert.match(downloadRs, /回滚也失败：\{rollback_error\}/)
  assert.match(downloadRs, /原文件仍保存在备份/)
})
check('备份清理失败不影响提交结果', () => {
  assert.match(downloadRs, /let _ = remove_file\(&backup_path\);/)
})
check('音频扩展名嗅探同时认 ID3 与 MPEG 同步字', () => {
  assert.match(downloadRs, /header\[0\] == 0xff && \(header\[1\] & 0xe0\) == 0xe0/)
  assert.match(downloadRs, /b"ID3"/)
})
check('FLAC 首块必须是 STREAMINFO（type=0、长度=34）', () => {
  assert.match(downloadRs, /buf\[4\] & 0x7f != 0/)
  assert.match(downloadRs, /u32::from_be_bytes\(\[0, buf\[5\], buf\[6\], buf\[7\]\]\) != 34/)
})
check('归一化字符集字面量与预期完全一致', () => {
  const literal = downloadRs.match(/let chars_to_remove = "((?:[^"\\]|\\.)*)";/)
  assert.ok(literal, '未找到 chars_to_remove 字面量')
  const unescaped = literal[1].replace(/\\(.)/g, '$1')
  assert.equal(unescaped, " ()（）【】—-—_·,.，。'\"?!:：;；/\\")
})
check('download.rs 新增的 5 条测试都在', () => {
  for (const name of [
    'commit_replaces_existing_file_without_losing_or_leaving_backup',
    'backup_path_appends_bak_and_stays_unique',
    'flac_tag_requires_valid_streaminfo_block_header',
    'normalize_download_title_strips_path_separators',
    'download_and_settings_errors_never_report_tag_parsing'
  ]) {
    assert.match(downloadRs, new RegExp(`fn ${name}\\(`), `缺少测试 ${name}`)
  }
})

// —— 3. settings_io.rs：临时名追加、fsync、失败清理 ——
section('3. crates/aurora-core/src/settings_io.rs 原子写')
check('临时名用追加语义，不再 with_extension("tmp")', () => {
  assert.match(settingsRs, /name\.push\("\.tmp"\)/)
  // 文档注释里必须保留「为什么不用 with_extension」的说明，只对代码行做断言
  const codeOnly = settingsRs
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
  assert.doesNotMatch(codeOnly, /with_extension\("tmp"\)/, 'with_extension 是替换扩展名，settings.json 与 settings.bak 会撞名')
})
check('rename 之前对文件 sync_all', () => {
  const syncAt = settingsRs.indexOf('file.sync_all()')
  const renameAt = settingsRs.indexOf('rename(&tmp, path)')
  assert.ok(syncAt > 0, '缺少 file.sync_all()')
  assert.ok(renameAt > syncAt, 'sync_all 必须排在 rename 之前')
})
check('父目录 best-effort fsync 失败不影响结果', () => {
  assert.match(settingsRs, /let _ = handle\.sync_all\(\);/)
})
check('TempFileGuard 在提前返回时删掉 .tmp', () => {
  assert.match(settingsRs, /struct TempFileGuard \{/)
  assert.match(settingsRs, /impl Drop for TempFileGuard/)
  assert.match(settingsRs, /if self\.armed \{/)
})
check('settings_io.rs 新增的 4 条测试都在', () => {
  for (const name of [
    'temp_path_appends_tmp_and_keeps_original_extension',
    'write_json_atomic_replaces_target_and_leaves_no_temp_file',
    'failed_write_never_leaves_temp_file',
    'settings_io_errors_are_not_reported_as_tag_parsing'
  ]) {
    assert.match(settingsRs, new RegExp(`fn ${name}\\(`), `缺少测试 ${name}`)
  }
})

// —— 4. lyrics.rs：解码、排序、饱和运算、逐字解析 ——
section('4. crates/aurora-core/src/lyrics.rs 歌词解析')
check('读文件按 BOM 解码，不再直接 from_utf8', () => {
  assert.match(lyricsRs, /fn decode_lyric_bytes\(/)
  assert.match(lyricsRs, /fn decode_utf16\(/)
  assert.match(lyricsRs, /decode_lyric_bytes\(path, &bytes\)\?/)
})
check('分/秒越界钳到 59 并全程饱和运算', () => {
  assert.match(lyricsRs, /minute\.min\(59\)/)
  assert.match(lyricsRs, /second\.min\(59\)/)
  const satMuls = lyricsRs.match(/\.saturating_mul\(60\)/g) ?? []
  assert.ok(satMuls.length >= 2, `时/分换算都要饱和，实际 ${satMuls.length} 处`)
  assert.match(lyricsRs, /\.saturating_add\(frac\)/)
})
check('两套解析共用同一个行切分入口', () => {
  assert.match(lyricsRs, /fn split_lrc_lines\(text: &str\) -> Vec<&str>/)
  const uses = lyricsRs.match(/split_lrc_lines\(/g) ?? []
  assert.ok(uses.length >= 3, `split_lrc_lines 至少要被定义+两处调用，实际 ${uses.length}`)
})
check('parse_lrc 先排序再回填 end', () => {
  const sortAt = lyricsRs.indexOf('lines.sort_by_key(|line| line.start)')
  const backfillAt = lyricsRs.indexOf('// end 回填')
  assert.ok(sortAt > 0, '缺少按 start 排序')
  assert.ok(backfillAt > sortAt, '排序必须在 end 回填之前')
})
check('find_active_line 用 debug_assert 钉住升序前置条件', () => {
  assert.match(lyricsRs, /debug_assert!\(\s*lines\.windows\(2\)/)
  assert.match(lyricsRs, /升序/)
})
check('hover 透明度上下都夹住', () => {
  assert.match(lyricsRs, /\(op \+ 0\.18\)\.clamp\(0\.0, 1\.0\)/)
})
check('逐字标签未闭合时不吞掉剩余文本', () => {
  assert.match(lyricsRs, /let scan_from = if chars\[i\] == '<' \{ i \+ 1 \} else \{ i \};/)
})
check('逐字进度只认第一个命中的跨度', () => {
  assert.match(lyricsRs, /let mut found_current = false;/)
})
check('外观合成的 text_opacity 单位有 debug_assert 兜住', () => {
  assert.match(lyricsRs, /text_opacity_percent: f64/)
  assert.match(lyricsRs, /text_opacity_percent 是百分数 0\.\.100/)
})
check('lyrics.rs 新增的 11 条测试都在', () => {
  for (const name of [
    'utf8_bom_is_stripped_before_parsing',
    'utf16le_bom_is_decoded_instead_of_mojibake',
    'gbk_without_bom_reports_encoding_error',
    'scan_lyrics_keeps_good_files_and_counts_failures',
    'parse_lrc_sorts_lines_by_start_before_backfilling_end',
    'parse_time_saturates_instead_of_overflowing',
    'unclosed_syllable_tag_keeps_remaining_text',
    'syllable_progress_keeps_first_matching_span',
    'mini_player_hover_opacity_stays_in_range',
    'crlf_lines_are_split_identically_for_both_parsers',
    'find_active_line_debug_asserts_sorted_input'
  ]) {
    assert.match(lyricsRs, new RegExp(`fn ${name}\\(`), `缺少测试 ${name}`)
  }
})

// —— 5. aurora-native/lib.rs：会话上限、id 回绕、锁粒度、外观参数 ——
section('5. crates/aurora-native/src/lib.rs 下载会话与外观')
check('下载会话有上限，与其它静态容器同风格', () => {
  assert.match(nativeRs, /const MAX_DOWNLOAD_SESSIONS: usize = 64;/)
  assert.match(nativeRs, /sessions\.len\(\) >= MAX_DOWNLOAD_SESSIONS/)
  assert.match(nativeRs, /下载会话已达上限（\{\}），可能有会话未被释放/)
})
check('会话句柄可脱离全局锁、可被 take 出所有权', () => {
  assert.match(nativeRs, /type DownloadHandle = Arc<Mutex<Option<DownloadSession>>>;/)
  assert.match(nativeRs, /fn downloads\(\) -> &'static Mutex<HashMap<u64, DownloadHandle>>/)
})
check('download_write 出全局锁后再锁会话', () => {
  assert.match(nativeRs, /sessions\.get\(&\(id as u64\)\)\.map\(Arc::clone\)/)
  assert.doesNotMatch(nativeRs, /sessions\s*\.get_mut\(&\(id as u64\)\)/, 'get_mut 意味着仍持全局锁写盘')
})
check('commit / abort 从摘走的句柄里 take 出会话', () => {
  const takes = nativeRs.match(/guard\s*\.take\(\)/g) ?? []
  assert.ok(takes.length >= 2, `commit 与 abort 都要 take，实际 ${takes.length}`)
})
check('id 回绕跳过已占用 id，不再 checked_add 直接回 1', () => {
  assert.match(nativeRs, /let occupied: Vec<u64> = downloads\(\)/)
  assert.match(nativeRs, /if !occupied\.contains\(&candidate\) \{/)
  const downloadIdStart = nativeRs.indexOf('fn next_download_id')
  assert.ok(downloadIdStart > 0, '应能定位 next_download_id')
  const downloadIdFn = nativeRs.slice(downloadIdStart, nativeRs.indexOf('fn next_qmc2_stream_id'))
  // 正向断言必须在函数体内：只断言「没有 checked_add(1)」的话，改成直接回绕到 1 也能过。
  assert.match(downloadIdFn, /if !occupied\.contains\(&candidate\) \{/, '回绕必须在 next_download_id 内查占用')
  assert.match(downloadIdFn, /Err\(napi::Error::from_reason\(/, '占用满了必须报错而不是撞号')
  assert.doesNotMatch(downloadIdFn, /checked_add\(1\)/, '下载 id 回绕必须查占用，不能直接回绕到 1')
})
check('桌面歌词帧不再写死字重/阴影/描边', () => {
  assert.match(nativeRs, /    weight: u32,/)
  assert.match(nativeRs, /    shadow_opacity: f64,/)
  assert.match(nativeRs, /    stroke_width: u32,/)
  assert.doesNotMatch(nativeRs, /        600,\n        0\.72,\n        2,\n/, '外观参数必须由调用方传入')
})

// —— 6. manager.ts：控制器身份、取消路径、FLAC 兜底、完成态落盘 ——
section('6. src/main/modules/download/manager.ts 下载管理')
check('finally 只删自己这一轮的 controller', () => {
  const guarded = managerTs.match(/if \(activeControllers\.get\(taskKey\) === controller\) activeControllers\.delete\(taskKey\)/g) ?? []
  assert.equal(guarded.length, 2, `音频分支与 MV 分支各要一处身份判断，实际 ${guarded.length}`)
  const all = managerTs.match(/activeControllers\.delete\(/g) ?? []
  assert.equal(all.length, 4, `4 处删除（2 处带身份判断 + pauseTask + removeTask），实际 ${all.length}`)
})
check('取消分支释放原生会话，但仍保住可续传的 .tmp', () => {
  assert.match(
    managerTs,
    /if \(signal\.aborted\) \{\n(?:[^\n]*\n)*?\s*recoverNativeTemp\(nativeId, path\)\n\s*throw failure\n\s*\}/,
    '取消时必须先释放原生会话再抛出'
  )
  assert.doesNotMatch(managerTs, /if \(signal\.aborted\) \{\n\s*nativeDownloadAbort\(nativeId\)/, '直接 abort 会连 .tmp 一起删，暂停后续传就从 0 重下')
  const recovered = managerTs.match(/recoverNativeTemp\(/g) ?? []
  assert.ok(recovered.length >= 3, `定义 1 处 + 调用 2 处（取消/失败抢救），实际 ${recovered.length}`)
})
check('flacQualityTag 兜底也校验 STREAMINFO 块头且长度按 3 字节读', () => {
  assert.match(managerTs, /if \(\(buf\[4\] & 0x7f\) !== 0 \|\| buf\.readUIntBE\(5, 3\) !== 34\) return null/)
  // 块头长度只占 3 字节（buf[5..8]）。按 4 字节读会连 STREAMINFO 体的首字节一起读进来，
  // 而体开头是 min block size，真实 FLAC 恒非 0，于是这条兜底对每个真实文件都返回
  // null——原生模块缺席时音质标签直接消失。
  assert.doesNotMatch(managerTs, /readUInt32BE\(5\)/)
})
check('verifyCompletedFiles 不再二次 stat，且状态变化后落盘', () => {
  const start = managerTs.indexOf('export function verifyCompletedFiles')
  assert.ok(start > 0, '未找到 verifyCompletedFiles')
  const body = managerTs.slice(start, managerTs.indexOf('\n}', start))
  assert.doesNotMatch(body, /statSync\(/, 'existsSync 已经判定不存在，statSync 是重复系统调用')
  assert.match(body, /saveTasks\(\)/, 'filePath 是持久化字段，改了必须落盘')
})

// —— 7. bridge.ts：降级实现必须与 Rust 同规则 ——
section('7. src/main/native/bridge.ts 原生桥接降级路径')
check('桌面歌词外观降级路径夹住阴影与描边', () => {
  assert.match(bridgeTs, /const shadow = Math\.max\(0, Math\.min\(1, shadowOpacity\)\)/)
  assert.match(bridgeTs, /const stroke = Math\.max\(0, Math\.min\(12, Math\.round\(strokeWidth\)\)\)/)
  assert.match(bridgeTs, /shadow_rgba: `rgba\(0, 0, 0, \$\{shadow\.toFixed\(2\)\}\)`/)
  assert.match(bridgeTs, /stroke_width_px: stroke/)
})
check('帧渲染透传字重/阴影/描边并保留原默认值', () => {
  assert.match(bridgeTs, /  weight: number = 600,/)
  assert.match(bridgeTs, /  shadowOpacity: number = 0\.72,/)
  assert.match(bridgeTs, /  strokeWidth: number = 2/)
  assert.match(bridgeTs, /      weight,\n      shadowOpacity,\n      strokeWidth\n    \)/)
})
check('降级帧也夹住背景透明度并尊重字重', () => {
  assert.match(bridgeTs, /const bg = Math\.max\(0, Math\.min\(1, bgOpacity\)\)\n  return \{/)
  assert.match(bridgeTs, /font_weight: Math\.max\(100, Math\.min\(900, weight\)\),/)
})
check('标题归一化字符集与 Rust 完全一致', () => {
  const rustLiteral = downloadRs.match(/let chars_to_remove = "((?:[^"\\]|\\.)*)";/)
  assert.ok(rustLiteral, '未找到 Rust 的 chars_to_remove 字面量')
  const rustSet = new Set()
  const raw = rustLiteral[1]
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[++i]
      rustSet.add(next === 'n' ? '\n' : next)
      continue
    }
    rustSet.add(raw[i])
  }
  const tsClass = bridgeTs.match(/replace\(\/\[(\\s[^\n]*?)\]\/g, ''\)/)
  assert.ok(tsClass, '未找到 TS 的归一化字符类')
  const tsSet = new Set()
  const cls = tsClass[1]
  for (let i = 0; i < cls.length; i++) {
    if (cls[i] !== '\\') {
      tsSet.add(cls[i])
      continue
    }
    const next = cls[++i]
    if (next === 's') continue
    tsSet.add(next)
  }
  const rustOnly = [...rustSet].filter((c) => !/\s/u.test(c) && !tsSet.has(c))
  const tsOnly = [...tsSet].filter((c) => !rustSet.has(c))
  assert.deepEqual(rustOnly, [], `TS 少删这些字符：${JSON.stringify(rustOnly)}`)
  assert.deepEqual(tsOnly, [], `TS 多删这些字符：${JSON.stringify(tsOnly)}`)
})

// —— 8. 跨文件约定：注释互相指向，避免下次只改一侧 ——
section('8. 跨文件互相指向')
check('bridge.ts 归一化注释指向 download.rs', () => {
  assert.match(bridgeTs, /crates\/aurora-core\/src\/download\.rs:259/)
})
check('bridge.ts 外观 clamp 注释指向 lyrics.rs', () => {
  assert.match(bridgeTs, /crates\/aurora-core\/src\/lyrics\.rs/)
})
check('manager.ts FLAC 兜底注释指向 download.rs', () => {
  assert.match(managerTs, /parse_flac_streaminfo_tag_bytes/)
})
check('download.rs 归一化注释要求与 bridge.ts 同步', () => {
  assert.match(downloadRs, /bridge\.ts/)
})

// —— 9. A-4/A-5/A-6 补丁：原子替换、TTL 上限、保序去重 ——
section('9. A-4/A-5/A-6 补丁')
check('looks_like_audio_head 覆盖 TS 的全部容器分支', () => {
  const at = downloadRs.indexOf('pub fn looks_like_audio_head')
  assert.ok(at > 0, '未找到 looks_like_audio_head')
  const body = downloadRs.slice(at, at + 1200)
  for (const magic of ['fLaC', 'OggS', 'RIFF', 'ID3']) {
    assert.ok(body.includes(magic), `缺少容器魔数 ${magic}`)
  }
  assert.match(body, /head\[0\] == 0xff && \(head\[1\] & 0xe0\) == 0xe0/)
})
check('download.rs 注明与 src/main/crypto/mflac.ts 的 looksLikeAudio 等价', () => {
  assert.match(downloadRs, /src\/main\/crypto\/mflac\.ts/)
})
check('replace_file_atomically 先校验再 rename，且 rename 前 sync_all', () => {
  const at = downloadRs.indexOf('pub fn replace_file_atomically')
  assert.ok(at > 0, '未找到 replace_file_atomically')
  const body = downloadRs.slice(at, at + 2000)
  const validateAt = body.indexOf('validate(')
  const renameAt = body.indexOf('rename(')
  assert.ok(validateAt > 0 && renameAt > validateAt, `validate=${validateAt} rename=${renameAt}：校验必须在改名之前`)
  assert.match(body, /sync_all\(\)/, 'rename 前必须 sync_all，否则掉电会留下名字对、内容空的文件')
})
check('临时文件由 TempFileGuard 兜底删除', () => {
  assert.match(downloadRs, /struct TempFileGuard/)
  assert.match(downloadRs, /impl Drop for TempFileGuard/)
  assert.match(downloadRs, /remove_file\(&self\.path\)/)
})
check('临时文件名带 .tmp- 与进程 id，且不替换原扩展名', () => {
  assert.match(downloadRs, /\.tmp-\{\}-\{seq\}/)
  assert.match(downloadRs, /std::process::id\(\)/)
  assert.match(downloadRs, /with_file_name\(name\)/)
})
check('A-4 的 4 条 cargo 测试都在', () => {
  for (const name of [
    'replace_file_atomically_keeps_original_when_write_fails',
    'replace_file_atomically_keeps_original_when_validation_rejects',
    'replace_file_atomically_swaps_in_valid_result_and_leaves_no_temp',
    'looks_like_audio_head_matches_ts_container_contract'
  ]) {
    assert.ok(downloadRs.includes(name), `缺少测试 ${name}`)
  }
})
check('audio_decrypt_qmc2_file 走临时文件而不是原地改写', () => {
  assert.match(nativeRs, /download::replace_file_atomically/)
  assert.match(nativeRs, /download::looks_like_audio_head/)
  assert.doesNotMatch(nativeRs, /SeekFrom::Start/, '原地 seek 覆盖写必须彻底移除')
})
check('A-5 缓存 TTL 有上限且用饱和运算', () => {
  assert.match(providerRs, /const MAX_CACHE_TTL_SECS: u64 = 24 \* 60 \* 60;/)
  assert.match(providerRs, /cache_ttl\.min\(MAX_CACHE_TTL_SECS\)/)
  assert.match(providerRs, /saturating_mul\(1000\)/)
  assert.ok(providerRs.includes('clamps_oversized_cache_ttl_instead_of_overflowing'))
})
check('A-6 艺人保序去重（不再用只去相邻的 Vec::dedup）', () => {
  assert.match(metadataRs, /fn dedup_artists\(artists: Vec<String>\) -> Vec<String>/)
  assert.match(metadataRs, /seen\.insert/)
  assert.doesNotMatch(metadataRs, /artists\.dedup\(\);/)
  assert.ok(metadataRs.includes('dedups_artists_preserving_first_seen_order'))
})

/** 从 marker 截取到 endMarker；endMarker 缺失时退化为固定长度窗口。 */
function sliceText(text, marker, endMarker, fallbackLength = 2000) {
  const start = text.indexOf(marker)
  assert.ok(start > -1, 'marker not found: ' + marker)
  const end = endMarker ? text.indexOf(endMarker, start + marker.length) : -1
  return end > start ? text.slice(start, end) : text.slice(start, start + fallbackLength)
}

// —— 7. 句柄表淘汰必须确定性且不驱逐在用句柄（K-4） —— //
section('7. aurora-native 句柄表淘汰契约（K-4）')

check('K-4 不再按哈希序淘汰（无 keys().next() 残留）', () => {
  assert.doesNotMatch(
    nativeRs,
    /keys\(\)\.next\(\)/,
    '按哈希序取第一个 key 的淘汰方式必须彻底移除'
  )
})

check('K-4 五张有界句柄表都换成带创建序号的 SeqTable', () => {
  for (const name of [
    'REMOTE_SHADOW_SESSIONS',
    'STREAM_CACHES',
    'STREAM_DECODERS',
    'DSP_PIPELINES',
    'AUDIO_SINKS'
  ]) {
    const decl = new RegExp('static ' + name + ': OnceLock<Mutex<SeqTable<')
    assert.match(nativeRs, decl, name + ' 必须换成 SeqTable')
  }
  assert.match(nativeRs, /struct SeqTable<K, V> \{/)
  assert.match(nativeRs, /created: HashMap<K, u64>,/)
  assert.match(nativeRs, /static NEXT_CREATED_SEQ: AtomicU64 = AtomicU64::new\(1\);/)
})

check('K-4 五处淘汰都走 evict_one 并传入 in-use 判定', () => {
  const sites = [
    ['sessions', 'shadow_session_in_use'],
    ['caches', 'stream_cache_in_use'],
    ['decoders', 'stream_decoder_in_use'],
    ['pipelines', 'dsp_pipeline_in_use'],
    ['sinks', 'audio_sink_in_use']
  ]
  for (const [table, predicate] of sites) {
    const call = new RegExp(table + '\\.evict_one\\(' + predicate + '\\);')
    assert.match(nativeRs, call, table + ' 的淘汰必须传入 ' + predicate)
  }
  const evictions = nativeRs.match(/evict_one\(\w+_in_use\);/g) || []
  assert.equal(evictions.length, 5, '五个上限站点必须各有一处带 in-use 判定的淘汰调用')
})

check('K-4 淘汰顺序由创建序号决定，不依赖 hash 迭代顺序', () => {
  const evict = sliceText(nativeRs, 'fn evict_one(', 'if let Some((_, key)) = order.first()', 1600)
  assert.match(evict, /order\.sort_by_key\(\|\(seq, _\)\| \*seq\);/)
  assert.match(evict, /\.created\s*\.iter\(\)/)
  assert.match(evict, /if !busy \{/)
  assert.match(
    nativeRs,
    /let seq = NEXT_CREATED_SEQ\.fetch_add\(1, Ordering::Relaxed\);/,
    '每个新 key 必须领取单调递增的创建序号'
  )
})

check('K-4 每个 in-use 判定都读真实运行状态', () => {
  const shadow = sliceText(nativeRs, 'fn shadow_session_in_use', 'fn stream_cache_in_use', 600)
  assert.match(shadow, /PlaybackState::Buffering \| PlaybackState::Playing/)

  const cache = sliceText(nativeRs, 'fn stream_cache_in_use', 'fn stream_decoder_in_use', 900)
  assert.match(cache, /Arc::strong_count\(cache\) > 1/)
  assert.match(cache, /guard\.current_cursor\(\) > 0/)

  const decoder = sliceText(nativeRs, 'fn stream_decoder_in_use', 'fn dsp_pipeline_in_use', 600)
  assert.match(decoder, /StreamDecodeState::Decoding \| StreamDecodeState::Underflow/)

  const sink = sliceText(nativeRs, 'fn audio_sink_in_use', 'fn dsp_pipelines', 600)
  assert.match(sink, /NativeSinkStatus::Playing \| NativeSinkStatus::Buffering/)

  const pipeline = sliceText(nativeRs, 'fn dsp_pipeline_in_use', 'fn audio_sink_in_use', 700)
  assert.match(
    pipeline,
    /fn dsp_pipeline_in_use\(_pipeline: &NativeDspPipeline\) -> bool \{\s*false\s*\}/,
    'DSP 流水线在 map 锁外没有可观察的调用窗口，必须如实返回 false 并写明理由'
  )
})

check('K-4 有 cargo 测试断言「正在播放的 sink 不会被淘汰」', () => {
  assert.ok(
    nativeRs.includes('audio_sink_eviction_never_evicts_the_sink_that_is_playing'),
    '缺少播放中 sink 不被淘汰的回归测试'
  )
  assert.match(nativeRs, /fn wait_until_playing\(sink_id: &str\)/)
  assert.match(
    nativeRs,
    /expect\("the playing sink must survive eviction"\)/,
    '测试必须显式断言播放中的 sink 仍在表内'
  )
})
if (failures.length) {
  console.error(`\n${failures.length} 项失败，${passed} 项通过`)
  for (const failure of failures) {
    console.error(`\n- ${failure.name}`)
    console.error(`  ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`)
  }
  process.exit(1)
}
console.log(`\n全部 ${passed} 项契约断言通过`)