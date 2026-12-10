import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Shot } from '../shared/domain.ts'
import { maxGeneratedVideoBytes } from './generated-video.ts'
import { isLocalVideoAvailable } from './local-video-provider.ts'

export const maxFinalVideoBytes = 96 * 1024 * 1024
export const maxFinalVideoClips = 20
export const maxFinalVideoSeconds = 180

const ffmpeg = process.env.MANJU_FFMPEG_PATH?.trim() || 'ffmpeg'
const framesPerSecond = 24
const maxClipSeconds = 120
const clipTimeoutMs = 45_000
const exportTimeoutMs = 180_000
const dimensions = { '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [720, 720] } as const
const messages = {
  invalid_clip: '有镜头视频无法读取，请重新生成并批准该镜头的视频。',
  duration_limit: '镜头视频时长超过导出范围，请缩短镜头后重试。',
  size_limit: '合成文件超过大小上限，请减少镜头后重试。',
  timeout: '合成视频用时过长，请减少镜头后重试。',
  unavailable: '本机视频编码工具暂不可用。',
  encoding_failed: '未能合成视频，请核对各镜头后重试。',
} as const

export class FinalVideoEncodingError extends Error {
  readonly code: keyof typeof messages

  constructor(code: keyof typeof messages) {
    super(messages[code])
    this.code = code
  }
}

export function isFinalVideoEncoderAvailable(): boolean {
  return isLocalVideoAvailable()
}

// The database callback may already be running when the download is canceled.
function loadClip(source: () => Promise<Buffer>, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(source).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function runFfmpeg(args: string[], cwd: string, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(clipTimeoutMs)
  const combined = AbortSignal.any([signal, deadline])
  combined.throwIfAborted()
  return new Promise<{ code: number | null; frames: number; missingAudio: boolean }>((resolve, reject) => {
    const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', ...args], {
      cwd, shell: false, windowsHide: true, signal: combined, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
    })
    let progress = ''
    let errors = ''
    let spawnFailed = false

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { progress = (progress + chunk).slice(-8192) })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(0, 8192) })
    child.once('error', () => { spawnFailed = true })
    child.once('close', (code) => {
      if (signal.aborted) return reject(signal.reason)
      if (deadline.aborted) return reject(new FinalVideoEncodingError('timeout'))
      if (spawnFailed) return reject(new FinalVideoEncodingError('unavailable'))
      const lastFrame = Array.from(progress.matchAll(/^frame=\s*(\d+)\s*$/gmu)).at(-1)
      resolve({
        code,
        frames: Number(lastFrame?.[1] ?? 0),
        missingAudio: /Stream map '0:a:0' matches no streams/u.test(errors)
          || (/Stream map '' matches no streams/u.test(errors) && /Failed to set value '0:a:0' for option 'map'/u.test(errors)),
      })
    })
  })
}

