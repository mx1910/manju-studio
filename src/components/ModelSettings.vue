<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, shallowRef } from 'vue'
import type { DesktopModelKind, DesktopModelSettings, DesktopModelSettingsPatch } from '../../shared/domain.js'
import { ApiError, api, json } from '../api'
import ModelSlotForm from './ModelSlotForm.vue'
import { keepsSavedModelKey } from './model-settings-draft'
import type { ModelSlotDraft } from './model-settings-draft'
import { isModelIdentifier, normalizeModelBaseUrl, normalizeModelKeyInput } from '../../shared/model-address.js'

const slots = [
  { kind: 'text', title: '文本模型' },
  { kind: 'image', title: '图片模型' },
  { kind: 'video', title: '视频模型' },
] as const
const maxTopUp = 100_000
const path = '/desktop-settings/models'
const settings = shallowRef<DesktopModelSettings>()
const operation = shallowRef<'load' | 'save' | 'allowance'>()
const error = shallowRef('')
const notice = shallowRef('')
const topUp = shallowRef<number | ''>(100)
const newDraft = (): ModelSlotDraft => ({ baseUrl: '', key: '', model: '', removeKey: false })
const drafts = reactive<Record<DesktopModelKind, ModelSlotDraft>>({ text: newDraft(), image: newDraft(), video: newDraft() })
let request: AbortController | undefined

function setDraft(next: DesktopModelSettings) {
  settings.value = next
  for (const { kind } of slots) {
    drafts[kind] = { ...newDraft(), baseUrl: next[kind].baseUrl, model: next[kind].model }
  }
}

function validTopUp(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxTopUp
}

const pending = computed((): { patch?: DesktopModelSettingsPatch; reason?: string } => {
  const current = settings.value
  if (!current) return {}
  const patch: DesktopModelSettingsPatch = {}
  for (const { kind, title } of slots) {
    const saved = current[kind]
    const draft = drafts[kind]
    const rawBaseUrl = draft.baseUrl.trim()
    const baseUrl = normalizeModelBaseUrl(rawBaseUrl)
    const model = draft.model.trim()
    const key = draft.removeKey ? null : normalizeModelKeyInput(draft.key) || undefined
    if ((saved.baseUrl === baseUrl || saved.baseUrl === rawBaseUrl) && saved.model === model && key === undefined && !draft.key.trim()) continue

    if (!baseUrl) {
      return { reason: `请填写${title}的有效 URL 地址。` }
    }
    if (!draft.removeKey && draft.key.trim() && (!key || !/^[\x21-\x7e]{1,1024}$/u.test(key))) {
      return { reason: `请填写${title}的有效 API Key。` }
    }
    const keepsKey = keepsSavedModelKey(saved, draft)
    if (key === undefined && saved.keyConfigured && !keepsKey) {
      return { reason: `请为${title}的新地址填写 API Key，或移除旧密钥。` }
    }
    if ((key || keepsKey) && !model) {
      return { reason: `请为${title}填写 URL 地址并选一个模型。` }
    }
    if (model && !isModelIdentifier(model)) return { reason: `请核对${title}的模型 ID，可从供应商复制。` }
    patch[kind] = {
      ...(baseUrl !== saved.baseUrl ? { baseUrl } : {}),
      ...(model !== saved.model ? { model } : {}),
      ...(key !== undefined ? { key } : {}),
    }
  }
  return Object.keys(patch).length ? { patch } : {}
})

