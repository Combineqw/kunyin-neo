import { ipcMain } from 'electron'
import { IpcChannels, type AppSettings, type CacheKind, type DeepPartial } from '@common'
import { handle, sendToAllRenderers } from '../helpers'
import { getSettings, updateSettings } from '../../store/settings'
import { applyProxy, getProxyStatus } from '../../net/proxy'
import { appEvent } from '../../core/events'
import {
  clearLyricCacheAll,
  clearResourceCache,
  clearUrlCache,
  getCacheStats
} from '../../cache/manager'

/**
 * 设置变更的统一出口：广播到全部渲染窗口、通知主进程监听者、按代理变化即时重设。
 *
 * 备份恢复等「不经 IPC 改设置」的路径也必须走这里，否则桌面歌词/迷你播放器窗口
 * 与渲染层状态会和落盘的设置脱节。
 *
 * @param next 已落盘的完整设置。
 * @param patch 触发本次变更的片段；恢复备份时传整份设置，代理因此必定重设。
 */
export function applySettingsChanged(next: AppSettings, patch?: DeepPartial<AppSettings>): void {
  // 广播给主窗口与桌面歌词窗口，便于设置和悬浮工具栏双向同步
  sendToAllRenderers(IpcChannels.SETTINGS_CHANGED, next)
  appEvent.emit('settings-updated', next)
  // 代理设置变更即时生效
  if (patch?.network?.proxy) void applyProxy()
}

export function registerSettingsHandlers(): void {
  handle(IpcChannels.SETTINGS_GET, () => getSettings())
  const commitSettings = (patch: DeepPartial<AppSettings>): AppSettings => {
    const next = updateSettings(patch)
    applySettingsChanged(next, patch)
    return next
  }
  handle(IpcChannels.SETTINGS_SET, commitSettings)
  ipcMain.on(IpcChannels.SETTINGS_SET_SYNC, (event, patch: DeepPartial<AppSettings>) => {
    event.returnValue = commitSettings(patch)
  })
  handle(IpcChannels.SETTINGS_PROXY_STATUS, () => getProxyStatus())

  handle(IpcChannels.CACHE_STATS, () => getCacheStats())
  // 清理后回最新用量，省一次往返
  handle(IpcChannels.CACHE_CLEAR, async (kind: CacheKind) => {
    if (kind === 'resource') await clearResourceCache()
    else if (kind === 'url') clearUrlCache()
    else if (kind === 'lyric') clearLyricCacheAll()
    return getCacheStats()
  })
}
