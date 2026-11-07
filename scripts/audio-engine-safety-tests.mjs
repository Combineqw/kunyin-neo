/**
 * 音频引擎（crates/aurora-audio）安全契约测试。
 *
 * 这里断言的是 cargo test 之外、只能靠「跨文件/跨层一致」保证的契约：
 *  - Read/Seek 的 EOF 语义必须与 symphonia 的重试约定兼容，否则解码线程会空转；
 *  - 内存记账、临时文件清理、seek 代数这些不变式跨越多条路径，改一处就会在别处失守；
 *  - 错误必须能被上层看见，不能被伪装成「正常播完」。
 * 纯算法正确性由 crates/aurora-audio 的 cargo test 覆盖，本文件不重复实现算法。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel) => readFileSync(resolve(rel), 'utf-8')
const cacheRs = read('crates/aurora-audio/src/cache.rs')
const streamRs = read('crates/aurora-audio/src/stream_decoder.rs')
const sinkRs = read('crates/aurora-audio/src/sink.rs')
const audioRs = read('crates/aurora-audio/src/lib.rs')
const audioCargo = read('crates/aurora-audio/Cargo.toml')

const failures = []
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failures.push({ name, error })
    console.log('  FAIL ' + name)
    console.log('       ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
  }
}
function section(title) {
  console.log('\n' + title)
}
/** 从 marker 处截取到 endMarker；endMarker 缺失时退化为固定长度窗口。 */
function sliceFrom(text, marker, endMarker, fallbackLength = 4000) {
  const start = text.indexOf(marker)
  assert.ok(start > -1, 'marker not found: ' + marker)
  const end = endMarker ? text.indexOf(endMarker, start + marker.length) : -1
  return end > start ? text.slice(start, end) : text.slice(start, start + fallbackLength)
}

console.log('Running audio engine safety contract tests...')

// —— 1. H-1：StreamCache 的 Read 语义 —— //
section('1. crates/aurora-audio/src/cache.rs 的 Read 契约（H-1）')

const readImpl = sliceFrom(cacheRs, 'impl Read for StreamCache', 'impl Seek for StreamCache', 6000)

check('Read 只在已知 total_length 且游标到达时才返回 Ok(0)', () => {
  const eofGuard = readImpl.indexOf('if self.read_cursor >= total {')
  assert.ok(eofGuard > -1, 'EOF 必须由 total_length 与游标共同判定')
  assert.match(readImpl.slice(eofGuard, eofGuard + 200), /return Ok\(0\);/)
  const zeroReturns = readImpl.match(/return Ok\(0\);/g) || []
  assert.equal(
    zeroReturns.length,
    2,
    '只有「空缓冲区」与「已知终点」两处可以返回 Ok(0)'
  )
  // 顺序断言必须先证明左侧存在，否则 needle 消失时 -1 < n 恒真。
  const emptyCheck = readImpl.indexOf('buf.is_empty()')
  assert.ok(emptyCheck > -1, 'Read 必须先处理空缓冲区')
  assert.ok(emptyCheck < readImpl.indexOf('Ok(0)'), '空缓冲区分支必须先于终点分支')
  assert.match(
    readImpl.slice(emptyCheck, emptyCheck + 80),
    /return Ok\(0\);/,
    '空缓冲区分支自己就要返回 Ok(0)，不能顺手把未知 total_length 也算成 EOF'
  )
})

check('未缓冲的空洞返回 WouldBlock 而不是 Ok(0)', () => {
  const gap = readImpl.indexOf('contiguous == 0')
  const wouldBlock = readImpl.indexOf('io::ErrorKind::WouldBlock')
  assert.ok(gap > -1, 'Read 必须显式识别 contiguous == 0 的空洞')
  assert.ok(wouldBlock > gap, '空洞分支必须返回 WouldBlock')
  assert.match(readImpl, /stream cache underrun at offset/)
  assert.doesNotMatch(readImpl.slice(gap, gap + 400), /Ok\(0\)/)
})

check('不使用 Interrupted（symphonia 会无限重试该 kind）', () => {
  assert.doesNotMatch(cacheRs, /ErrorKind::Interrupted/)
  assert.match(readImpl, /WouldBlock/)
})

