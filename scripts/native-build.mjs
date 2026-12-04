/**
 * 编译 aurora-native 的包装脚本。
 *
 * 存在的唯一理由：rustup 安装时用了 --no-modify-path，cargo 不在系统 PATH 里，
 * 直接 `napi build` 会报 'cargo' is not recognized。这里在启动子进程前把
 * %USERPROFILE%\.cargo\bin 注入 PATH，用户就不需要「记得先设环境变量」。
 *
 * 若将来 cargo 已进系统 PATH，这段注入是无害的幂等操作。
 *
 * 附带承担的两件事：
 *
 * 1. napi CLI 只认 crate 内的 node_modules/.bin/napi。
 *    npm registry 上不存在名为 `napi` 的包（真正的 CLI 是 @napi-rs/cli），
 *    旧实现在 CLI 缺失时回退到 `npx napi`，在干净检出上必然报
 *    npm error code ENOVERSIONS / No versions available for napi。
 *    那条回退不提供任何成功可能，只把「crate 里没装 CLI」这个真因埋进
 *    一段看起来像网络错误的输出里，所以直接删掉，改为明确报错。
 *
 * 2. --setup：把 @napi-rs/cli 安装进 crates/aurora-native/node_modules。
 *    它是 crate 自己的 devDependency，根目录 npm install 不会带进来；
 *    之前靠手工在该目录临时安装，检出即丢失。
 *    这里选择「显式 setup 命令」而不是在 build 里自动联网安装：
 *    构建命令保持无网络副作用（离线机器报错就报错，不会静默降级），
 *    CI 也就能把联网装依赖这一步单独提出来做缓存。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const crateDir = resolve(here, '..', 'crates', 'aurora-native')
const isWinPlatform = process.platform === 'win32'
const napiBin = join(crateDir, 'node_modules', '.bin', isWinPlatform ? 'napi.cmd' : 'napi')

// napi.cmd 内部会直接调用 "node"。本机的 node 可能不在系统 PATH 里
// （版本管理器 / 托管运行时启动时就是这样），那样 .cmd 会报
// '"node"' is not recognized。
// 这里无条件把当前进程的 node 目录前置：即使 PATH 里已有 node，
// 前置的也是「正在运行本脚本的那个 node」，版本更确定，且操作幂等。
const nodeDir = dirname(process.execPath)

function withNodeOnPath(base) {
  return { ...base, PATH: nodeDir + delimiter + (base.PATH ?? '') }
}

/** npm 在 Windows 上是 npm.cmd，和 napi 同理必须经 cmd.exe 启动 */
function runNpm(args, env) {
  const runner = isWinPlatform ? process.env.ComSpec || 'cmd.exe' : 'npm'
  const finalArgs = isWinPlatform ? ['/c', 'npm', ...args] : args
  // cwd 固定 crateDir：安装目标只能是 crate 自己的 node_modules，不会污染根依赖
  return spawnSync(runner, finalArgs, { cwd: crateDir, env, stdio: 'inherit', shell: false })
}

// ── --setup：只装 crate 内的 napi CLI，不编译 ──
if (process.argv.includes('--setup')) {
  if (existsSync(napiBin)) {
    console.log('  ✓ crates/aurora-native 的 @napi-rs/cli 已就绪，跳过安装（不联网）。')
    process.exit(0)
  }

  console.log('  未找到 crate 内的 @napi-rs/cli，正在 crates/aurora-native 下执行 npm install ...')
  const setup = runNpm(['install', '--no-audit', '--no-fund'], withNodeOnPath(process.env))

  if (setup.error) {
    console.error('  ✗ 启动 npm 失败：' + setup.error.message)
    console.error('    请手动执行：cd crates/aurora-native && npm install')
    process.exit(1)
  }
  if (setup.status !== 0) {
    console.error('')
    console.error('  ✗ 安装 @napi-rs/cli 失败（npm 退出码 ' + setup.status + '）。')
    console.error('    native:build 需要这个 CLI 才能编译，缺了不会跳过、也不会静默继续。')
    console.error('    请确认网络 / 代理可用后重跑 npm run native:setup，')
    console.error('    或手动执行：cd crates/aurora-native && npm install')
    console.error('')
    process.exit(1)
  }
  if (!existsSync(napiBin)) {
    console.error('  ✗ npm install 返回成功，但 ' + napiBin + ' 仍不存在。')
    console.error('    请确认 crates/aurora-native/package.json 的 devDependencies 里有 @napi-rs/cli。')
    process.exit(1)
  }

  console.log('  ✓ @napi-rs/cli 安装完成。')
  process.exit(0)
}

