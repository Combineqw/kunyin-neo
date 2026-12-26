/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * LX Music 歌曲/歌单同步 JSON 编解码（Rust 主路径 + TS 参考回退）。
 * 编解码与 JSON 键序口径由 `aurora-core::sync::codec` 承担（N-API `syncSongFromJson` / `syncSongToJson`）。
 * 缺导出或 `KUNYIN_LEGACY_SYNC_JS=1` 时回退到 `codec-legacy.ts` 的逐字实现。
 */
import type { MusicItem } from '@common'
import { callNativeSyncJson } from './native-dispatch.js'
import {
  songFromJson as songFromJsonLegacy,
  songToJson as songToJsonLegacy
} from './codec-legacy'

function tryNativeJson(exportName: string, value: unknown): { handled: boolean; value: unknown } {
  let input: string
  try {
    input = JSON.stringify(value)
  } catch {
    return { handled: false, value: null }
  }
  const raw = callNativeSyncJson(exportName, input)
  if (raw == null) return { handled: false, value: null }
  return { handled: true, value: JSON.parse(raw) }
}

export function songFromJson(o: Record<string, any>): MusicItem | null {
  const native = tryNativeJson('nativeSyncSongFromJson', o)
  if (native.handled) return native.value as MusicItem | null
  return songFromJsonLegacy(o)
}

export function songToJson(item: MusicItem): Record<string, any> {
  const native = tryNativeJson('nativeSyncSongToJson', item)
  if (native.handled) return native.value as Record<string, any>
  return songToJsonLegacy(item)
}
