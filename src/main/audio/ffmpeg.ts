import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { app } from 'electron'
import ffmpegStatic from 'ffmpeg-static'
import { parseFile } from 'music-metadata'

export function ffmpegExecutable(): string {
  if (!ffmpegStatic) throw new Error('当前平台没有内置 FFmpeg')
  const path = app.isPackaged
    ? ffmpegStatic.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    : ffmpegStatic
  if (!existsSync(path)) throw new Error('内置 FFmpeg 文件缺失，请重新安装应用')
  return path
}

export interface AppleRemuxOptions {
  format?: 'm4a' | 'flac'
}

/** FFmpeg always writes a caller-owned staging file; callers publish it after validation. */
export async function remuxAppleMp4(
  input: string,
  output: string,
  signal?: AbortSignal,
  options: AppleRemuxOptions = {}
): Promise<void> {
  signal?.throwIfAborted()
  const format = options.format ?? 'm4a'
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-i',
    input,
    '-map',
    '0:a:0'
  ]
  if (format === 'flac') {
    const { trackInfo } = (await parseFile(input, { skipCovers: true })).format
    signal?.throwIfAborted()
    if (!trackInfo?.some((track) => track.codecName === 'ALAC')) {
      throw new Error('只有 Apple Music ALAC 音频可转为 FLAC')
    }
    args.push('-c:a', 'flac', '-compression_level', '5', '-f', 'flac')
  } else {
    args.push('-c:a', 'copy', '-movflags', '+faststart', '-f', 'mp4')
  }
  args.push(output)

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegExecutable(), args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      signal
    })
    let error: Error | undefined
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16_384)
    })
    child.once('error', (cause: Error) => {
      error = cause
    })
    // Waiting for close also waits for the process to release its output file on Windows.
    child.once('close', (code) => {
      if (signal?.aborted) reject(signal.reason ?? error ?? new Error('音频转换已取消'))
      else if (error) reject(error)
      else if (code !== 0) reject(new Error(`音频转换失败 (${code}): ${stderr.trim()}`))
      else resolve()
    })
  })
}
