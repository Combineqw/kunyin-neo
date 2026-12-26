/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * LX 同步 Rust 原生调度与回退/严格开关（MR-04，纯 JS 以便受限加载守卫复用）。
 * - 默认走原生；导出缺失（bridge-runtime 返回 null/undefined）回退 TS；
 * - KUNYIN_LEGACY_SYNC_JS=1 强制 TS 回退；KUNYIN_SYNC_STRICT_NATIVE=1 禁止回退；
 * - 两开关互斥；原生自身抛出的业务/格式错误直接透传（与 TS 抛错语义一致）。
 */
import * as nativeRuntime from '../../native/bridge-runtime.js'

const runtime = /** @type {Record<string, unknown>} */ (nativeRuntime)

function flagOn(value) {
  return value === '1' || value === 'true'
}

export function legacySyncJsForced() {
  return flagOn(process.env.KUNYIN_LEGACY_SYNC_JS)
}

export function strictSyncNativeForced() {
  return flagOn(process.env.KUNYIN_SYNC_STRICT_NATIVE)
}

export function assertSyncSwitchConsistency() {
  if (legacySyncJsForced() && strictSyncNativeForced()) {
    throw new Error('KUNYIN_LEGACY_SYNC_JS 与 KUNYIN_SYNC_STRICT_NATIVE 不能同时启用')
  }
}

export function shouldUseNativeSync() {
  assertSyncSwitchConsistency()
  return !legacySyncJsForced()
}

/** 缺导出返回 undefined（非严格）或抛错（严格）；原生抛错透传。 */
export function callNativeSyncRaw(name, ...args) {
  assertSyncSwitchConsistency()
  if (legacySyncJsForced()) return undefined
  const fn = runtime[name]
  if (typeof fn !== 'function') {
    if (strictSyncNativeForced()) {
      throw new Error(`Rust 同步模块不可用：原生模块缺少 ${name} 导出`)
    }
    return undefined
  }
  const result = fn(...args)
  if ((result == null || result === undefined) && strictSyncNativeForced()) {
    throw new Error(`Rust 同步模块不可用：原生导出 ${name} 返回空值`)
  }
  return result
}

export function callNativeSyncJson(name, ...args) {
  const raw = callNativeSyncRaw(name, ...args)
  return typeof raw === 'string' ? raw : null
}
