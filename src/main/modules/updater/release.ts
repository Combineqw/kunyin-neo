/**
 * 桌面版更新的发布索引与挑选规则（纯函数，便于离线测试）。
 *
 * 与上游 v1.1.3 起的更新渠道同口径：发布仓 Combineqw/kunyin-neo，
 * 索引用 desktop-updates 分支的 version.json（失败再回退 GitHub API 的 releases 列表）；
 * 只推送正式版（tag 形如 desktop-vX.Y.Z，跳过 draft / prerelease），
 * 安装包资产必须带 size 与 sha256 digest，下载完成后再由主进程核对。
 */

import { callNativeMr07Raw } from '../mr07-dispatch.js'

export const RELEASE_REPO = 'Combineqw/kunyin-neo'
export const RELEASES_URL = `https://github.com/${RELEASE_REPO}/releases`
export const UPDATE_INDEX_URL = `https://raw.githubusercontent.com/${RELEASE_REPO}/desktop-updates/version.json`
export const UPDATE_API_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=100`

export type InstallerTarget = 'nsis' | 'dmg' | 'AppImage' | 'deb'

export interface UpdateInfo {
  version: string
  logs: string
  releaseUrl: string
  downUrl: string
  fileName: string
  size: number
  sha256: string
}

export function installerFor(platform: string, arch: string, isDeb: boolean): InstallerTarget {
  const raw = callNativeMr07Raw('nativeUpdaterInstallerFor', platform, arch, isDeb)
  if (typeof raw === 'string') return raw as InstallerTarget
  if (platform === 'win32' && arch === 'x64') return 'nsis'
  if (platform === 'darwin' && arch === 'arm64') return 'dmg'
  if (platform === 'linux' && arch === 'x64') return isDeb ? 'deb' : 'AppImage'
  throw new Error('当前架构没有对应的安装包，请查看 GitHub 发布页')
}

export function installerName(version: string, target: InstallerTarget): string {
  if (target === 'nsis') return `kunyin-desktop-${version}-setup.exe`
  if (target === 'deb') return `kunyin-desktop_${version}_amd64.deb`
  return `kunyin-desktop-${version}.${target}`
}

/** 发布说明里只保留「## 📋 更新内容」一节；没有该节时退回整段 body */
export function changelog(body: unknown): string {
  if (typeof body !== 'string') return ''
  const section = /^## 📋 更新内容\r?\n([\s\S]*?)(?=^## 📦 下载与校验)/m.exec(body)
  return (section?.[1] ?? body).trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * version 是否比 current 更新。current 带预发布后缀（如 1.2.0-alpha.12）时，
 * 同主干的正式版（1.2.0）视为更新；纯数字段按数值比较（1.1.10 > 1.1.9）。
 */
export function newer(version: string, current: string): boolean {
  const [base, pre] = current.replace(/^[vV]/, '').split('+')[0].split('-')
  const order = version.localeCompare(base, 'en', { numeric: true })
  return order > 0 || (order === 0 && !!pre)
}

/** 从版本清单（发布数组）里挑出比 current 更新的最新正式版及对应安装包；没有则返回 null */
export function selectUpdate(
  releases: unknown,
  current: string,
  target: InstallerTarget
): UpdateInfo | null {
  const rawNative = callNativeMr07Raw(
    'nativeUpdaterSelectUpdate',
    JSON.stringify(releases),
    current,
    target
  )
  if (typeof rawNative === 'string') {
    const picked = JSON.parse(rawNative) as UpdateInfo | null
    return picked
  }
  if (!Array.isArray(releases)) throw new Error('GitHub 更新清单格式无效')
  let best: UpdateInfo | null = null
  for (const release of releases) {
    if (!isRecord(release) || typeof release.tag_name !== 'string') {
      throw new Error('GitHub 更新清单缺少版本标签')
    }
    if (release.draft || release.prerelease) continue
    const version = /^desktop-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1]
    if (!version || !newer(version, best?.version ?? current)) continue
    if (!Array.isArray(release.assets)) throw new Error('GitHub 更新清单缺少安装包列表')
    const fileName = installerName(version, target)
    const asset = release.assets.find(
      (item): item is Record<string, unknown> =>
        isRecord(item) && item.name === fileName && item.state === 'uploaded'
    )
    if (!asset) continue
    const sha256 =
      typeof asset.digest === 'string' ? /^sha256:([a-f0-9]{64})$/.exec(asset.digest)?.[1] : undefined
    const size = asset.size
    if (!sha256 || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
      throw new Error('GitHub 安装包缺少有效的大小或 SHA-256 校验值')
    }
    best = {
      version,
      logs: changelog(release.body),
      releaseUrl: `${RELEASES_URL}/tag/desktop-v${version}`,
      downUrl: `${RELEASES_URL}/download/desktop-v${version}/${fileName}`,
      fileName,
      size,
      sha256
    }
  }
  return best
}
