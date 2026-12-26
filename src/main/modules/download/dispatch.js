/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * 下载域 Rust 原生调度助手（MR-05，纯 JS）。
 * 通过命名空间访问 bridge-runtime.js，兼容测试桩里只有旧下载导出的模块替身：
 * - 导出缺失（返回 null/undefined）时非严格模式回退 TS 参考实现；
 * - KUNYIN_LEGACY_DOWNLOAD_JS=1 强制 TS 回退；KUNYIN_DOWNLOAD_STRICT_NATIVE=1 禁止回退；
 * - 两个开关互斥抛错；原生自身抛出的业务错误直接向上抛。
 */
import * as runtimeModule from '../../native/bridge-runtime.js'

const runtime = /** @type {Record<string, unknown>} */ (runtimeModule)

function flagOn(value) {
  return value === '1' || value === 'true'
}

export function legacyDownloadJsForced() {
  return flagOn(process.env.KUNYIN_LEGACY_DOWNLOAD_JS)
}

export function strictDownloadNativeForced() {
  return flagOn(process.env.KUNYIN_DOWNLOAD_STRICT_NATIVE)
}

function assertSwitchConsistency() {
  if (legacyDownloadJsForced() && strictDownloadNativeForced()) {
    throw new Error('KUNYIN_LEGACY_DOWNLOAD_JS 与 KUNYIN_DOWNLOAD_STRICT_NATIVE 不能同时启用')
  }
}

export function shouldUseNativeDownload() {
  assertSwitchConsistency()
  return !legacyDownloadJsForced()
}

export function callNativeDownloadRaw(name, ...args) {
  assertSwitchConsistency()
  if (legacyDownloadJsForced()) return undefined
  const fn = runtime[name]
  if (typeof fn !== 'function') {
    if (strictDownloadNativeForced()) {
      throw new Error(`Rust 下载模块不可用：原生模块缺少 ${name} 导出`)
    }
    return undefined
  }
  const result = fn(...args)
  if ((result == null || result === undefined) && strictDownloadNativeForced()) {
    throw new Error(`Rust 下载模块不可用：原生导出 ${name} 返回空值`)
  }
  return result
}
