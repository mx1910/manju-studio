import { createHash } from 'node:crypto'
import { maxGenerationUnits } from '../shared/domain.ts'
import { isOfficialAgnesOrigin } from '../shared/model-address.ts'
import { publicOrigin } from './http.ts'
import { desktopModelEnvironmentEnabled, isOfficialAgnesBaseUrl, modelApiEndpoint } from './model-endpoint.ts'
import { readRuntimeModelSlot } from './runtime-model-slots.ts'
import { readServerSecret } from './secrets.ts'

export const agnesProviderId = 'agnes'
export const agnesImageCatalog = [
  { id: 'agnes-image-2.5-flash', label: 'Agnes Image 2.5 Flash' },
  { id: 'agnes-image-2.1-flash', label: 'Agnes Image 2.1 Flash' },
] as const
export const agnesVideoModelId = 'agnes-video-2.5'
export const agnesVideoFlashModelId = 'agnes-video-2.5-flash'
export const agnesVideoPollWindowMs = 30 * 60_000

const apiOrigin = 'https://apihub.agnes-ai.com'
const videoOutputOrigins = new Set([
  'https://platform-outputs.agnes-ai.space',
  'https://cos-platform-outputs.agnes-ai.cn',
])
const agnesBaseUrl = `${apiOrigin}/v1`

export interface MediaModelConfig {
  providerId: string
  modelId: string
  apiKey: string
  baseUrl: string
  units: number
  protocol: 'agnes' | 'compatible'
}

function readUnits(name: string): number | undefined {
  const configured = process.env[name]?.trim()
  if (!configured) return undefined
  const value = Number(configured)
  if (!/^[1-9]\d*$/u.test(configured) || !Number.isSafeInteger(value) || value > maxGenerationUnits) {
    throw new Error(`${name} 必须是有效的正整数生成额度。`)
  }
  return value
}

function configuredAgnesMediaOrigin() {
  const configuredMediaOrigin = process.env.MANJU_AGNES_MEDIA_ORIGIN?.trim()
  const mediaOrigin = configuredMediaOrigin && URL.parse(configuredMediaOrigin)
  if (configuredMediaOrigin && (!mediaOrigin || mediaOrigin.origin !== publicOrigin?.origin || mediaOrigin.href !== `${mediaOrigin.origin}/`)) {
    throw new Error('MANJU_AGNES_MEDIA_ORIGIN 必须与站点的公开 HTTPS 源地址一致。')
  }
  return mediaOrigin ? mediaOrigin.origin : undefined
}

function readConfig() {
  const apiKey = readServerSecret('MANJU_AGNES_API_KEY')
  if (!apiKey) return null
  if (/[^\x21-\x7e]/u.test(apiKey)) throw new Error('Agnes 服务端凭据格式无效。')
  return {
    apiKey,
    imageUnits: readUnits('MANJU_AGNES_IMAGE_UNITS'),
    videoUnitsPerSecond: readUnits('MANJU_AGNES_VIDEO_UNITS_PER_SECOND'),
    videoFlashUnitsPerSecond: readUnits('MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND'),
    mediaOrigin: configuredAgnesMediaOrigin(),
  }
}

export const agnesConfig = readConfig()

type NativeModelRate = readonly [modelId: string, units: number | undefined, setting: string]

function configuredMediaModel(kind: 'IMAGE' | 'VIDEO', nativeModels: readonly NativeModelRate[]): MediaModelConfig[] {
  const selected = readRuntimeModelSlot(kind)
  if (selected === null) return []
  if (!selected) {
    const key = agnesConfig?.apiKey
    return key ? nativeModels.flatMap(([modelId, units]) => units === undefined ? [] : [{
      providerId: agnesProviderId, modelId, apiKey: key, baseUrl: agnesBaseUrl, units, protocol: 'agnes',
    }]) : []
  }
  const official = isOfficialAgnesBaseUrl(selected.baseUrl)
  const supported = nativeModels.find(([modelId]) => modelId === selected.modelId)
  if (official && !supported) return []
  const protocol = official ? 'agnes' : 'compatible'
  const baseUrl = selected.baseUrl
  // Include the destination in the persistent approval identity so saved tasks
  // cannot be sent to a different gateway that happens to use the same model ID.
  const endpointHash = createHash('sha256').update(baseUrl).digest('hex').slice(0, 24)
  const providerId = baseUrl === agnesBaseUrl ? agnesProviderId : `desktop-${kind.toLowerCase()}-${endpointHash}`
  const nativeUnits = official && supported ? supported[1] ?? readUnits(supported[2]) : undefined
  return [{ ...selected, baseUrl, providerId, protocol, units: nativeUnits ?? 1 }]
}

