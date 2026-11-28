import type { DesktopModelSlot } from '../../shared/domain.js'

export interface ModelSlotDraft {
  baseUrl: string
  model: string
  key: string
  removeKey: boolean
}

export function modelEndpointOrigin(raw: string): string | undefined {
  const value = raw.trim()
  if (!value || value.length > 500 || /[\u0000-\u0020\u007f"'\\?#]/u.test(value)) return
  const url = URL.parse(value)
  if (!url || !url.hostname || url.username || url.password) return
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback)) return url.origin
}

export function keepsSavedModelKey(saved: DesktopModelSlot, draft: ModelSlotDraft): boolean {
  const origin = modelEndpointOrigin(draft.baseUrl)
  return !draft.removeKey && saved.keyConfigured && origin !== undefined && origin === modelEndpointOrigin(saved.baseUrl)
}
