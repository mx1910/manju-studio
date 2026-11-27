<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, shallowRef } from 'vue'
import type { DesktopModelSettings } from '../../shared/domain.js'
import { maxGenerationUnits } from '../../shared/domain.js'
import { ApiError, api, json } from '../api'

type TextModel = DesktopModelSettings['text']['model']
type Rate = 'imageUnits' | 'videoFlashUnits' | 'videoUnits'
type KeyDraft = { value: string; remove: boolean }
type RateDraft = { enabled: boolean; units: number | '' }
type SettingsPatch = {
  text?: { key?: string | null; model?: TextModel }
  agnes?: { key?: string | null } & Partial<Record<Rate, number | null>>
}

const agnesGroups = [
  { id: 'image', title: '图片生成', models: [{ id: 'imageUnits', title: 'Agnes Image 2.5 Flash', unit: '每张' }] },
  { id: 'video', title: '视频生成', models: [
    { id: 'videoFlashUnits', title: 'Agnes Video 2.5 Flash', unit: '每秒' },
    { id: 'videoUnits', title: 'Agnes Video 2.5', unit: '每秒' },
  ] },
] as const
const maxTopUp = 100_000
const path = '/desktop-settings/models'
const settings = shallowRef<DesktopModelSettings>()
const operation = shallowRef<'load' | 'save' | 'allowance'>()
const error = shallowRef('')
const notice = shallowRef('')
const textModel = shallowRef<TextModel>('deepseek-flash')
const topUp = shallowRef<number | ''>(100)
const keys = reactive<{ text: KeyDraft; agnes: KeyDraft }>({
  text: { value: '', remove: false },
  agnes: { value: '', remove: false },
})
const rates = reactive<Record<Rate, RateDraft>>({
  imageUnits: { enabled: false, units: 1 },
  videoFlashUnits: { enabled: false, units: 1 },
  videoUnits: { enabled: false, units: 1 },
})
const rateIds = Object.keys(rates) as Rate[]
let request: AbortController | undefined

function setDraft(next: DesktopModelSettings) {
  settings.value = next
  textModel.value = next.text.model
  for (const entry of Object.values(keys)) {
    entry.value = ''
    entry.remove = false
  }
  for (const id of rateIds) {
    rates[id].enabled = next.agnes[id] !== null
    rates[id].units = next.agnes[id] ?? 1
  }
}

function keyChange(draft: KeyDraft): string | null | undefined {
  return draft.remove ? null : draft.value.trim() || undefined
}

function markRemoval(draft: KeyDraft) {
  draft.value = ''
  draft.remove = !draft.remove
}

function validUnits(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
}

const pending = computed<SettingsPatch | undefined>(() => {
  const current = settings.value
  if (!current || rateIds.some(id => rates[id].enabled && !validUnits(rates[id].units, maxGenerationUnits))) return
  const text: NonNullable<SettingsPatch['text']> = {}
  const agnes: NonNullable<SettingsPatch['agnes']> = {}
  const textKey = keyChange(keys.text)
  const agnesKey = keyChange(keys.agnes)
  if (textKey !== undefined) text.key = textKey
  if (agnesKey !== undefined) agnes.key = agnesKey
  if (textModel.value !== current.text.model) text.model = textModel.value
  for (const id of rateIds) {
    const rate = rates[id]
    const units = rate.enabled && typeof rate.units === 'number' ? rate.units : null
    if (units !== current.agnes[id]) agnes[id] = units
  }
  const patch: SettingsPatch = {}
  if (Object.keys(text).length) patch.text = text
  if (Object.keys(agnes).length) patch.agnes = agnes
  if (patch.text || patch.agnes) return patch
})

function activeLabel(group: { keyConfigured: boolean; active: boolean }) {
  if (group.active) return '当前已启用'
  return group.keyConfigured ? '密钥已保存' : '待填写密钥'
}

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
    if (controller.signal.aborted) return
    error.value = cause instanceof ApiError ? cause.message : '暂时无法连接本机模型设置，请重试。'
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
  const patch = pending.value
  if (!patch) return
  return execute('save', async (signal) => {
    const next = await api<DesktopModelSettings>(path, { ...json('PATCH', patch), signal })
    if (signal.aborted) return
    setDraft(next)
    notice.value = '模型设置已保存。'
  })
}

function addAllowance() {
  const units = topUp.value
  if (!validUnits(units, maxTopUp)) return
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
  keys.text.value = keys.agnes.value = ''
})
</script>

