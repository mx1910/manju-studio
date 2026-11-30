import type { DesktopModelSlot } from '../../shared/domain.js'
import { modelEndpointOrigin } from '../../shared/model-address.js'

export { modelEndpointOrigin }

export interface ModelSlotDraft {
  baseUrl: string
  model: string
  key: string
  removeKey: boolean
}

export function keepsSavedModelKey(saved: DesktopModelSlot, draft: ModelSlotDraft): boolean {
  const origin = modelEndpointOrigin(draft.baseUrl)
  return !draft.removeKey && saved.keyConfigured && origin !== undefined && origin === modelEndpointOrigin(saved.baseUrl)
}
