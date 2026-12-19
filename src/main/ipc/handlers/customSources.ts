import { dialog } from 'electron'
import {
  IpcChannels,
  type CustomSourceSelection,
  type CustomSourceState,
  type MusicItem
} from '@common'
import { customSources } from '../../sources'
import { appEvent } from '../../core/events'
import { getMainWindow } from '../../windows/main'
import { handle, sendToAllRenderers } from '../helpers'

async function changed(result: Promise<CustomSourceState>): Promise<CustomSourceState> {
  const state = await result
  appEvent.emit('custom-sources-updated')
  sendToAllRenderers(IpcChannels.CUSTOM_SOURCES_CHANGED, state)
  return state
}

export function registerCustomSourceHandlers(): void {
  handle(IpcChannels.CUSTOM_SOURCES_LIST, () => customSources.list())
  handle(IpcChannels.CUSTOM_SOURCES_PICK_IMPORT, async () => {
    const result = await dialog.showOpenDialog(getMainWindow() ?? undefined!, {
      title: '导入音乐音源',
      properties: ['openFile'],
      filters: [{ name: 'LX 脚本 / HTTP 音源', extensions: ['js', 'json'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return changed(customSources.importFile(result.filePaths[0]))
  })
  handle(IpcChannels.CUSTOM_SOURCES_IMPORT_URL, (url: string) =>
    changed(customSources.importUrl(url))
  )
  handle(IpcChannels.CUSTOM_SOURCES_ADD_HTTP, (name: string, endpoint: string) =>
    changed(customSources.addHttp(name, endpoint))
  )
  handle(IpcChannels.CUSTOM_SOURCES_SET_ACTIVE, (id: string | null) =>
    changed(customSources.setActive(id))
  )
  handle(IpcChannels.CUSTOM_SOURCES_SET_ENABLED, (id: string, enabled: boolean) =>
    changed(customSources.setEnabled(id, enabled))
  )
  handle(IpcChannels.CUSTOM_SOURCES_REMOVE, (id: string) => changed(customSources.remove(id)))
  handle(
    IpcChannels.CUSTOM_SOURCES_VALIDATE,
    (item: MusicItem, quality: string, selection: CustomSourceSelection) =>
      customSources.validate(item, quality, selection)
  )
}
