/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * MR-07（更新器/公告状态机 F3、卡密认证 F2）Rust 原生调度助手（纯 JS）。
 * 缺导出返回 undefined 以便 TS 参考实现回退；开关：
 * KUNYIN_LEGACY_MR07_JS=1 强制 TS 回退；KUNYIN_MR07_STRICT_NATIVE=1 禁止回退；两开关互斥。
 */
import * as runtimeModule from '../native/bridge-runtime.js'

const runtime = /** @type {Record<string, unknown>} */ (runtimeModule)

function flagOn(value) {
  return value === '1' || value === 'true'
}

export function legacyMr07JsForced() {
  return flagOn(process.env.KUNYIN_LEGACY_MR07_JS)
}

export function strictMr07NativeForced() {
  return flagOn(process.env.KUNYIN_MR07_STRICT_NATIVE)
}

function assertSwitchConsistency() {
  if (legacyMr07JsForced() && strictMr07NativeForced()) {
    throw new Error('KUNYIN_LEGACY_MR07_JS 与 KUNYIN_MR07_STRICT_NATIVE 不能同时启用')
  }
}

export function callNativeMr07Raw(name, ...args) {
  assertSwitchConsistency()
  if (legacyMr07JsForced()) return undefined
  const fn = runtime[name]
  if (typeof fn !== 'function') {
    if (strictMr07NativeForced()) {
      throw new Error(`Rust MR-07 模块不可用：原生模块缺少 ${name} 导出`)
    }
    return undefined
  }
  const result = fn(...args)
  if ((result == null || result === undefined) && strictMr07NativeForced()) {
    throw new Error(`Rust MR-07 模块不可用：原生导出 ${name} 返回空值`)
  }
  return result
}