/** 找到 cargo 所在目录：优先系统 PATH，其次 rustup 默认位置 */
function resolveCargoBin() {
  const candidates = [
    join(homedir(), '.cargo', 'bin'),
    process.env.CARGO_HOME ? join(process.env.CARGO_HOME, 'bin') : null,
  ].filter(Boolean)

  for (const dir of candidates) {
    const exe = join(dir, process.platform === 'win32' ? 'cargo.exe' : 'cargo')
    if (existsSync(exe)) return dir
  }

  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cargo'], {
    encoding: 'utf8',
  })
  if (probe.status === 0) return null // 已在 PATH 中，无需注入

  return undefined // 明确表示「装都没装」，与 null（已在 PATH）区分
}

const cargoBin = resolveCargoBin()
if (cargoBin === undefined) {
  console.error('')
  console.error('  ✗ 找不到 cargo。请先安装 Rust 工具链：https://rustup.rs')
  console.error('    装好后重新运行本命令即可，无需手动配置环境变量。')
  console.error('')
  process.exit(1)
}

// 没装 CLI 就不该继续：让它先崩在 spawn 里只会得到 ENOENT，看不出缺什么。
if (!existsSync(napiBin)) {
  console.error('')
  console.error('  ✗ 未找到 napi CLI：' + napiBin)
  console.error('')
  console.error('    @napi-rs/cli 是 crates/aurora-native 自己的 devDependency，')
  console.error('    根目录 npm install 不会把它装进 crate；npm 上也没有名为 "napi" 的包，')
  console.error('    所以这里不再回退到 npx（那只会得到 ENOVERSIONS）。')
  console.error('')
  console.error('    请在仓库根目录执行：')
  console.error('      npm run native:setup')
  console.error('    或手动执行：')
  console.error('      cd crates/aurora-native && npm install')
  console.error('')
  console.error('    装好后重跑 npm run native:build。')
  console.error('')
  process.exit(1)
}

const env = withNodeOnPath(process.env)
const injected = []

// Keep local native rebuilds from consuming every core and exhausting memory.
// CI or a release host can opt into a different value explicitly.
if (!env.CARGO_BUILD_JOBS) env.CARGO_BUILD_JOBS = '2'

if (cargoBin) {
  env.PATH = cargoBin + delimiter + (env.PATH ?? '')
  injected.push('cargo → ' + cargoBin)
}

injected.push('node → ' + nodeDir)

if (injected.length) {
  console.log('  已临时注入 PATH：' + injected.join('，'))
}

// 走本地 napi cli；--release 产出优化后的 .node。
// Windows 下 .cmd 必须经 cmd.exe 启动，但不能同时用 shell:true —— 那会让
// 带空格/引号的路径被二次解析，报 '"node"' is not recognized。
// 这里显式走 cmd /c 并把参数交给 spawnSync 逐个转义，最稳。
const buildArgs = ['build', '--platform', '--release']
const runner = isWinPlatform ? process.env.ComSpec || 'cmd.exe' : napiBin
const args = isWinPlatform ? ['/c', napiBin, ...buildArgs] : buildArgs

const r = spawnSync(runner, args, {
  cwd: crateDir,
  env,
  stdio: 'inherit',
  shell: false,
})
if (r.error) {
  console.error('  ✗ 启动编译器失败：' + r.error.message)
  process.exit(1)
}
process.exit(r.status ?? 1)
