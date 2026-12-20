/**
 * 迷你播放器窗口与主窗口之间的控制命令协议（纯函数，便于单测与桌面歌词合并条复用）。
 *
 * - 命令集合是白名单：窗口回投的任何其他值一律丢弃。
 * - 简单三键（playpause/prev/next）走既有 sendCommand 通道；其余命令经 MEDIA_COMMAND
 *   统一转给主窗口 useMediaSession → player store（与托盘/全局媒体键共用入口）。
 * - seek(ms) 与 volume(0..1) 需要数值负载：非有限数值直接拒绝；音量按 0..1 夹取，seek 取整为非负毫秒。
 */

export const MINI_PLAYER_BASIC_COMMANDS = ['playpause', 'next', 'prev'] as const

export const MINI_PLAYER_EXTENDED_COMMANDS = [
  'favorite',
  'playmode',
  'volumedown',
  'volumeup',
  'volume',
  'seek',
  'togglemute'
] as const

export const MINI_PLAYER_SELF_COMMANDS = ['openmain'] as const

export type MiniPlayerBasicCommand = (typeof MINI_PLAYER_BASIC_COMMANDS)[number]
export type MiniPlayerExtendedCommand = (typeof MINI_PLAYER_EXTENDED_COMMANDS)[number]
export type MiniPlayerSelfCommand = (typeof MINI_PLAYER_SELF_COMMANDS)[number]
export type MiniPlayerDispatchCommand =
  | MiniPlayerBasicCommand
  | MiniPlayerExtendedCommand
  | MiniPlayerSelfCommand

const BASIC: ReadonlySet<string> = new Set(MINI_PLAYER_BASIC_COMMANDS)
const EXTENDED: ReadonlySet<string> = new Set(MINI_PLAYER_EXTENDED_COMMANDS)
const SELF: ReadonlySet<string> = new Set(MINI_PLAYER_SELF_COMMANDS)

export function isMiniPlayerCommand(value: unknown): value is MiniPlayerDispatchCommand {
  return (
    typeof value === 'string' && (BASIC.has(value) || EXTENDED.has(value) || SELF.has(value))
  )
}

export function isBasicMiniPlayerCommand(
  value: MiniPlayerDispatchCommand
): value is MiniPlayerBasicCommand {
  return BASIC.has(value)
}

export function isSelfMiniPlayerCommand(
  value: MiniPlayerDispatchCommand
): value is MiniPlayerSelfCommand {
  return SELF.has(value)
}

export function isExtendedMiniPlayerCommand(
  value: MiniPlayerDispatchCommand
): value is MiniPlayerExtendedCommand {
  return EXTENDED.has(value)
}

export interface MiniPlayerDispatch {
  kind: 'basic' | 'self' | 'extended'
  command: MiniPlayerDispatchCommand
  /** 仅 extended 的 volume/seek 有值；其余为 undefined */
  payload?: number
}

/** 把窗口回投的 (command, payload) 规范化为可执行的分发；非法命令或缺失/非法负载返回 null */
export function resolveMiniPlayerCommand(command: unknown, payload?: unknown): MiniPlayerDispatch | null {
  if (!isMiniPlayerCommand(command)) return null
  if (BASIC.has(command)) return { kind: 'basic', command: command as MiniPlayerBasicCommand }
  if (SELF.has(command)) return { kind: 'self', command: command as MiniPlayerSelfCommand }
  const ext = command as MiniPlayerExtendedCommand
  if (ext === 'volume') {
    if (typeof payload !== 'number' || !Number.isFinite(payload)) return null
    const clamped = Math.max(0, Math.min(1, payload))
    return { kind: 'extended', command: ext, payload: Math.round(clamped * 1000) / 1000 }
  }
  if (ext === 'seek') {
    if (typeof payload !== 'number' || !Number.isFinite(payload)) return null
    return { kind: 'extended', command: ext, payload: Math.max(0, Math.round(payload)) }
  }
  return { kind: 'extended', command: ext }
}
