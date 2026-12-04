/**
 * verify 的前置产物检查。
 *
 * 为什么需要：测试链里有两处对「已构建产物」的硬断言，干净检出时都不存在，
 * 失败点却埋在某个测试套深处，读起来像是测试挂了，而不是「缺构建」：
 *   scripts/m51-transparency-settings-tests.mjs  → crates/aurora-native/aurora-native.win32-x64-msvc.node
 *   scripts/m53-tauri-migration-tests.mjs        → out/renderer/index.html
 * 这里在 lint/typecheck 之前把它们检查掉，并明确指出该跑哪条命令。
 *
 * 故意不自动构建：verify 要保持在秒级、可反复跑，编译 Rust 与打包渲染层
 * 都有分钟级开销。需要一条命令跑完的场合用 npm run verify:full。
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/** 与测试套里的断言一一对应：路径写死成同一份，免得两处漂移 */
const prerequisites = [
  {
    label: '原生模块',
    path: 'crates/aurora-native/aurora-native.win32-x64-msvc.node',
    // 缺 CLI 时 native:build 也会失败，所以两步一起给出来
    fix: ['npm run native:setup', 'npm run native:build'],
  },
  {
    label: '渲染层生产构建产物',
    path: 'out/renderer/index.html',
    fix: ['npm run build'],
  },
]

const missing = prerequisites.filter((item) => !existsSync(resolve(item.path)))

if (missing.length === 0) {
  console.log('  ✓ 前置产物齐全（原生模块、渲染层构建产物）。')
  process.exit(0)
}

console.error('')
console.error('  ✗ 缺少构建产物，测试链必然失败，已提前中止：')
for (const item of missing) {
  console.error('      · ' + item.label + '：' + item.path)
}
console.error('')
console.error('    这不是测试失败，而是还没构建。请先在仓库根目录执行：')
const fixes = [...new Set(missing.flatMap((item) => item.fix))]
for (const fix of fixes) {
  console.error('      ' + fix)
}
console.error('')
console.error('    想用一条命令跑完整条链（含构建）：npm run verify:full')
console.error('    只差静态检查与测试、产物已就绪时：npm run verify')
console.error('')
process.exit(1)
