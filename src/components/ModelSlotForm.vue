<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { DesktopModelDiscovery, DesktopModelKind, DesktopModelSlot } from '../../shared/domain.js'
import { normalizeModelBaseUrl, normalizeModelKeyInput } from '../../shared/model-address.js'
import { ApiError, api, json } from '../api'
import { keepsSavedModelKey, modelEndpointOrigin } from './model-settings-draft'
import type { ModelSlotDraft } from './model-settings-draft'

const props = defineProps<{
  kind: DesktopModelKind
  title: string
  saved: DesktopModelSlot
  disabled: boolean
  restartRequired: boolean
}>()
const draft = defineModel<ModelSlotDraft>({ required: true })
const discovered = shallowRef<DesktopModelDiscovery>()
const lookupError = shallowRef('')
const identifying = shallowRef(false)
const manual = shallowRef(true)
let draftKeyOrigin: string | undefined
let request: AbortController | undefined
let discoveredAddress: string | undefined

const reusesKey = computed(() => keepsSavedModelKey(props.saved, draft.value))
const cleanKey = computed(() => normalizeModelKeyInput(draft.value.key))
const validAddress = computed(() => Boolean(normalizeModelBaseUrl(draft.value.baseUrl)))
const validNewKey = computed(() => /^[\x21-\x7e]{1,1024}$/u.test(cleanKey.value))
const canIdentify = computed(() => !props.disabled && !identifying.value && Boolean(
  validAddress.value && (draft.value.key.trim() ? validNewKey.value : reusesKey.value),
))
const keyPlaceholder = computed(() => reusesKey.value ? '已保存，留空保留' : '输入该服务的 API Key')
const status = computed(() => {
  if (props.saved.active) return '当前已启用'
  if (props.saved.keyConfigured && props.saved.model && props.restartRequired) return '配置已保存 · 待重启'
  if (props.saved.keyConfigured) return '密钥已保存 · 尚未启用'
  return '待配置'
})
const modelOptions = computed(() => {
  const models = discovered.value?.models ?? []
  const selected = draft.value.model
  return selected && !models.some(item => item.id === selected)
    ? [{ id: selected, label: selected }, ...models]
    : models
})

function updateBaseUrl(value: string) {
  if (value === draft.value.baseUrl) return
  const nextOrigin = modelEndpointOrigin(value)
  const key = nextOrigin && draftKeyOrigin && nextOrigin !== draftKeyOrigin ? '' : draft.value.key
  draftKeyOrigin = key ? draftKeyOrigin ?? nextOrigin : undefined
  const normalized = normalizeModelBaseUrl(value)
  const sameAddress = normalized !== undefined && normalized === normalizeModelBaseUrl(draft.value.baseUrl)
  draft.value = { ...draft.value, baseUrl: value, key, model: sameAddress ? draft.value.model : '' }
}

function updateKey(value: string) {
  draftKeyOrigin = value.trim() ? modelEndpointOrigin(draft.value.baseUrl) : undefined
  draft.value = { ...draft.value, key: value, removeKey: false }
}

function toggleKeyRemoval() {
  draftKeyOrigin = undefined
  draft.value = { ...draft.value, key: '', removeKey: !draft.value.removeKey }
}

function updateModel(value: string) {
  draft.value = { ...draft.value, model: value }
}

const chosenModel = computed({ get: () => draft.value.model, set: updateModel })

function cancelDiscovery() {
  request?.abort()
  request = undefined
  identifying.value = false
}

watch([() => draft.value.baseUrl.trim(), () => draft.value.key.trim(), () => draft.value.removeKey, () => props.saved],
  ([baseUrl, key, removeKey, saved], [, oldKey, oldRemoveKey, oldSaved]) => {
  const discoveryAddressChange = discoveredAddress === baseUrl && key === oldKey && removeKey === oldRemoveKey && saved === oldSaved
  discoveredAddress = undefined
  if (discoveryAddressChange) return
  cancelDiscovery()
  discovered.value = undefined
  lookupError.value = ''
  manual.value = true
  if (!draft.value.key.trim()) draftKeyOrigin = undefined
}, { flush: 'sync' })

