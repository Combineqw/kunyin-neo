/**
 * IRS 文件导入 IPC。
 * 仅负责选择、读取和校验 RIFF/WAVE 元数据，并返回可持久化的预设快照；AudioBuffer 解码始终在渲染层音频图完成。
 */
import { dialog } from 'electron'
import { basename, extname } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import {
  IpcChannels,
  IRS_PROFILE_FORMAT,
  IRS_PROFILE_VERSION,
  readIrsWaveInfo,
  type IrsProfileImportResult
} from '@common'
import { handle } from '../helpers'
import { getMainWindow } from '../../windows/main'

const importFilters = [
  { name: '脉冲响应文件', extensions: ['irs', 'wav'] },
  { name: '所有文件', extensions: ['*'] }
]

/**
 * 单个 IRS 文件的上限（20 MB）。
 * 依据：常见卷积混响脉冲响应是 1–6 秒的 48 kHz 立体声 float/16bit（约 0.2–2.3 MB），
 * 20 MB 已能覆盖 10 秒级的高采样率文件；而内容会 base64（约 1.33 倍）后整份存进
 * settings.json，体积再大就会让每次改设置都重写一个膨胀的配置文件。
 */
export const MAX_IRS_FILE_BYTES = 20 * 1024 * 1024

/** 校验脉冲响应文件体积；超限抛出可读错误（读取文件之前调用）。 */
export function assertIrsFileSize(size: number): void {
  if (size > MAX_IRS_FILE_BYTES) {
    const actual = (size / 1024 / 1024).toFixed(1)
    throw new Error(`脉冲响应文件过大（${actual} MB，上限 ${MAX_IRS_FILE_BYTES / 1024 / 1024} MB）`)
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/**
 * 注册 IRS 导入通道。
 *
 * @returns 无返回值；注册结果由 IPC handler 生命周期持有。
 */
export function registerIrsHandlers(): void {
  handle(IpcChannels.IRS_IMPORT_FILE, async (): Promise<IrsProfileImportResult | null> => {
    const win = getMainWindow()
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      title: '导入 IRS 脉冲响应',
      properties: ['openFile'],
      filters: importFilters
    })
    if (result.canceled || !result.filePaths[0]) return null

    const filePath = result.filePaths[0]
    const extension = extname(filePath).toLowerCase()
    if (extension !== '.irs' && extension !== '.wav') {
      throw new Error('请选择 .irs 或 .wav 脉冲响应文件')
    }
    // 先判大小再读文件：避免为了一次导入把超大文件整个读进主进程堆。
    assertIrsFileSize((await stat(filePath)).size)
    const bytes = new Uint8Array(await readFile(filePath))
    const info = readIrsWaveInfo(bytes)
    const fileName = basename(filePath)
    const profile = {
      format: IRS_PROFILE_FORMAT,
      version: IRS_PROFILE_VERSION,
      id: randomUUID(),
      name: fileName.replace(/\.(?:irs|wav)$/i, ''),
      fileName,
      dataBase64: bytesToBase64(bytes),
      durationMs: Math.round(info.durationMs),
      sampleRate: info.sampleRate,
      channels: info.channels,
      source: 'imported' as const
    }
    return { profile, filePath }
  })
}
