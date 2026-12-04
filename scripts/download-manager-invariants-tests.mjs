import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import {
  sanitize,
  isInsideRoot,
  resolveDownloadDir,
  reservePath,
  releasePath,
  isPathReserved
} from '../src/main/modules/download/paths.ts'

console.log('Running download manager invariant tests...')

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'kunyin-dl-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// —— sanitize：只有把 '.' / '..' 整段丢掉才挡得住目录逃逸 ——
assert.equal(sanitize('a/b'), 'a_b', '分隔符不能原样留在文件名里')
assert.equal(sanitize('..'), '', "'..' 必须整段丢弃，替换成 '_' 仍是字面量 ..")
assert.equal(sanitize('../../etc'), 'etc', '连续上跳段必须全部丢弃')
assert.equal(sanitize('专辑/../2024'), '专辑_2024', '中间的 .. 段也要丢')
assert.equal(sanitize('  name.  '), 'name', 'Windows 不允许名字以点或空格结尾')
assert.equal(sanitize('a:b*c?d"e<f>g|h'), 'a_b_c_d_e_f_g_h', '非法字符逐个替换')
assert.equal(sanitize('AUX'), '_AUX', 'Windows 保留设备名必须加前缀，否则创建报 EPERM')
assert.equal(sanitize('con.mp3'), '_con.mp3', '保留名判定看去掉扩展名后的主体')
assert.equal(sanitize('COM1'), '_COM1')
assert.equal(sanitize('LPT9'), '_LPT9')
assert.equal(sanitize('CONSOLE'), 'CONSOLE', '仅前缀相同不算保留名')
assert.equal(sanitize('COM10'), 'COM10', 'COM10 不是保留设备名')

// —— isInsideRoot：前缀比较必须带分隔符 ——
assert.equal(isInsideRoot('C:/root', 'C:/root/album'), true)
assert.equal(isInsideRoot('C:/root', 'C:/root'), true, 'root 自身算在里面')
assert.equal(isInsideRoot('C:/root', 'C:/root2'), false, 'root2 不能被当成 root 的子目录')
assert.equal(isInsideRoot('C:/root', 'C:/root/../outside'), false)

// —— resolveDownloadDir：逃逸必须返回 null 让调用方拒绝任务 ——
withTempDir((root) => {
  assert.equal(resolveDownloadDir(root), root, '不给子目录就用根目录自身')
  assert.equal(resolveDownloadDir(root, 'Album'), join(root, 'Album'))
  assert.equal(resolveDownloadDir(root, '..'), root, '上跳段被丢掉后退回根目录，不会跑出去')
  assert.equal(resolveDownloadDir(root, 'a/../../b'), join(root, 'a_b'), '过滤后仍在根目录内')
  // 子目录优先于歌单名
  assert.equal(resolveDownloadDir(root, 'Sub', 'List'), join(root, 'Sub'))
  assert.equal(resolveDownloadDir(root, '', 'List'), join(root, 'List'), '没有子目录才用歌单名')
})

// —— reservePath：序号从 (1) 起，且并发预留必须拿到不同名字 ——
withTempDir((dir) => {
  const first = reservePath(dir, 'song', '.mp3')
  assert.equal(first.path, join(dir, 'song.mp3'))
  assert.equal(first.baseName, 'song')
  assert.equal(first.replacedExisting, false)

  const second = reservePath(dir, 'song', '.mp3')
  assert.equal(second.path, join(dir, 'song (1).mp3'), '第一个重名文件必须是 (1)，旧实现从 (2) 起')
  assert.equal(second.baseName, 'song (1)')
  assert.equal(isPathReserved(second.path), true)

  // 磁盘上谁都还没有，靠进程内预留表才能避免撞名：song.mp3 与 song (1).mp3 两个预留都活着
  const third = reservePath(dir, 'song', '.mp3')
  assert.equal(third.path, join(dir, 'song (2).mp3'), '两个存活预留都占着，必须继续往后让')

  second.release()
  assert.equal(isPathReserved(second.path), false, 'release 之后名字要能重新分配')
  const fourth = reservePath(dir, 'song', '.mp3')
  assert.equal(fourth.path, join(dir, 'song (1).mp3'), '释放出来的名字要能立刻复用')

  // 磁盘上真的存在同名文件时也要跳过——这是跨进程唯一的依据
  fourth.release()
  third.release()
  first.release()
  writeFileSync(join(dir, 'song.mp3'), '')
  const byDisk = reservePath(dir, 'song', '.mp3')
  assert.equal(byDisk.path, join(dir, 'song (1).mp3'), '磁盘上已有的名字必须跳过')
  byDisk.release()
})

// allowExisting：覆盖模式选中已存在的名字，但只做标记，绝不删文件
withTempDir((dir) => {
  const existing = join(dir, 'song.flac')
  writeFileSync(existing, 'keep-me')
  const reserved = reservePath(dir, 'song', '.flac', { allowExisting: true })
  assert.equal(reserved.path, existing)
  assert.equal(reserved.replacedExisting, true, '覆盖模式要标记出来，改名走原子替换而不是先删')
  assert.equal(readFileSync(existing, 'utf-8'), 'keep-me', '预留在任何情况下都不能删除用户已有文件')
  reserved.release()

  const skipping = reservePath(dir, 'song', '.flac', { allowExisting: false })
  assert.equal(skipping.path, join(dir, 'song (1).flac'), '非覆盖模式必须跳过已存在的名字')
  skipping.release()
})

