import { isAbsolute, parse } from 'node:path'
import { HttpError } from './http.ts'

const settingsDirectory = process.env.MANJU_DESKTOP_SETTINGS_DIR?.trim()
export const desktopModelEnvironmentEnabled = Boolean(
  process.env.MANJU_DESKTOP_CONTROL === '1' && process.env.MANJU_HOST === '127.0.0.1'
  && settingsDirectory && isAbsolute(settingsDirectory)
  && (process.platform !== 'win32' || /^[a-z]:[\\/]$/iu.test(parse(settingsDirectory).root)),
)

const agnesOrigin = 'https://apihub.agnes-ai.com'
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const endpointSuffix = /\/(?:models|chat\/completions|images\/(?:generations|edits)|videos|agnesapi)$/u

export function normalizeModelBaseUrl(value: string): string | undefined {
  const raw = value.trim()
  if (!raw || raw.length > 500 || /[\u0000-\u0020\u007f"'\\?#]/u.test(raw)) return
  const url = URL.parse(raw)
  if (!url || url.username || url.password || !url.hostname) return
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname))) return
  return url.origin + url.pathname.replace(/\/+$/u, '').replace(endpointSuffix, '').replace(/\/+$/u, '')
}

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
  return normalized === agnesOrigin || normalized === `${agnesOrigin}/v1`
}

export function isModelIdentifier(value: string): boolean {
  return /^[a-z0-9][a-z0-9_./:+@-]{0,127}$/iu.test(value)
}

type ModelKind = 'text' | 'image' | 'video'
type ModelEntry = { id: string; label: string }
const maxCatalogBytes = 1_048_576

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
    if (/\b(?:text|chat|language)\b/u.test(type)) declared.add('text')
    if (/\b(?:image|image-generation)\b/u.test(type)) declared.add('image')
    if (/\b(?:video|video-generation)\b/u.test(type)) declared.add('video')
  }
  if (declared.size || types.some(type => /(?:audio|embedding|moderation|rerank)/u.test(type))) return declared
  if (/(?:embed|moderation|whisper|transcrib|rerank|(?:^|[-_/])tts(?:$|[-_/]))/iu.test(id)) return declared
  if (/(?:^|[-_./])(?:video|sora|veo|kling|seedance|wan\d*)(?:$|[-_./\d])/iu.test(id)) declared.add('video')
  else if (/(?:^|[-_./])(?:image|flux|dall-e|imagen|seedream|stable-diffusion)(?:$|[-_./\d])/iu.test(id)) declared.add('image')
  else if (/(?:^|[-_./])(?:text|chat|deepseek|gpt|llama|qwen|claude)(?:$|[-_./\d])/iu.test(id)) declared.add('text')
  return declared.size ? declared : undefined
}

export function parseModelCatalog(payload: unknown, kind: ModelKind): ModelEntry[] {
  const record = attributes(payload)
  const entries = Array.isArray(payload) ? payload : record?.data ?? record?.models
  if (!Array.isArray(entries)) throw new HttpError(422, '服务返回的模型列表格式无法识别。')
  const models = new Map<string, ModelEntry>()
  for (const item of entries) {
    const model = typeof item === 'string' ? { id: item } : attributes(item)
    const id = model?.id ?? model?.model ?? model?.name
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
  if (!reader) throw new HttpError(422, '服务没有返回模型列表。')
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
    catch { throw new HttpError(422, '服务返回的模型列表格式无法识别。') }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function fetchModelCatalog(baseUrl: string, key: string, kind: ModelKind): Promise<ModelEntry[]> {
  const normalized = normalizeModelBaseUrl(baseUrl)
  if (!normalized) throw new HttpError(422, '请输入有效的 HTTPS 模型服务地址，或本机 HTTP 地址。')
  const endpoint = modelApiEndpoint(normalized === agnesOrigin ? `${normalized}/v1` : normalized, 'models')
  const signal = AbortSignal.timeout(10_000)
  try {
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      signal, redirect: 'manual',
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      if (response.status === 401 || response.status === 403) throw new HttpError(422, '模型服务拒绝了 API Key，请核对密钥和权限。')
      if ([404, 405, 501].includes(response.status)) throw new HttpError(404, '该服务没有开放模型列表，可以手动填写模型名。')
      if (response.status >= 300 && response.status < 400) throw new HttpError(422, '模型地址要求跳转，请填写最终服务地址。')
      if (response.status === 429) throw new HttpError(429, '模型服务请求过多，请稍后再识别。')
      throw new HttpError(502, `模型服务暂时无法返回模型列表（HTTP ${response.status}）。`)
    }
    return parseModelCatalog(await catalogJson(response), kind)
  } catch (cause) {
    if (cause instanceof HttpError) throw cause
    throw new HttpError(502, signal.aborted ? '识别模型超时，请检查服务地址。' : '无法连接模型服务，请检查 URL 和网络。')
  }
}
