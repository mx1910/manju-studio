const agnesOrigins = new Set([
  'https://apihub.agnes-ai.com',
  'https://apihub.agnes-ai.cn',
  'https://api.agnes-ai.cn',
])
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const endpointSuffix = /\/(?:models|chat\/completions|images\/(?:generations|edits)|videos|agnesapi)$/iu

export function isOfficialAgnesOrigin(origin: string): boolean {
  return agnesOrigins.has(origin)
}

export function normalizeModelBaseUrl(input: string): string | undefined {
  const value = input.trim()
  if (!value || value.length > 500 || /[\u0000-\u0020\u007f"'\\?#]/u.test(value)) return
  const url = URL.parse(value)
  if (!url || !url.hostname || url.username || url.password) return
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname))) return
  const path = url.pathname.replace(/\/+$/u, '').replace(endpointSuffix, '').replace(/\/+$/u, '')
  if (!path && isOfficialAgnesOrigin(url.origin)) return `${url.origin}/v1`
  return url.origin + path
}

export function modelEndpointOrigin(input: string): string | undefined {
  const baseUrl = normalizeModelBaseUrl(input)
  return baseUrl ? new URL(baseUrl).origin : undefined
}

export function normalizeModelKeyInput(input: string): string {
  return input.trim().replace(/^Bearer(?:[ \t]+|$)/iu, '')
}

export function isModelIdentifier(value: string): boolean {
  return /^[a-z0-9][a-z0-9_./:+@-]{0,127}$/iu.test(value)
}
