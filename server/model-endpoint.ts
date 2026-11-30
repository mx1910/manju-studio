import { isAbsolute, parse } from 'node:path'
import { isModelIdentifier, isOfficialAgnesOrigin, normalizeModelBaseUrl } from '../shared/model-address.ts'
import { HttpError } from './http.ts'

export { isModelIdentifier, normalizeModelBaseUrl }

const settingsDirectory = process.env.MANJU_DESKTOP_SETTINGS_DIR?.trim()
export const desktopModelEnvironmentEnabled = Boolean(
  process.env.MANJU_DESKTOP_CONTROL === '1' && process.env.MANJU_HOST === '127.0.0.1'
  && settingsDirectory && isAbsolute(settingsDirectory)
  && (process.platform !== 'win32' || /^[a-z]:[\\/]$/iu.test(parse(settingsDirectory).root)),
)

export function modelApiEndpoint(baseUrl: string, suffix: string): URL {
  const normalized = normalizeModelBaseUrl(baseUrl)
  if (!normalized || !/^[a-zA-Z0-9_.%~-]+(?:\/[a-zA-Z0-9_.%~-]+)*$/u.test(suffix)
    || suffix.split('/').some(part => part === '.' || part === '..' || /%2e|%2f|%5c/iu.test(part))) {
    throw new Error('Invalid model API endpoint.')
  }
  return new URL(`${normalized}/${suffix}`)
}

export function isOfficialAgnesBaseUrl(baseUrl: string): boolean {
  const normalized = normalizeModelBaseUrl(baseUrl)
  if (!normalized) return false
  const url = new URL(normalized)
  return isOfficialAgnesOrigin(url.origin) && url.pathname === '/v1'
}

type ModelKind = 'text' | 'image' | 'video'
type ModelEntry = { id: string; label: string }
type ModelCatalog = { baseUrl: string; models: ModelEntry[] }
const maxCatalogBytes = 1_048_576

export class ModelCatalogUnavailable extends HttpError {}

function attributes(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function modelKinds(model: Record<string, unknown>, id: string) {
  const architecture = attributes(model.architecture)
  const outputs = model.output_modalities ?? architecture?.output_modalities
  const values = Array.isArray(outputs) ? outputs
    : typeof outputs === 'string' ? [outputs]
      : typeof model.type === 'string' ? [model.type]
        : []
  const types = values.filter((value): value is string => typeof value === 'string').map(value => value.toLowerCase())
  const declared = new Set<ModelKind>()
  for (const type of types) {
    const output = type.split(/-to-|_to_/u).at(-1) ?? type
    if (/\b(?:text|chat|language)\b/u.test(output)) declared.add('text')
    if (/\b(?:image|image-generation)\b/u.test(output)) declared.add('image')
    if (/\b(?:video|video-generation)\b/u.test(output)) declared.add('video')
  }
  if (declared.size || types.some(type => /(?:audio|embedding|moderation|rerank)/u.test(type))) return declared
  if (/(?:embed|moderation|whisper|transcrib|rerank|(?:^|[-_/])tts(?:$|[-_/]))/iu.test(id)) return declared
  if (/(?:^|[-_./])(?:video|sora|veo|kling|seedance|wan\d*)(?:$|[-_./\d])/iu.test(id)) declared.add('video')
  else if (/(?:^|[-_./])(?:image|flux|dall-e|imagen|seedream|stable-diffusion)(?:$|[-_./\d])/iu.test(id)) declared.add('image')
  else if (/(?:^|[-_./])(?:text|chat|deepseek|gpt|llama|qwen|claude)(?:$|[-_./\d])|^agnes-\d/iu.test(id)) declared.add('text')
  return declared.size ? declared : undefined
}

export function parseModelCatalog(payload: unknown, kind: ModelKind): ModelEntry[] {
  const record = attributes(payload)
  const nested = attributes(record?.data) ?? attributes(record?.result)
  const entries = [payload, record?.data, record?.models, nested?.models, nested?.list].find(Array.isArray)
  if (!entries) throw new ModelCatalogUnavailable(422, '服务未返回可识别的模型列表。可以手动填写模型 ID。')
  const models = new Map<string, ModelEntry>()
  for (const item of entries) {
    const model = typeof item === 'string' ? { id: item } : attributes(item)
    const id = model?.id ?? model?.model ?? model?.model_id ?? model?.name
    if (!model || typeof id !== 'string' || !isModelIdentifier(id) || models.has(id)) continue
    const kinds = modelKinds(model, id)
    if (kinds && !kinds.has(kind)) continue
    const displayName = model.display_name ?? model.name
    const label = typeof displayName === 'string'
      ? displayName.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 200) || id
      : id
    models.set(id, { id, label })
    if (models.size === 1000) break
  }
  return [...models.values()]
}

async function catalogJson(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new ModelCatalogUnavailable(422, '服务没有返回模型列表。可以手动填写模型 ID。')
  const buffers: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('Content-Length')) > maxCatalogBytes) {
      throw new HttpError(422, '服务返回的模型列表过大。')
    }
    for (;;) {
      const item = await reader.read()
      if (item.done) break
      size += item.value.byteLength
      if (size > maxCatalogBytes) throw new HttpError(422, '服务返回的模型列表过大。')
      buffers.push(item.value)
    }
    try { return JSON.parse(Buffer.concat(buffers, size).toString('utf8')) as unknown }
    catch { throw new ModelCatalogUnavailable(422, '服务未返回可识别的模型列表。可以手动填写模型 ID。') }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function readCatalog(baseUrl: string, key: string, kind: ModelKind, signal: AbortSignal): Promise<ModelCatalog> {
  const endpoint = modelApiEndpoint(baseUrl, 'models')
  try {
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      signal, redirect: 'manual',
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      if (response.status === 401 || response.status === 403) throw new HttpError(422, '模型服务拒绝了 API Key，请核对密钥、服务地址和权限。')
      if ([404, 405, 501].includes(response.status)) throw new ModelCatalogUnavailable(404, '该地址未开放模型列表。请核对 API 基础 URL，或手动填写模型 ID。')
      if (response.status >= 300 && response.status < 400) throw new HttpError(422, '模型地址要求跳转，请填写最终服务地址。')
      if (response.status === 429) throw new HttpError(429, '模型服务请求过多，请稍后再识别。')
      if (response.status === 402) throw new HttpError(422, '模型服务提示额度不足，请在供应商后台核对额度。')
      throw new HttpError(502, `模型服务暂时无法返回模型列表（HTTP ${response.status}）。`)
    }
    return { baseUrl, models: parseModelCatalog(await catalogJson(response), kind) }
  } catch (cause) {
    if (cause instanceof HttpError) throw cause
    throw new HttpError(502, signal.aborted ? '识别模型超时，请检查服务地址。' : '无法连接模型服务，请检查 URL 和网络。')
  }
}

export async function fetchModelCatalog(baseUrl: string, key: string, kind: ModelKind): Promise<ModelCatalog> {
  const normalized = normalizeModelBaseUrl(baseUrl)
  if (!normalized) throw new HttpError(422, '请输入有效的 HTTPS 模型服务地址，或本机 HTTP 地址。')
  const signal = AbortSignal.timeout(10_000)
  try {
    return await readCatalog(normalized, key, kind, signal)
  } catch (error) {
    const path = new URL(normalized).pathname
    if (!(error instanceof ModelCatalogUnavailable) || (path !== '/' && path !== '/api')) throw error
    // Treat a missing catalog on a bare gateway as a possible omitted API version.
    // The second request stays on the configured origin and never follows redirects.
    return readCatalog(`${normalized}/v1`, key, kind, signal)
  }
}