async function execute(step: NonNullable<typeof operation.value>, action: (signal: AbortSignal) => Promise<void>) {
  if (operation.value) return
  operation.value = step
  error.value = ''
  notice.value = ''
  const controller = new AbortController()
  request = controller
  try {
    await action(AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
  } catch (cause) {
    if (!controller.signal.aborted) {
      error.value = cause instanceof ApiError ? cause.message : '暂时无法连接本机模型设置，请重试。'
    }
  } finally {
    if (request === controller) {
      request = undefined
      operation.value = undefined
    }
  }
}

function load() {
  return execute('load', async (signal) => {
    const next = await api<DesktopModelSettings>(path, { signal })
    if (!signal.aborted) setDraft(next)
  })
}

function save() {
  const { patch } = pending.value
  if (!patch) return
  return execute('save', async (signal) => {
    const next = await api<DesktopModelSettings>(path, { ...json('PATCH', patch), signal })
    if (signal.aborted) return
    setDraft(next)
    notice.value = next.restartRequired ? '设置已保存，退出片场并重新打开后启用。' : '模型设置已保存。'
  })
}

function addAllowance() {
  const units = topUp.value
  if (!validTopUp(units)) return
  return execute('allowance', async (signal) => {
    const next = await api<{ availableUnits: string }>(`${path}/allowance`, { ...json('POST', { units }), signal })
    if (settings.value && !signal.aborted) {
      settings.value = { ...settings.value, availableUnits: next.availableUnits }
      notice.value = '本地试用额度已增加。'
    }
  })
}

onMounted(load)
onBeforeUnmount(() => {
  request?.abort()
  for (const { kind } of slots) drafts[kind].key = ''
})
</script>

<template>
  <section class="model-settings" aria-labelledby="model-settings-title" :aria-busy="Boolean(operation)">
    <header class="model-settings-header">
      <h1 id="model-settings-title">模型设置</h1>
      <p class="muted">分别配置文本、图片和视频。可以查询模型列表，也可以直接输入供应商提供的模型 ID。查询列表不会发起生成。</p>
    </header>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <p v-if="notice" class="feedback success" role="status">{{ notice }}</p>
    <div v-if="settings?.restartRequired" class="model-restart" role="status">
      <strong>新配置已保存，当前仍使用启动时的配置。</strong>
      <p>关闭工作台窗口会把程序收起到托盘。请在 Windows 通知区域右键片场图标，选择「退出片场」，再从开始菜单打开「片场漫剧工作台」。</p>
    </div>
    <p v-if="operation === 'load'" class="muted" role="status">正在读取模型设置…</p>
    <button v-else-if="!settings" type="button" class="button secondary model-action" @click="load">重新读取</button>

    <template v-if="settings">
      <form class="model-settings-form" autocomplete="off" @submit.prevent="save">
        <ModelSlotForm v-for="slot in slots" :key="slot.kind" v-model="drafts[slot.kind]"
          :kind="slot.kind" :title="slot.title" :saved="settings[slot.kind]" :disabled="Boolean(operation)"
          :restart-required="settings.restartRequired" />
        <p v-if="pending.reason" id="model-settings-validation" class="muted model-description" role="status">{{ pending.reason }}</p>
        <button type="submit" class="button primary model-action" :disabled="Boolean(operation) || !pending.patch"
          :aria-describedby="pending.reason ? 'model-settings-validation' : undefined">
          {{ operation === 'save' ? '正在保存…' : '保存模型设置' }}
        </button>
      </form>

      <form class="model-card" @submit.prevent="addAllowance">
        <div class="model-card-heading">
          <h2>本地试用额度</h2>
          <span class="model-balance">当前可用 {{ settings.availableUnits }} 单位</span>
        </div>
        <p class="muted model-description">本地额度用于记录图像和视频用量。供应商费用由各模型服务账户独立结算。</p>
        <div class="model-allowance">
          <label>
            增加额度
            <input v-model.number="topUp" type="number" inputmode="numeric" required min="1" :max="maxTopUp" step="1" :disabled="Boolean(operation)">
          </label>
          <button type="submit" class="button secondary" :disabled="Boolean(operation) || !validTopUp(topUp)">
            {{ operation === 'allowance' ? '正在增加…' : '增加本地额度' }}
          </button>
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.model-settings, .model-settings-form { display: grid; gap: 16px; }
.model-settings { max-width: 880px; }
.model-settings-header h1 { margin: 0 0 4px; }
.model-settings-header p, .model-description { margin: 0; }
.model-card { display: grid; gap: 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 18px; }
.model-card-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
.model-card-heading h2 { margin: 0; font-size: 17px; }
.model-allowance { display: flex; align-items: end; gap: 12px; flex-wrap: wrap; }
.model-allowance label { width: 140px; }
.model-balance { color: var(--accent); font-variant-numeric: tabular-nums; }
.model-action { justify-self: start; }
.model-restart { border: 1px solid #595074; border-radius: 8px; background: #272238; color: #e4d8ff; margin: 0; padding: 12px; line-height: 1.5; }
.model-restart p { margin: 5px 0 0; }
</style>
