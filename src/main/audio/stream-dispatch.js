/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * 流式协议状态机 Rust 原生调度（MR-06，纯 JS）。
 * 命名空间访问 bridge-runtime.js：缺导出（返回 null/undefined）非严格模式回退 TS；
 * KUNYIN_LEGACY_STREAM_JS=1 强制 TS；KUNYIN_STREAM_STRICT_NATIVE=1 禁回退；两开关互斥。
 */
import * as runtimeModule from '../native/bridge-runtime.js'

const runtime = /** @type {Record<string, unknown>} */ (runtimeModule)

function flagOn(value) {
  return value === '1' || value === 'true'
}

export function legacyStreamJsForced() {
  return flagOn(process.env.KUNYIN_LEGACY_STREAM_JS)
}

export function strictStreamNativeForced() {
  return flagOn(process.env.KUNYIN_STREAM_STRICT_NATIVE)
}

function assertSwitchConsistency() {
  if (legacyStreamJsForced() && strictStreamNativeForced()) {
    throw new Error('KUNYIN_LEGACY_STREAM_JS 与 KUNYIN_STREAM_STRICT_NATIVE 不能同时启用')
  }
}

export function callNativeStreamRaw(name, ...args) {
  assertSwitchConsistency()
  if (legacyStreamJsForced()) return undefined
  const fn = runtime[name]
  if (typeof fn !== 'function') {
    if (strictStreamNativeForced()) {
      throw new Error(`Rust 流协议状态机不可用：原生模块缺少 ${name} 导出`)
    }
    return undefined
  }
  const result = fn(...args)
  if ((result == null || result === undefined) && strictStreamNativeForced()) {
    throw new Error(`Rust 流协议状态机不可用：原生导出 ${name} 返回空值`)
  }
  return result
}