check('磁盘分支与内存分支的零字节读同样返回 WouldBlock', () => {
  assert.match(readImpl, /spill file holds no data at offset/)
  assert.match(readImpl, /stream cache holds no readable bytes at offset/)
})

// —— 2. H-2 / H-3：内存记账与临时文件 —— //
section('2. crates/aurora-audio/src/cache.rs 的记账与临时文件（H-2 / H-3）')

const writeChunk = sliceFrom(cacheRs, 'pub fn write_chunk', 'fn spill_to_disk', 4000)

check('覆写同一 offset 时先减旧长度再加新长度', () => {
  const replacedAt = writeChunk.indexOf('let replaced =')
  const sub = writeChunk.indexOf('saturating_sub(replaced)')
  const add = writeChunk.indexOf('saturating_add(data.len())', replacedAt)
  assert.ok(replacedAt > -1, 'write_chunk 必须先取出被覆盖的旧块')
  assert.ok(sub > replacedAt, '写入后必须扣掉被覆盖的旧字节')
  assert.ok(add > sub, '先减后加，否则计数器只增不减')
  assert.match(writeChunk, /map\(\|previous\| previous\.data\.len\(\)\)/)
})

check('内存计数与 memory_chunks 实际字节数保持等式', () => {
  assert.match(writeChunk, /debug_assert_eq!\(/)
  assert.match(writeChunk, /memory accounting must equal the bytes actually held in memory_chunks/)
  assert.match(
    writeChunk,
    /self\.memory_chunks\s*\n?\s*\.values\(\)\s*\n?\s*\.map\(\|chunk\| chunk\.data\.len\(\)\)\s*\n?\s*\.sum::<usize>\(\)/
  )
})

check('TempFileGuard 在 Drop 里删文件，并可用 disarm 提交', () => {
  const guard = sliceFrom(cacheRs, 'struct TempFileGuard', 'impl Read for StreamCache', 3000)
  assert.match(guard, /path: PathBuf/)
  assert.match(guard, /armed: bool/)
  assert.match(guard, /fn disarm\(mut self\) -> PathBuf/)
  assert.match(guard, /impl Drop for TempFileGuard/)
  assert.match(guard, /if self\.armed/)
  assert.match(guard, /fs::remove_file\(&self\.path\)/)
})

check('guard 在文件创建前布防，提交点才 disarm', () => {
  const spill = sliceFrom(cacheRs, 'fn spill_to_disk_impl', 'impl Read for StreamCache', 4000)
  const arm = spill.indexOf('TempFileGuard::new(path.clone())')
  const open = spill.indexOf('OpenOptions::new()')
  const commit = spill.indexOf('guard.disarm()')
  const publish = spill.indexOf('self.spill_file_path = Some(path)')
  assert.ok(arm > -1, '必须在创建文件前布防')
  assert.ok(open > arm, 'guard 必须先于 OpenOptions::open 存在')
  assert.ok(commit > -1, '成功路径必须 disarm')
  assert.ok(publish > commit, '先 disarm 再发布路径，避免提交后被 Drop 删掉')
  assert.match(spill, /spill aborted after \{written_chunks\} of \{\} chunks/)
})

// —— 3. H-4：ResetRequired —— //
section('3. crates/aurora-audio/src/stream_decoder.rs 的 ResetRequired 处理（H-4）')

const decodeFn = sliceFrom(streamRs, 'pub fn decode_next_chunk', 'pub fn seek_ms', 9000)

check('ResetRequired 重建 decoder 后继续，不报 EndOfStream', () => {
  const arm = sliceFrom(decodeFn, 'Err(SymphoniaError::ResetRequired)', 'Err(SymphoniaError::IoError)', 600)
  assert.match(arm, /self\.rebuild_decoder_after_reset\(\)\?/)
  assert.match(arm, /continue;/)
  assert.doesNotMatch(arm, /StreamDecodeState::EndOfStream/)
  assert.doesNotMatch(arm, /StreamDecodeOutput::EndOfStream/)
})

check('重建次数有上限，超限报 Decoder 错误而不是静默结束', () => {
  assert.match(streamRs, /const MAX_RESET_RECOVERIES: u32 = \d+;/)
  assert.match(streamRs, /stream asked for more than \{\} decoder rebuilds without producing a packet/)
  const rebuild = sliceFrom(streamRs, 'fn rebuild_decoder_after_reset', 'pub fn seek_ms', 3000)
  assert.match(rebuild, /if self\.reset_recoveries >= Self::MAX_RESET_RECOVERIES/)
  assert.match(rebuild, /StreamDecodeState::Failed/)
  assert.match(rebuild, /StreamDecodeError::Decoder\(/)
})

check('WouldBlock 被映射成 NeedMoreData 而不是 EOF', () => {
  const arm = sliceFrom(decodeFn, 'Err(SymphoniaError::IoError(error))', 'Ok(Some(audio))', 900)
  assert.match(arm, /io::ErrorKind::WouldBlock/)
  assert.match(arm, /StreamDecodeOutput::NeedMoreData/)
  assert.ok(
    arm.indexOf('WouldBlock') < arm.indexOf('StreamDecodeOutput::NeedMoreData'),
    'WouldBlock 分支必须在 EOF 判定之前返回 NeedMoreData'
  )
})

// —— 4. H-5 / H-6：错误可见性与 seek 代数 —— //
section('4. crates/aurora-audio/src/sink.rs 的错误与 seek 代数（H-5 / H-6）')

check('sink 解码失败保留原因且状态为 Error', () => {
  assert.match(sinkRs, /pub last_error: Option<String>/)
  const arm = sliceFrom(sinkRs, 'Err(error) => {', '}\n            }', 800)
  assert.match(arm, /guard\.status = NativeSinkStatus::Error;/)
  assert.match(arm, /guard\.last_error = Some\(error\.to_string\(\)\);/)
  assert.doesNotMatch(arm, /NativeSinkStatus::Ended/)
})

check('seek_ms 先递增代数再清空队列', () => {
  const seekFn = sliceFrom(sinkRs, 'pub fn seek_ms', 'fn spawn_worker', 3000)
  const bump = seekFn.indexOf('fetch_add(1')
  const flush = seekFn.indexOf('clear_queue')
  assert.ok(bump > -1, 'seek 必须递增 seek_generation')
  assert.ok(flush > bump, '代数必须在清队列之前递增，否则在途 chunk 会被误收')
})

check('worker 在 decode 前采样代数，Chunk 分支先判失效', () => {
  const worker = sliceFrom(sinkRs, 'fn spawn_worker', 'impl Drop for NativeAudioSink', 9000)
  const sample = worker.indexOf('let generation = seek_generation.load(Ordering::Acquire);')
  const decode = worker.indexOf('dec.decode_next_chunk()')
  assert.ok(sample > -1, 'worker 必须采样 seek 代数')
  assert.ok(decode > sample, '采样必须发生在 decode 之前')
  const chunkArm = sliceFrom(worker, 'Ok(StreamDecodeOutput::Chunk(chunk)) =>', 'Ok(StreamDecodeOutput::NeedMoreData)', 1200)
  const guardCall = chunkArm.indexOf('if seek_invalidated(&seek_generation, generation)')
  assert.ok(guardCall > -1, 'Chunk 分支必须用同一个判定函数')
  assert.ok(
    chunkArm.indexOf('continue;') > guardCall,
    '过期 chunk 必须被丢弃而不是推入队列'
  )
  assert.match(sinkRs, /fn seek_invalidated\(seek_generation: &AtomicU64, sampled: u64\) -> bool/)
})

// —— 5. H-5 / H-7：播放引擎状态与设备回退 —— //
section('5. crates/aurora-audio/src/lib.rs 的播放状态与设备回退（H-5 / H-7）')

check('NativePlaybackStatus 提供 Error 变体', () => {
  const statusEnum = sliceFrom(audioRs, 'pub enum NativePlaybackStatus', 'pub struct NativePlaybackSnapshot', 1200)
  assert.match(statusEnum, /Ended,/)
  assert.match(statusEnum, /Error,/)
})

check('播放 worker 的解码失败写 Error 与原因并 break', () => {
  const worker = sliceFrom(audioRs, 'fn spawn_worker', 'fn stop_worker', 12000)
  const arm = sliceFrom(worker, 'Err(error) => {', '}\n            }', 800)
  assert.match(arm, /state\.status = NativePlaybackStatus::Error;/)
  assert.match(arm, /state\.last_error = Some\(error\.to_string\(\)\);/)
  assert.match(arm, /break;/)
  assert.doesNotMatch(arm, /NativePlaybackStatus::Ended/)
  assert.match(audioRs, /pub last_error: Option<String>/)
})

check('严格打开返回 DeviceNotFound，宽松路径标记 device_fell_back', () => {
  assert.match(audioRs, /DeviceNotFound\(String\)/)
  assert.match(audioRs, /audio output device not found: \{name\}/)
  assert.match(audioRs, /pub fn open_device_strict\(/)
  const impl = sliceFrom(audioRs, 'fn open_device_impl', 'pub fn snapshot', 5000)
  const strictCheck = impl.indexOf('if strict {')
  const strictReturn = impl.indexOf('return Err(NativeOutputError::DeviceNotFound(')
  const fallback = impl.indexOf('default_output_device()')
  assert.ok(strictCheck > -1, '严格路径必须显式分支')
  assert.ok(strictReturn > strictCheck, '严格路径必须在回退之前拒绝')
  assert.ok(fallback > strictReturn, '回退只能发生在非严格路径')
  assert.match(impl, /\(fallback, requested_device_name\.is_some\(\)\)/)
})

check('输出快照暴露 requested_device_name 与 device_fell_back', () => {
  const snapshot = sliceFrom(audioRs, 'pub struct NativeOutputSnapshot', 'impl NativeOutputController', 1500)
  assert.match(snapshot, /pub requested_device_name: Option<String>/)
  assert.match(snapshot, /pub device_fell_back: bool/)
  const controller = sliceFrom(audioRs, 'pub fn snapshot', 'pub fn switch_device', 1500)
  assert.match(controller, /requested_device_name: self\.requested_device_name\.clone\(\)/)
  assert.match(controller, /device_fell_back: self\.device_fell_back/)
})

// —— 6. 边界：离线依赖与旧契约残留 —— //
section('6. 依赖与旧契约边界')

check('没有为临时文件引入新的第三方依赖', () => {
  assert.doesNotMatch(audioCargo, /tempfile/)
  assert.doesNotMatch(cacheRs, /use tempfile::/)
})

check('旧契约「空洞返回 Ok(0)」已从 Read 中彻底移除', () => {
  assert.doesNotMatch(readImpl, /if contiguous == 0 \{\s*return Ok\(0\);/)
  const seekStart = cacheRs.indexOf('impl Seek for StreamCache')
  const tail = seekStart > -1 ? cacheRs.slice(seekStart) : ''
  assert.doesNotMatch(tail, /ErrorKind::Interrupted/)
})


// —— 7. 解码失败的可见性与有界重试（K-1 / K-2 / K-3） —— //
section('7. 解码失败必须可见且不得无限重试（K-1 / K-2 / K-3）')

const chunkBranch = sliceFrom(audioRs, 'Ok(Some(chunk)) => {', 'Ok(None) => {', 2000)

check('K-1 中途换格式报 Error 并带上原因，不再伪装成 Ended', () => {
  assert.match(audioRs, /fn chunk_format_mismatch\(expected: PcmFormat, actual: PcmFormat\) -> Option<String>/)
  assert.match(chunkBranch, /if let Some\(reason\) = chunk_format_mismatch\(format, chunk\.format\)/)
  assert.match(chunkBranch, /state\.status = NativePlaybackStatus::Error;/)
  assert.match(chunkBranch, /state\.last_error = Some\(reason\);/)
  assert.doesNotMatch(
    chunkBranch,
    /NativePlaybackStatus::Ended/,
    '格式不匹配被写成 Ended 就等于谎报「正常播完」'
  )
})

check('K-1 错误消息同时给出期望与实际 PcmFormat', () => {
  const helper = sliceFrom(audioRs, 'fn chunk_format_mismatch', 'impl NativePlaybackEngine', 1200)
  assert.match(helper, /expected \{\} ch @ \{\} Hz/)
  assert.match(helper, /got \{\} ch @ \{\} Hz/)
  assert.match(helper, /expected\.channels, expected\.sample_rate/)
  assert.match(helper, /actual\.channels, actual\.sample_rate/)
})

const workerBody = sliceFrom(sinkRs, 'let mut consecutive_decode_errors', null, 9000)

check('K-2 连续解码失败有显式上限常量与计数变量', () => {
  assert.match(sinkRs, /const MAX_CONSECUTIVE_DECODE_ERRORS: u32 = 8;/)
  assert.match(workerBody, /let mut consecutive_decode_errors: u32 = 0;/)
})

check('K-2 超限 break，且成功解码会把连续失败计数清零', () => {
  assert.match(workerBody, /consecutive_decode_errors =\s*consecutive_decode_errors\.saturating_add\(1\);/)
  assert.match(
    workerBody,
    /if consecutive_decode_errors >= MAX_CONSECUTIVE_DECODE_ERRORS \{[\s\S]*?break;/,
    '达到上限必须跳出 worker 循环，而不是继续重试'
  )
  const chunkArm = sliceFrom(workerBody, 'Ok(StreamDecodeOutput::Chunk(chunk)) => {', 'if seek_invalidated', 400)
  assert.match(
    chunkArm,
    /consecutive_decode_errors = 0;/,
    '成功解码必须清零，否则计数不再是「连续」失败'
  )
})

check('K-2 放弃前保留最后一条 last_error', () => {
  const errArm = sliceFrom(workerBody, 'Err(error) => {', 'thread::sleep(Duration::from_millis(15));', 1600)
  assert.match(errArm, /guard\.last_error = Some\(error\.to_string\(\)\);/)
  const assign = errArm.indexOf('guard.last_error = Some(error.to_string());')
  const giveUp = errArm.indexOf('if consecutive_decode_errors >= MAX_CONSECUTIVE_DECODE_ERRORS')
  assert.ok(assign > -1 && giveUp > assign, 'last_error 必须在放弃分支之前写入')
})

check('K-3 seek 成功后清 last_error，且 seek_generation 仍在最前自增', () => {
  const seek = sliceFrom(sinkRs, 'pub fn seek_ms', 'pub fn snapshot', 4000)
  assert.match(seek, /state\.last_error = None;/)
  const bump = seek.indexOf('self.seek_generation.fetch_add(1, Ordering::AcqRel);')
  const clear = seek.indexOf('state.last_error = None;')
  assert.ok(bump > -1, 'seek 必须推进代数')
  assert.ok(clear > bump, '清 last_error 不得打乱 seek_generation 先自增的顺序')
  assert.ok(
    bump < seek.indexOf('endpoint') || bump < seek.indexOf('self.endpoint'),
    'seek_generation 必须早于端点刷新'
  )
})
// —— 8. 切设备要搬走音量与静音（L-1） —— //
section('8. crates/aurora-audio/src/lib.rs 切设备保留音量（L-1）')

check('L-1 SharedPcmQueue 暴露 volume_state，可读回当前音量与静音', () => {
  assert.match(audioRs, /pub fn volume_state\(&self\) -> \(f32, bool\)/)
})

check('L-1 switch_device 在整体替换之前把旧 queue 的音量搬给新 queue', () => {
  const switchFn = sliceFrom(audioRs, 'pub fn switch_device', 'pub fn ', 2500)
  assert.match(switchFn, /volume_state\(\)/, '必须先把旧 queue 的音量读出来')
  assert.match(switchFn, /set_volume\(/, '必须把读到的音量写进新 queue')
  const carryAt = switchFn.indexOf('new_controller.queue.set_volume(')
  const swapAt = switchFn.indexOf('*self = new_controller')
  assert.ok(carryAt > -1, '新 controller 必须显式继承音量，而不是用默认值')
  assert.ok(swapAt > -1, '整体替换仍是唯一赋值点')
  assert.ok(carryAt < swapAt, '必须先搬音量再替换：*self 之后再写就是往新 controller 自己的值上写')
})

if (failures.length) {
  console.error('\n' + failures.length + ' 项失败，' + passed + ' 项通过')
  for (const failure of failures) {
    console.error('\n- ' + failure.name)
    console.error('  ' + (failure.error instanceof Error ? failure.error.message : String(failure.error)))
  }
  process.exit(1)
}

console.log('\n全部 ' + passed + ' 项契约断言通过')
