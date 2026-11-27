import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { ProjectMedia, ShotManifest } from '../shared/domain.ts'
import { maxGeneratedVideoBytes } from './generated-video.ts'

export const localVideoProviderId = 'local'
export const localVideoModelId = 'video-placeholder'
export const maxLocalVideoSeconds = 120

const ffmpeg = process.env.MANJU_FFMPEG_PATH?.trim() || 'ffmpeg'
const maxKeyframeBytes = 5 * 1024 * 1024
const maxKeyframePixels = 16 * 1024 * 1024
const keyframeDecoders = { 'image/png': 'png', 'image/jpeg': 'mjpeg', 'image/webp': 'webp' } as const
const dimensions = { '9:16': [360, 640], '16:9': [640, 360], '1:1': [448, 448] } as const
const palettes = [
  { background: '18253A', panel: '2D4260', accent: '83C2F6' },
  { background: '392632', panel: '5A3B52', accent: 'F8A7CB' },
  { background: '1D3939', panel: '2A5B57', accent: '90D8BE' },
]
let encoderAvailable: boolean | undefined

export function isLocalVideoAvailable(): boolean {
  if (encoderAvailable === undefined) {
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], {
      encoding: 'utf8', timeout: 3000, maxBuffer: 512 * 1024, windowsHide: true, shell: false,
    })
    encoderAvailable = probe.status === 0 && /^\s*V[.A-Z]{5}\s+libx264\s/mu.test(probe.stdout ?? '')
  }
  return encoderAvailable
}

function encodeVideo(args: string[], signal: AbortSignal, input?: Buffer): Promise<Buffer> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false, signal })
    const chunks: Buffer[] = []
    let size = 0
    let limitReached = false

    process.stdout.on('data', (chunk: Buffer) => {
      if (limitReached) return
      size += chunk.length
      if (size > maxGeneratedVideoBytes) {
        limitReached = true
        process.kill()
        return
      }
      chunks.push(chunk)
    })
    process.once('error', () => reject(new Error('Local video encoder could not finish.')))
    process.once('close', (code) => {
      if (code !== 0 || limitReached || !size || signal.aborted) {
        reject(new Error('Local video encoder did not return an MP4.'))
        return
      }
      resolve(Buffer.concat(chunks, size))
    })
    process.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return
      process.kill()
      reject(new Error('Local video encoder could not read its image input.'))
    })
    process.stdin.end(input)
  })
}

export async function renderLocalVideo(
  manifest: ShotManifest, requestId: string, signal: AbortSignal,
  source?: { bytes: Buffer; mime: ProjectMedia['mime'] },
): Promise<{ bytes: Buffer; taskId: string }> {
  signal.throwIfAborted()
  if (!isLocalVideoAvailable() || manifest.generation?.kind !== 'video'
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(requestId)) {
    throw new Error('Local video preparation is unavailable.')
  }
  const { aspect, durationSeconds, seed } = manifest.generation.parameters
  const size = dimensions[aspect]
  if (!size || !Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > maxLocalVideoSeconds
    || (seed !== undefined && (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff))) {
    throw new Error('Invalid locked local video parameters.')
  }

  const [width, height] = size
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin']
  if (source) {
    const decoder = keyframeDecoders[source.mime]
    if (!decoder || !Buffer.isBuffer(source.bytes) || !source.bytes.length || source.bytes.length > maxKeyframeBytes) {
      throw new Error('Invalid local video image input.')
    }
    const filters = [
      `scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      `pad=w=${width}:h=${height}:x=(ow-iw)/2:y=(oh-ih)/2`,
      'setsar=1',
      `tpad=stop_mode=clone:stop_duration=${durationSeconds}`,
    ]
    args.push(
      '-f', 'image2pipe', '-framerate', '12', '-c:v', decoder, '-max_pixels', String(maxKeyframePixels), '-i', 'pipe:0',
      '-vf', filters.join(','),
    )
  } else {
    const variation = createHash('sha256').update(seed === undefined ? requestId : String(seed)).digest()
    const { background, panel, accent } = palettes[variation[0] % palettes.length]
    const inset = Math.floor(Math.min(width, height) / 10)
    const center = Math.floor(height / 2)
    const bar = Math.floor(width * (34 + variation[1] % 20) / 100)
    const filters = [
      `drawbox=x=${inset}:y=${inset}:w=${width - inset * 2}:h=${height - inset * 2}:color=0x${panel}:t=fill`,
      `drawbox=x=${inset}:y=${inset}:w=${width - inset * 2}:h=${height - inset * 2}:color=0x${accent}:t=2`,
      `drawbox=x=${Math.floor((width - bar) / 2)}:y=${center - 2}:w=${bar}:h=4:color=0x${accent}:t=fill`,
    ]
    args.push('-f', 'lavfi', '-i', `color=c=0x${background}:s=${width}x${height}:r=12`, '-vf', filters.join(','))
  }
  args.push(
    '-t', String(durationSeconds), '-an',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-g', '24',
    '-metadata', 'comment=Manju Studio demo preview',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  )
  const bytes = await encodeVideo(args, signal, source?.bytes)
  const taskId = `local-video-v1.${requestId}.${aspect}.${durationSeconds}.${seed ?? 'none'}${source ? '.keyframe' : ''}`
  return { bytes, taskId }
}
