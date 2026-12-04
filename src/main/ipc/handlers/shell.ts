/**
 * 系统对话框 / Shell IPC（下载路径选择、打开目录等）。
 */
import { dialog, shell } from 'electron'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { IpcChannels } from '@common'
import { handle } from '../helpers'
import { getMainWindow } from '../../windows/main'

/**
 * 校验渲染层传来的「打开路径」请求。
 *
 * 这不是权限边界，也不可能成为权限边界：主窗口 webPreferences 是
 * contextIsolation:false + nodeIntegration:true，渲染层本来就拥有完整 Node 权限，
 * 想打开任何路径都不必经过这个 IPC。这里做校验只为了挡住两类误用：
 * 参数类型不对/空串/NUL 注入，以及把非法字符串直接塞进 shell 接口。
 *
 * @param input 渲染层原始参数。
 * @returns 校验通过返回绝对路径，否则返回错误码。
 */
function validateOpenPath(input: unknown): { target: string } | { error: string } {
  if (typeof input !== 'string') return { error: 'EINVALIDARG: path must be a string' }
  if (input.trim() === '') return { error: 'EINVALIDARG: path is empty' }
  if (input.includes('\0')) return { error: 'EINVALIDARG: path contains NUL byte' }
  let target: string
  try {
    target = resolve(input)
  } catch {
    return { error: 'EINVALIDARG: path cannot be resolved' }
  }
  try {
    const stats = statSync(target)
    if (!stats.isDirectory() && !stats.isFile()) {
      return { error: 'ENOTREGULAR: path is neither a file nor a directory' }
    }
  } catch {
    return { error: 'ENOENT: path does not exist' }
  }
  return { target }
}

export function registerShellHandlers(): void {
  handle(IpcChannels.DIALOG_SELECT_DIRECTORY, async (defaultPath?: string) => {
    const win = getMainWindow()
    const r = await dialog.showOpenDialog(win ?? undefined!, {
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory']
    })
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0]
  })

  handle(
    IpcChannels.DIALOG_SELECT_OPEN_FILE,
    (filters: { name: string; extensions: string[] }[]) => {
      const win = getMainWindow()
      return dialog.showOpenDialog(win ?? undefined!, {
        properties: ['openFile'],
        filters
      }).then((r) => (r.canceled || !r.filePaths.length ? null : r.filePaths[0]))
    }
  )

  handle(
    IpcChannels.DIALOG_SELECT_SAVE_FILE,
    (defaultName: string, filters: { name: string; extensions: string[] }[]) => {
      const win = getMainWindow()
      return dialog.showSaveDialog(win ?? undefined!, {
        defaultPath: defaultName,
        filters
      }).then((r) => (r.canceled || !r.filePath ? null : r.filePath))
    }
  )

  // 返回 Electron 约定的 error string：空串表示成功，非空表示失败原因。
  handle(IpcChannels.SHELL_OPEN_PATH, async (path: string): Promise<string> => {
    const checked = validateOpenPath(path)
    if ('error' in checked) {
      console.error('[shell] openPath rejected', checked.error, path)
      return checked.error
    }
    try {
      return await shell.openPath(checked.target)
    } catch (error) {
      return `EOPENPATH: ${String(error)}`
    }
  })
}