// 同名过多要抛错而不是死循环
withTempDir((dir) => {
  const exists = () => true
  assert.throws(
    () => reservePath(dir, 'song', '.mp3', { exists, allowExisting: false }),
    /找到可用文件名/,
    '序号用尽必须报错，不能无限循环'
  )
})

// —— manager.ts 源码级不变量：防回归，改坏了要红 ——
const managerSource = readFileSync(
  resolve(import.meta.dirname, '../src/main/modules/download/manager.ts'),
  'utf-8'
)
assert.ok(
  !/if \(existsSync\([^)]*\)\)\s*unlinkSync\(/.test(managerSource),
  '不允许「先删同名文件再改名」：rename 失败就白丢用户文件，renameSync 本身可原子替换'
)
assert.ok(
  !/suffix = 1/.test(managerSource),
  '序号必须从 reservePath 的 0 起算，旧实现从 1 起导致第一个重名文件叫 (2)'
)
assert.ok(
  !/2 \* 1024 \* 1024 \* 1024/.test(managerSource),
  '单文件上限必须用 NATIVE_MAX_FILE_BYTES 常量，不能写死'
)
assert.ok(
  /export function flushDownloadTasks/.test(managerSource),
  '退出前必须能把防抖中的队列立即落盘'
)
assert.ok(
  /app\.on\('will-quit', flushDownloadTasks\)/.test(managerSource),
  'flushDownloadTasks 必须挂到 will-quit，否则退出时最后一次变更丢失'
)
assert.ok(
  /resolveDownloadDir/.test(managerSource),
  '下载目录必须经 resolveDownloadDir 校验，否则子目录能写到下载根目录之外'
)
assert.ok(
  /Range: `bytes=\$\{offset\}-`/.test(managerSource),
  '续传必须带 Range 头'
)
assert.ok(
  /flags: offset > 0 \? 'a' : 'w'/.test(managerSource),
  "续传必须用 'a' 追加，'w' 会把已下字节截断"
)

// —— openStream 必须把 signal 与 idleTimeout 一起交给 requestRaw ——
// 只传 timeout 会留下两个缺口：暂停时「等响应头」这一段要挂到整体超时才回来；
// 响应头到了却不发 body（限流的典型表现）时任务会永远停在「下载中」。
const openStreamStart = managerSource.indexOf('async function openStream(')
const openStreamEnd = managerSource.indexOf('/** 原生写入。')
assert.ok(openStreamStart >= 0 && openStreamEnd > openStreamStart, '必须能定位到 openStream')
const openStreamSource = managerSource.slice(openStreamStart, openStreamEnd)
assert.match(openStreamSource, /signal: AbortSignal/, 'openStream 必须接收调用方的 signal')
assert.match(openStreamSource, /\n\s+signal,/, 'openStream 必须把 signal 透传给 requestRaw')
assert.match(openStreamSource, /idleTimeout:\s*\d+/, 'openStream 必须给 requestRaw 传 idleTimeout')
assert.match(
  managerSource,
  /await openStream\(url, offset, refresh, signal\)/,
  'downloadToFile 必须把自己的 signal 传给 openStream，否则取消掐不断等响应头这一段'
)
// 取消路径直接退出：两条写入分支都先看 signal，避免把「已取消」当成断流去续传。
// 原生写分支不能按单行正则断言：源码把「取消」写成带注释的多行块，中间还夹一句
// recoverNativeTemp 抢救 .tmp。这里按位置锚定，忠实表达「先判取消 → 抢救 temp → 抛出，
// 且中间不许出现 continue（出现即意味着掉进续传）」。
const abortIdx = managerSource.indexOf('if (signal.aborted) {')
assert.ok(abortIdx >= 0, '原生写失败分支必须先判 signal.aborted')
const throwFailureIdx = managerSource.indexOf('throw failure', abortIdx)
assert.ok(throwFailureIdx > abortIdx, '原生写失败要先判取消再抛，不能先续传')
assert.ok(
  throwFailureIdx - abortIdx < 500,
  '判取消与抛出必须落在同一个分支内，否则是跨段误配'
)
const abortBranchSource = managerSource.slice(abortIdx, throwFailureIdx)
assert.ok(
  !abortBranchSource.includes('continue'),
  '取消分支不许落进续传（continue），否则已取消的下载会被当成断流重连'
)
assert.ok(
  abortBranchSource.includes('recoverNativeTemp'),
  '取消时也要先抢救 .tmp 再抛出，否则 pauseTask 之后无法续传'
)
assert.match(managerSource, /if \(signal\.aborted\) throw error/, 'Node 写失败要先判取消再续传')

console.log('download manager invariant tests: all passed')