async function identifyModels() {
  if (!canIdentify.value) return
  const controller = new AbortController()
  const { baseUrl } = draft.value
  const key = cleanKey.value
  request = controller
  identifying.value = true
  lookupError.value = ''
  discovered.value = undefined
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
    const result = await api<DesktopModelDiscovery>('/desktop-settings/models/discover', {
      ...json('POST', { kind: props.kind, baseUrl: baseUrl.trim(), ...(key ? { key } : {}) }), signal,
    })
    if (signal.aborted || request !== controller) return
    const current = draft.value
    const onlyModel = result.models.length === 1 ? result.models[0].id : ''
    if (current.baseUrl.trim() !== result.baseUrl) discoveredAddress = result.baseUrl
    draft.value = { ...current, baseUrl: result.baseUrl, model: current.model || onlyModel }
    discovered.value = result
    manual.value = !result.models.length
  } catch (cause) {
    if (controller.signal.aborted || request !== controller) return
    lookupError.value = cause instanceof ApiError ? cause.message : '暂时无法读取模型列表，请检查连接后重试。'
    manual.value = true
  } finally {
    if (request === controller) {
      request = undefined
      identifying.value = false
    }
  }
}

onBeforeUnmount(cancelDiscovery)
</script>

<template>
  <section class="slot-card" :aria-labelledby="`desktop-${kind}-title`" :aria-busy="identifying">
    <div class="slot-heading">
      <h2 :id="`desktop-${kind}-title`">{{ title }}</h2>
      <span class="muted">{{ status }}</span>
    </div>
    <div class="slot-fields">
      <label>
        URL 地址
        <input :value="draft.baseUrl" type="url" inputmode="url" maxlength="500" autocomplete="off"
          autocapitalize="off" :spellcheck="false" :disabled="disabled" placeholder="https://api.example.com/v1"
          @input="updateBaseUrl(($event.target as HTMLInputElement).value)">
      </label>
      <label>
        API Key
        <input :value="draft.key" type="password" maxlength="1032" autocomplete="new-password" autocapitalize="off"
          :spellcheck="false" :disabled="disabled || draft.removeKey" :placeholder="keyPlaceholder"
          @input="updateKey(($event.target as HTMLInputElement).value)">
      </label>
    </div>
    <p v-if="draft.baseUrl.trim() && !validAddress" class="muted">请填写有效的 HTTPS API 地址。本机模型也可用 localhost 的 HTTP 地址。</p>
    <p v-if="draft.key.trim() && !validNewKey" class="muted">请粘贴 API Key 本身，或粘贴完整的 Bearer 值。</p>
    <p v-if="draft.removeKey" class="muted">保存后将移除此项已保存的密钥。</p>
    <div class="slot-controls">
      <button type="button" class="button secondary" :disabled="!canIdentify" @click="identifyModels">
        {{ identifying ? '正在识别…' : '识别模型' }}
      </button>
      <button v-if="saved.keyConfigured" class="slot-link" type="button" :disabled="disabled" @click="toggleKeyRemoval">
        {{ draft.removeKey ? '撤销移除' : '移除已保存的密钥' }}
      </button>
    </div>
    <p v-if="lookupError" class="feedback error" role="alert">{{ lookupError }}</p>
    <p v-else-if="discovered" class="muted" role="status">
      <template v-if="!discovered.models.length">服务已响应，列表里没有此类可选模型。若供应商给出了模型 ID，可手动填写。</template>
      <template v-else-if="discovered.source === 'built-in'">服务未提供模型列表，已显示片场支持的 Agnes 模型。API Key 是否可生成，仍需在提交任务时验证。</template>
      <template v-else>模型列表已返回，共 {{ discovered.models.length }} 个可选模型。生成能力可在实际任务中验证。</template>
    </p>
    <div class="slot-model">
      <label v-if="manual">
        模型名
        <input v-model="chosenModel" type="text" maxlength="128" autocomplete="off" autocapitalize="off" :spellcheck="false"
          :disabled="disabled" placeholder="填写服务商提供的模型 ID">
      </label>
      <label v-else>
        模型名
        <select v-model="chosenModel" :disabled="disabled">
          <option value="">{{ modelOptions.length ? '请选择一个模型' : '识别后选择模型' }}</option>
          <option v-for="option in modelOptions" :key="option.id" :value="option.id">
            {{ option.label === option.id ? option.id : `${option.label} · ${option.id}` }}
          </option>
        </select>
      </label>
      <button class="slot-link" type="button" :disabled="disabled" @click="manual = !manual">
        {{ manual ? '从列表选择' : '手动填写模型名' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.slot-card { display: grid; gap: 12px; min-width: 0; padding: 16px 18px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
.slot-heading, .slot-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.slot-heading { justify-content: space-between; }
.slot-heading h2 { margin: 0; font-size: 17px; }
.slot-card p { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
.slot-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.slot-model { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 14px; align-items: end; }
.slot-link { min-height: 34px; padding: 4px 0; color: var(--accent); border: 0; background: transparent; cursor: pointer; text-align: left; }
.slot-link:hover:not(:disabled) { text-decoration: underline; }
@media (max-width: 680px) { .slot-fields, .slot-model { grid-template-columns: minmax(0, 1fr); } .slot-link { justify-self: start; } }
</style>