export const [imageModelConfig] = configuredMediaModel('IMAGE', [
  [agnesImageCatalog[0].id, agnesConfig?.imageUnits, 'MANJU_AGNES_IMAGE_UNITS'],
  // Keep the legacy model for deployments that have no explicit image slot.
  [agnesImageCatalog[1].id, undefined, 'MANJU_AGNES_IMAGE_UNITS'],
])
export const videoModelConfigs = configuredMediaModel('VIDEO', [
  [agnesVideoFlashModelId, agnesConfig?.videoFlashUnitsPerSecond, 'MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND'],
  [agnesVideoModelId, agnesConfig?.videoUnitsPerSecond, 'MANJU_AGNES_VIDEO_UNITS_PER_SECOND'],
])
export const imageModelActive = Boolean(imageModelConfig)
export const videoModelActive = videoModelConfigs.length > 0
export const nativeVideoModelConfig = videoModelConfigs.find(config => config.protocol === 'agnes')
export const agnesMediaOrigin = agnesConfig?.mediaOrigin ?? (nativeVideoModelConfig ? configuredAgnesMediaOrigin() : undefined)
export const hostedKeyframeBaseUrl = desktopModelEnvironmentEnabled && !agnesMediaOrigin ? nativeVideoModelConfig?.baseUrl : undefined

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

export async function readMediaProvider(config: MediaModelConfig, url: URL, init: RequestInit, maxResponseBytes: number,
  accept = 'application/json'): Promise<Buffer> {
  const base = new URL(config.baseUrl)
  if (url.protocol !== base.protocol || url.origin !== base.origin || url.username || url.password || url.hash) {
    throw new Error('Invalid media model endpoint.')
  }
  const headers = new Headers({ Accept: accept, Authorization: `Bearer ${config.apiKey}` })
  if (typeof init.body === 'string') headers.set('Content-Type', 'application/json')
  const response = await fetch(url, { ...init, headers, redirect: 'error' })
  return readResponse(response, maxResponseBytes)
}

export async function mediaProviderJson(config: MediaModelConfig, target: string | URL, init: RequestInit,
  maxResponseBytes: number): Promise<unknown> {
  const url = typeof target === 'string' ? modelApiEndpoint(config.baseUrl, target) : target
  const bytes = await readMediaProvider(config, url, init, maxResponseBytes)
  return JSON.parse(bytes.toString('utf8'))
}

export async function downloadAgnesOutput(value: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || !(isOfficialAgnesOrigin(url.origin) || videoOutputOrigins.has(url.origin))
    || url.username || url.password || url.hash) {
    const origin = url && url.protocol === 'https:' ? url.origin : 'invalid URL'
    throw new AgnesOutputError(`Unrecognized Agnes output origin: ${origin}`)
  }
  const response = await fetch(url, { signal, redirect: 'error', headers: { Accept: 'video/mp4' } })
  return readResponse(response, maxBytes)
}

// Agnes documents this exact GCS bucket for image outputs. Other Google Storage buckets are unrelated.
export function agnesHostedImageUrl(value: string): URL | undefined {
  const url = value.length <= 8192 ? URL.parse(value) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) return
  if (isOfficialAgnesOrigin(url.origin) || videoOutputOrigins.has(url.origin)
    || (url.origin === 'https://storage.googleapis.com' && url.pathname.startsWith('/agnes-aigc/'))) return url
}

export async function downloadAgnesImage(value: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const url = agnesHostedImageUrl(value)
  if (!url) throw new AgnesOutputError(`Unrecognized Agnes image output origin: ${URL.parse(value)?.origin ?? 'invalid URL'}`)
  try {
    const response = await fetch(url, { signal, redirect: 'error', headers: { Accept: 'image/png, image/jpeg, image/webp' } })
    return await readResponse(response, maxBytes)
  } catch {
    throw new AgnesOutputError('无法读取 Agnes 返回的图片地址，链接可能已经过期。')
  }
}

export async function downloadCompatibleImage(baseUrl: string, value: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const base = new URL(baseUrl)
  const url = URL.parse(value, base)
  if (!url || url.protocol !== base.protocol || url.origin !== base.origin || url.username || url.password || url.hash) {
    throw new AgnesOutputError('图片输出地址与配置的模型服务不同源。')
  }
  try {
    const response = await fetch(url, { signal, redirect: 'error', headers: { Accept: 'image/png, image/jpeg, image/webp' } })
    return await readResponse(response, maxBytes)
  } catch {
    // A generation may already be billable. An output download failure is
    // not a definitive rejection of the initial paid submission.
    throw new AgnesOutputError('无法读取模型返回的图片。')
  }
}
