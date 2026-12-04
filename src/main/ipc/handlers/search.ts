import { IpcChannels, type MusicItem, type MusicListResult, type MusicSource } from '@common'
import { handle } from '../helpers'
import { getProvider } from '../../providers'
import type { BaseProvider } from '../../providers/base'
import { createPlaylistTrackMatcher } from '../../providers/matchTrack'

/** 取音源 provider；未注册即抛错（IPC 层把 throw 变成渲染层的 rejected promise）。 */
function requireProvider(source: MusicSource): BaseProvider {
  const provider = getProvider(source)
  if (!provider) throw new Error(`未注册的音源 provider: ${source}`)
  return provider
}

const matchPlaylistTrack = createPlaylistTrackMatcher(requireProvider)

/** 搜索相关 IPC —— 分发到主进程各音源 Provider */
export function registerSearchHandlers(): void {
  handle(
    IpcChannels.SEARCH_SONGS,
    async (
      source: MusicSource,
      keyword: string,
      page: number = 0,
      size: number = 20
    ): Promise<MusicListResult> => {
      // 音源未注册是配置/版本问题，必须让渲染层看见：
      // 返回空列表会把它伪装成「搜不到」，用户永远等不到可诊断的错误。
      const provider = requireProvider(source)
      return provider.search(keyword, page, size)
    }
  )
  handle(IpcChannels.SEARCH_MATCH_TRACK, (source: MusicSource, item: MusicItem) =>
    matchPlaylistTrack(source, item)
  )
  handle(IpcChannels.SEARCH_HOT, async (source: MusicSource): Promise<string[]> => {
    return requireProvider(source).getHotSearch()
  })
  handle(
    IpcChannels.SEARCH_TIP,
    async (source: MusicSource, keyword: string): Promise<string[]> => {
      return requireProvider(source).getSearchTip(keyword)
    }
  )
}