<template>
  <section class="model-settings" aria-labelledby="model-settings-title" :aria-busy="Boolean(operation)">
    <header class="model-settings-header">
      <h1 id="model-settings-title">模型设置</h1>
      <p class="muted">用 DeepSeek 写剧本，用 Agnes 生成图片和视频。</p>
    </header>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <p v-if="notice" class="feedback success" role="status">{{ notice }}</p>
    <p v-if="settings?.restartRequired" class="model-restart" role="status">
      重启后生效。在 Windows 通知区域右键片场图标，选择「退出片场」，再从开始菜单打开片场漫剧工作台。
    </p>
    <p v-if="operation === 'load'" class="muted" role="status">正在读取模型设置…</p>
    <button v-else-if="!settings" type="button" class="button secondary model-action" @click="load">重新读取</button>

    <template v-if="settings">
      <form class="model-settings-form" autocomplete="off" @submit.prevent="save">
        <section class="model-card" aria-labelledby="text-model-title">
          <div class="model-card-heading">
            <h2 id="text-model-title">编剧 · DeepSeek</h2>
            <span class="muted">{{ activeLabel(settings.text) }}</span>
          </div>
          <div class="model-fields">
            <label>
              DeepSeek API Key
              <input v-model="keys.text.value" type="password" maxlength="1024" autocomplete="off" autocapitalize="off" :spellcheck="false"
                :disabled="Boolean(operation) || keys.text.remove"
                :placeholder="settings.text.keyConfigured ? '已保存，留空保留' : '粘贴 DeepSeek API Key'">
            </label>
            <label>
              编剧模型
              <select v-model="textModel" :disabled="Boolean(operation)">
                <option value="deepseek-flash">DeepSeek Flash</option>
                <option value="deepseek-v4-pro">DeepSeek V4 Pro</option>
              </select>
            </label>
          </div>
          <button v-if="settings.text.keyConfigured" type="button" class="button secondary model-action" :disabled="Boolean(operation)"
            @click="markRemoval(keys.text)">{{ keys.text.remove ? '撤销移除 DeepSeek 密钥' : '移除已保存的 DeepSeek 密钥' }}</button>
          <p v-if="keys.text.remove" class="muted model-description">保存后将移除 DeepSeek 密钥。</p>
        </section>

        <section class="model-card" aria-labelledby="agnes-model-title">
          <div class="model-card-heading">
            <h2 id="agnes-model-title">图片和视频 · Agnes</h2>
            <span class="muted">{{ activeLabel(settings.agnes) }}</span>
          </div>
          <div class="model-key-field">
            <label>
              Agnes API Key
              <input v-model="keys.agnes.value" type="password" maxlength="1024" autocomplete="off" autocapitalize="off" :spellcheck="false"
                :disabled="Boolean(operation) || keys.agnes.remove"
                :placeholder="settings.agnes.keyConfigured ? '已保存，留空保留' : '粘贴 Agnes API Key'">
            </label>
            <p class="muted model-description">图片和视频共用这一把 Agnes 密钥。勾选所需模型，导演台就会提供对应的生成选项。</p>
          </div>
          <button v-if="settings.agnes.keyConfigured" type="button" class="button secondary model-action" :disabled="Boolean(operation)"
            @click="markRemoval(keys.agnes)">{{ keys.agnes.remove ? '撤销移除 Agnes 密钥' : '移除已保存的 Agnes 密钥' }}</button>
          <p v-if="keys.agnes.remove" class="muted model-description">保存后将移除 Agnes 密钥。</p>

          <div v-for="group in agnesGroups" :key="group.id" class="model-rate-group">
            <h3>{{ group.title }}</h3>
            <div v-for="model in group.models" :key="model.id" class="model-rate-row">
              <label class="model-toggle">
                <input v-model="rates[model.id].enabled" type="checkbox" :disabled="Boolean(operation)">
                启用 {{ model.title }}
              </label>
              <label v-if="rates[model.id].enabled" class="model-rate-input">
                {{ model.unit }}使用本地额度
                <input v-model.number="rates[model.id].units" type="number" inputmode="numeric" required min="1" :max="maxGenerationUnits"
                  step="1" :disabled="Boolean(operation)" :aria-label="`${model.title} ${model.unit}使用本地额度`">
              </label>
            </div>
          </div>
        </section>

        <button type="submit" class="button primary model-action" :disabled="Boolean(operation) || !pending">
          {{ operation === 'save' ? '正在保存…' : '保存模型设置' }}
        </button>
      </form>

      <form class="model-card" @submit.prevent="addAllowance">
        <div class="model-card-heading">
          <h2>本地试用额度</h2>
          <span class="model-balance">当前可用 {{ settings.availableUnits }} 单位</span>
        </div>
        <p class="muted model-description">工作台用本地额度记录图片和视频的用量。供应商费用由相应的 Agnes 或 DeepSeek 账户独立结算。</p>
        <div class="model-allowance">
          <label>
            增加额度
            <input v-model.number="topUp" type="number" inputmode="numeric" required min="1" :max="maxTopUp" step="1" :disabled="Boolean(operation)">
          </label>
          <button type="submit" class="button secondary" :disabled="Boolean(operation) || !validUnits(topUp, maxTopUp)">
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
.model-fields { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 12px; }
.model-key-field { display: grid; gap: 6px; max-width: 520px; }
.model-rate-group { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-top: 12px; }
.model-rate-group h3 { margin: 0; font-size: 14px; }
.model-rate-row { display: flex; justify-content: space-between; align-items: start; gap: 10px 16px; flex-wrap: wrap; }
.model-rate-input { grid-template-columns: auto minmax(70px, 96px); align-items: center; font-size: 13px; }
.model-toggle { display: flex; min-height: 39px; align-items: center; }
.model-toggle input { width: auto; accent-color: var(--accent); }
.model-allowance { display: flex; align-items: end; gap: 12px; flex-wrap: wrap; }
.model-allowance label { width: 140px; }
.model-balance { color: var(--accent); font-variant-numeric: tabular-nums; }
.model-action { justify-self: start; }
.model-restart { border: 1px solid #595074; border-radius: 8px; background: #272238; color: #e4d8ff; margin: 0; padding: 12px; line-height: 1.5; }
@media (max-width: 620px) { .model-fields { grid-template-columns: minmax(0, 1fr); } }
</style>