function clipArguments(source: string, output: string, [width, height]: readonly [number, number], useSilence = false): string[] {
  const fitWidth = `max(2,trunc(min(${width},${height}*dar)/2)*2)`
  const fitHeight = `max(2,trunc(min(${height},${width}/dar)/2)*2)`
  const filters = [
    `scale=w='${fitWidth}':h='${fitHeight}'`, 'setsar=1',
    `pad=w=${width}:h=${height}:x=(ow-iw)/2:y=(oh-ih)/2`, `fps=${framesPerSecond}`,
  ].join(',')
  return [
    '-xerror', '-f', 'mov', '-protocol_whitelist', 'file', '-enable_drefs', '0', '-use_absolute_path', '0',
    '-threads', '2', '-max_pixels', '16777216', '-i', source,
    ...(useSilence ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
    '-map', '0:V:0', '-map', useSilence ? '1:a:0' : '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
    '-filter_threads', '2', '-vf', filters, '-af', 'aresample=48000:async=1:first_pts=0,apad',
    '-shortest', '-t', String(maxClipSeconds + 0.25),
    '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-g', '48', '-bf', '0', '-maxrate', '4M', '-bufsize', '8M',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000',
    '-fs', String(maxFinalVideoBytes + 1024 * 1024), '-f', 'mp4', output,
  ]
}

function isBoundedMp4(bytes: Buffer) {
  return Buffer.isBuffer(bytes) && bytes.length >= 16 && bytes.length <= maxGeneratedVideoBytes
    && bytes.toString('ascii', 4, 8) === 'ftyp' && bytes.readUInt32BE(0) >= 16 && bytes.readUInt32BE(0) <= bytes.length
}

export async function encodeFinalVideo({ aspect, clips, signal }: {
  aspect: Shot['aspect']
  clips: readonly (() => Promise<Buffer>)[]
  signal: AbortSignal
}): Promise<{ path: string; dispose: () => Promise<void> }> {
  signal.throwIfAborted()
  const size = dimensions[aspect]
  if (!size || !clips.length || clips.length > maxFinalVideoClips) throw new FinalVideoEncodingError('invalid_clip')
  if (!isFinalVideoEncoderAvailable()) throw new FinalVideoEncodingError('unavailable')

  const deadline = AbortSignal.timeout(exportTimeoutMs)
  const combined = AbortSignal.any([signal, deadline])
  const directory = await mkdtemp(join(tmpdir(), 'manju-video-'))
  const dispose = () => rm(directory, { force: true, recursive: true, maxRetries: 3, retryDelay: 70 })
  try {
    let totalFrames = 0
    let totalBytes = 0
    const timeline: string[] = []
    for (const [index, clip] of clips.entries()) {
      const source = 'source.mp4'
      const sourcePath = join(directory, source)
      const output = `clip-${index}.mp4`
      const bytes = await loadClip(clip, combined)
      combined.throwIfAborted()
      if (!isBoundedMp4(bytes)) throw new FinalVideoEncodingError('invalid_clip')
      await writeFile(sourcePath, bytes, { signal: combined, flag: 'wx', mode: 0o600 })
      let result = await runFfmpeg(clipArguments(source, output, size), directory, combined)
      if (result.code !== 0 && result.missingAudio) {
        result = await runFfmpeg(clipArguments(source, output, size, true), directory, combined)
      }
      await rm(sourcePath, { force: true })
      if (result.code !== 0 || !result.frames) throw new FinalVideoEncodingError('invalid_clip')
      totalFrames += result.frames
      if (result.frames > maxClipSeconds * framesPerSecond || totalFrames > maxFinalVideoSeconds * framesPerSecond) {
        throw new FinalVideoEncodingError('duration_limit')
      }
      totalBytes += (await stat(join(directory, output))).size
      if (totalBytes > maxFinalVideoBytes) throw new FinalVideoEncodingError('size_limit')
      // The concat demuxer uses duration to position the next clip but still reads
      // padded audio from this file unless we also specify its actual out point.
      const duration = (result.frames / framesPerSecond).toFixed(6)
      timeline.push(`file ${output}\noutpoint ${duration}\nduration ${duration}\n`)
    }

    await writeFile(join(directory, 'timeline.txt'), timeline.join(''),
      { signal: combined, flag: 'wx', mode: 0o600 })
    const output = 'episode.mp4'
    const result = await runFfmpeg([
      '-f', 'concat', '-safe', '1', '-protocol_whitelist', 'file', '-i', 'timeline.txt',
      '-map', '0:v:0', '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
      '-c', 'copy', '-t', (totalFrames / framesPerSecond).toFixed(6), '-movflags', '+faststart',
      '-fs', String(maxFinalVideoBytes + 1024 * 1024), '-f', 'mp4', output,
    ], directory, combined)
    if (result.code !== 0 || result.frames !== totalFrames) throw new FinalVideoEncodingError('encoding_failed')
    const path = join(directory, output)
    if ((await stat(path)).size > maxFinalVideoBytes) throw new FinalVideoEncodingError('size_limit')
    combined.throwIfAborted()
    return { path, dispose }
  } catch (error) {
    await dispose().catch(() => undefined)
    if (signal.aborted) throw signal.reason
    if (deadline.aborted) throw new FinalVideoEncodingError('timeout')
    throw error
  }
}
