/**
 * 下载文件名与目录的纯函数工具。
 *
 * 不 import electron：本模块要能被 `node scripts/download-manager-invariants-tests.mjs` 直接加载验证。
 *
 * 两件事：
 * - 选名即占用：把「挑一个没被用的文件名」和「占住它」合成一步。并发任务各自挑名时，
 *   只看磁盘会挑到同一个名字（磁盘上谁都还没有），于是共用一个 .tmp 互相覆盖。
 * - 目录解析：用户填的子目录/歌单名先过滤，再校验解析结果没跑出下载根目录。
 */
import { existsSync } from 'node:fs'
import { callNativeDownloadRaw } from './dispatch.js'
import { join, resolve, sep } from 'node:path'

/** 文件名非法字符：Windows 保留字符 + 两种路径分隔符 */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|]/g
/**
 * Windows 保留设备名。这类名字创建必失败，且报错是 EINVAL/EPERM，从现象几乎无法反推原因；
 * 判定看「去掉扩展名后的主体」，所以 `CON` 和 `CON.mp3` 都要挡——一首叫《AUX》的歌就能触发。
 */
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
/** 预留表最多试这么多个序号；超过说明目录里同名文件成堆，宁可报错也不要死循环 */
const MAX_NAME_SUFFIX = 10000

/** Windows 文件系统大小写不敏感，预留表按小写比较，否则 `A.mp3` 与 `a.mp3` 会被当成两个名字 */
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/**
 * 过滤一段用户可填的名字（子目录名、歌单名、歌曲名）。
 *
 * 先按分隔符切段再过滤：整段是 `.`/`..` 的必须丢掉——只把分隔符换成 `_` 的话，
 * `..` 仍是字面量 `..`，join 之后照样会往上跳一级。
 */
export function sanitize(name: string): string {
  const native = callNativeDownloadRaw('nativeDownloadSanitizeName', name)
  if (typeof native === 'string') return native
  return sanitizeLegacy(name)
}

/** 原 better/TS 版净化实现，作为无原生模块或 KUNYIN_LEGACY_DOWNLOAD_JS=1 时的回退。 */
export function sanitizeLegacy(name: string): string {
  const segments = name
    .split(/[\\/]+/)
    .map((segment) => segment.replace(ILLEGAL_NAME_CHARS, '_').trim().replace(/[. ]+$/, ''))
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .map(avoidReservedDeviceName)
  return segments.join('_')
}

/** `CON` / `AUX.mp3` 这类名字加下划线前缀变成可创建的名字 */
function avoidReservedDeviceName(segment: string): string {
  const stem = segment.split('.')[0] ?? ''
  return RESERVED_DEVICE_NAME.test(stem) ? `_${segment}` : segment
}

/** `target` 是否落在 `root` 之内（含 root 自身）。比较带分隔符，避免 `KUNYIN2` 被当成 `KUNYIN` 的子目录。 */
export function isInsideRoot(root: string, target: string): boolean {
  const rootPath = resolve(root)
  const targetPath = resolve(target)
  if (pathKey(targetPath) === pathKey(rootPath)) return true
  const prefix = rootPath.endsWith(sep) ? rootPath : rootPath + sep
  return pathKey(targetPath).startsWith(pathKey(prefix))
}

/**
 * 解析下载目录。返回 null 表示这个子目录会跑出下载根目录，调用方必须拒绝该任务。
 * 子目录优先于歌单名（整专下载已带专辑名时不再叠一层歌单目录）。
 */
export function resolveDownloadDir(
  root: string,
  subDir?: string,
  listName?: string
): string | null {
  const rootPath = resolve(root)
  const segment = sanitize(subDir ?? '') || sanitize(listName ?? '')
  if (!segment) return rootPath
  const target = resolve(rootPath, segment)
  return isInsideRoot(rootPath, target) ? target : null
}

/** 一次成功预留：路径在进程内独占，直到 release() */
export interface ReservedPath {
  /** 最终文件路径 */
  path: string
  /** 不含扩展名的最终基名：改名、写 .lrc 都要跟它保持一致 */
  baseName: string
  /** 预留时该名字在磁盘上已经存在（settings.download.overwriteExisting 明确要求替换） */
  replacedExisting: boolean
  /** 释放预留。改名后必须释放旧名，否则那个文件名会被永久占住 */
  release: () => void
}

/** 进程内已预留的路径（按 pathKey 归一）。只防本进程内的并发，跨进程靠 existsSync */
const reservedPaths = new Set<string>()

export function releasePath(path: string): void {
  reservedPaths.delete(pathKey(path))
}

export function isPathReserved(path: string): boolean {
  return reservedPaths.has(pathKey(path))
}

export interface ReserveOptions {
  /** 允许选中一个已存在的名字（覆盖模式）：落盘时原子替换，绝不先删除 */
  allowExisting?: boolean
  /** 存在性探测的注入点（测试用），默认查磁盘 */
  exists?: (path: string) => boolean
}

/**
 * 挑一个可用文件名并占用它。序号从 1 起：base、base (1)、base (2)…
 * （旧实现从 2 起，第一个重名文件就叫 base (2)，用户看不出 base (1) 去哪了。）
 */
export function reservePath(
  dir: string,
  baseName: string,
  ext: string,
  options: ReserveOptions = {}
): ReservedPath {
  const exists = options.exists ?? existsSync
  const allowExisting = options.allowExisting ?? false
  for (let suffix = 0; suffix <= MAX_NAME_SUFFIX; suffix++) {
    const name = suffix === 0 ? `${baseName}${ext}` : `${baseName} (${suffix})${ext}`
    const candidate = join(dir, name)
    const key = pathKey(candidate)
    if (reservedPaths.has(key)) continue
    const occupied = exists(candidate)
    if (occupied && !allowExisting) continue
    reservedPaths.add(key)
    return {
      path: candidate,
      baseName: suffix === 0 ? baseName : `${baseName} (${suffix})`,
      replacedExisting: occupied,
      release: () => {
        reservedPaths.delete(key)
      }
    }
  }
  throw new Error(`无法为「${baseName}」找到可用文件名：同目录同名文件过多`)
}
