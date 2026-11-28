import { maxGenerationUnits } from '../shared/domain.ts'
import { publicOrigin } from './http.ts'
import { readServerSecret } from './secrets.ts'

export const agnesProviderId = 'agnes'
export const agnesVideoModelId = 'agnes-video-2.5'
export const agnesVideoFlashModelId = 'agnes-video-2.5-flash'
export const agnesVideoPollWindowMs = 30 * 60_000

const apiOrigin = 'https://apihub.agnes-ai.com'
const videoOutputOrigin = 'https://platform-outputs.agnes-ai.space'

function readUnits(name: string): number | undefined {
  const configured = process.env[name]?.trim()
  if (!configured) return undefined
  const value = Number(configured)
  if (!/^[1-9]\d*$/u.test(configured) || !Number.isSafeInteger(value) || value > maxGenerationUnits) {
    throw new Error(`${name} 必须是有效的正整数生成额度。`)
  }
  return value
}

function readConfig() {
  const apiKey = readServerSecret('MANJU_AGNES_API_KEY')
  if (!apiKey) return null
  if (/[^\x21-\x7e]/u.test(apiKey)) throw new Error('Agnes 服务端凭据格式无效。')
  const configuredMediaOrigin = process.env.MANJU_AGNES_MEDIA_ORIGIN?.trim()
  const mediaOrigin = configuredMediaOrigin && URL.parse(configuredMediaOrigin)
  if (configuredMediaOrigin && (!mediaOrigin || mediaOrigin.origin !== publicOrigin?.origin || mediaOrigin.href !== `${mediaOrigin.origin}/`)) {
    throw new Error('MANJU_AGNES_MEDIA_ORIGIN 必须与站点的公开 HTTPS 源地址一致。')
  }
  return {
    apiKey,
    imageUnits: readUnits('MANJU_AGNES_IMAGE_UNITS'),
    videoUnitsPerSecond: readUnits('MANJU_AGNES_VIDEO_UNITS_PER_SECOND'),
    videoFlashUnitsPerSecond: readUnits('MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND'),
    mediaOrigin: mediaOrigin ? mediaOrigin.origin : undefined,
  }
}

export const agnesConfig = readConfig()

export class AgnesHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Agnes HTTP ${status}`)
    this.status = status
  }
}

export class AgnesOutputError extends Error {}

const refusedSubmissionStatuses = new Set([400, 401, 402, 403, 413, 415, 422, 429])

export function isAgnesSubmissionRefused(error: unknown): boolean {
  return error instanceof AgnesHttpError && refusedSubmissionStatuses.has(error.status)
}

async function boundedResponse(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Agnes response body is missing.')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    const declaredBytes = Number(response.headers.get('Content-Length'))
    if (declaredBytes > maxBytes) throw new AgnesOutputError('Agnes response is too large.')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) throw new AgnesOutputError('Agnes response is too large.')
      chunks.push(value)
    }
    if (!length) throw new Error('Agnes response body is empty.')
    return Buffer.concat(chunks, length)
  } finally {
    // Cancel on oversized content, but also release the reader after a complete response.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function readResponse(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined)
    throw new AgnesHttpError(response.status)
  }
  return boundedResponse(response, maxBytes)
}

export async function agnesJson(path: string, init: RequestInit, maxResponseBytes: number): Promise<unknown> {
  if (!agnesConfig) throw new Error('Agnes credentials are not configured.')
  const url = new URL(path, apiOrigin)
  if (url.origin !== apiOrigin || url.username || url.password || url.hash
    || !['/v1/images/generations', '/v1/videos', '/agnesapi'].includes(url.pathname)) {
    throw new Error('Invalid Agnes API endpoint.')
  }
  const headers = new Headers({ Accept: 'application/json', Authorization: `Bearer ${agnesConfig.apiKey}` })
  if (init.body) headers.set('Content-Type', 'application/json')
  const response = await fetch(url, { ...init, headers, redirect: 'error' })
  const bytes = await readResponse(response, maxResponseBytes)
  return JSON.parse(bytes.toString('utf8'))
}

export async function downloadAgnesOutput(value: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const url = URL.parse(value)
  if (!url || ![apiOrigin, videoOutputOrigin].includes(url.origin) || url.username || url.password || url.hash) {
    throw new AgnesOutputError('Unrecognized Agnes output address.')
  }
  const response = await fetch(url, { signal, redirect: 'error', headers: { Accept: 'video/mp4' } })
  return readResponse(response, maxBytes)
}
