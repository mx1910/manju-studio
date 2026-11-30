import { desktopModelEnvironmentEnabled, isModelIdentifier, normalizeModelBaseUrl } from './model-endpoint.ts'
import { normalizeModelKeyInput } from '../shared/model-address.ts'

export type RuntimeModelSlot = { baseUrl: string; apiKey: string; modelId: string }

export function readRuntimeModelSlot(kind: 'TEXT' | 'IMAGE' | 'VIDEO'): RuntimeModelSlot | null | undefined {
  if (!desktopModelEnvironmentEnabled) return
  const baseValue = process.env[`MANJU_${kind}_BASE_URL`]
  const keyValue = process.env[`MANJU_${kind}_KEY`]
  const modelValue = process.env[`MANJU_${kind}_MODEL`]
  if (baseValue === undefined && keyValue === undefined && modelValue === undefined) return
  const baseUrl = baseValue && normalizeModelBaseUrl(baseValue)
  const apiKey = keyValue && normalizeModelKeyInput(keyValue)
  const modelId = modelValue?.trim()
  if (!baseUrl || !apiKey || apiKey.length > 1024 || !/^[\x21-\x7e]+$/u.test(apiKey)
    || !modelId || !isModelIdentifier(modelId)) return null
  return { baseUrl, apiKey, modelId }
}
