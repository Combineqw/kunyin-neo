import { IpcChannels, type PlayEventPayload, type RecommendationSong } from '@common'
import { handle } from '../helpers'
import { clearPlayHistory, queryRecentPlayHistory, recordPlayEvent } from '../../store/playlog'
import { queryRecommendationSongs } from '../../store/recommendation'
import { getDailyRecommendations } from '../../store/daily-recommendation'
import { runLibraryWrite } from '../../store/library-write-queue'

export function registerRecommendationHandlers(): void {
  handle(IpcChannels.PLAYLOG_RECORD, (payload: PlayEventPayload) =>
    runLibraryWrite(() => recordPlayEvent(payload))
  )
  handle(IpcChannels.PLAYLOG_RECENT, (beforeId?: number, limit?: number) =>
    queryRecentPlayHistory(beforeId, limit)
  )
  handle(IpcChannels.PLAYLOG_CLEAR, () =>
    runLibraryWrite(() => clearPlayHistory())
  )
  handle(IpcChannels.RECOMMENDATION_SONGS, (limit?: number): RecommendationSong[] =>
    queryRecommendationSongs(limit)
  )
  handle(IpcChannels.RECOMMENDATION_DAILY, (force?: boolean) =>
    runLibraryWrite(() => getDailyRecommendations(!!force))
  )
}
