<script setup lang="ts">
import { onBeforeUnmount, shallowRef, watch } from 'vue'
import { Sparkles } from '@lucide/vue'
import type { ScriptTextGeneration } from '../../../shared/domain.js'
import { api, json } from '../../api.js'

interface ShotSuggestion {
  description: string
  composition: string
  dialogue: string[]
  generation: ScriptTextGeneration
}

const props = defineProps<{
  projectId: string
  shotId: string
  revision: number
  model: string
  dirty: boolean
}>()
const emit = defineEmits<{ apply: [suggestion: Pick<ShotSuggestion, 'description' | 'composition'>] }>()
const instruction = shallowRef('')
const preview = shallowRef<ShotSuggestion>()
const description = shallowRef('')
const composition = shallowRef('')
const pending = shallowRef(false)
const error = shallowRef('')
const applied = shallowRef(false)
let request: AbortController | undefined

function resetPreview() {
  request?.abort()
  request = undefined
  pending.value = false
  preview.value = undefined
  error.value = ''
  applied.value = false
}

watch(() => [props.projectId, props.shotId, props.revision, props.model], resetPreview)
onBeforeUnmount(() => request?.abort())

async function generate() {
  const directive = instruction.value.trim()
  if (!directive || pending.value || props.dirty) return
  pending.value = true
  error.value = ''
  applied.value = false
  const controller = new AbortController()
  request = controller
  try {
    const candidate = await api<ShotSuggestion>(`/projects/${props.projectId}/shots/${props.shotId}/suggestion`, {
      ...json('POST', { revision: props.revision, instruction: directive }),
      signal: controller.signal,
    })
    if (request !== controller || controller.signal.aborted) return
    preview.value = candidate
    description.value = candidate.description
    composition.value = candidate.composition
  } catch (cause) {
    if (request !== controller || controller.signal.aborted) return
    error.value = cause instanceof Error ? cause.message : '暂时无法生成镜头修改建议。'
  } finally {
    if (request === controller) {
      pending.value = false
      request = undefined
    }
  }
}

function apply() {
  if (!preview.value || !description.value.trim() || props.dirty || pending.value) return
  emit('apply', { description: description.value.trim(), composition: composition.value.trim() })
  preview.value = undefined
  applied.value = true
}
</script>

<template>
  <details class="shot-suggestion">
    <summary><Sparkles :size="16" aria-hidden="true" /> 用 AI 修改当前镜头</summary>
    <div class="suggestion-fields">
      <label>修改指令
        <textarea v-model="instruction" rows="2" maxlength="2000"
          placeholder="例如，改用低机位跟拍，并加上雨滴敲窗的声音" />
      </label>
      <div class="suggestion-actions">
        <button type="button" class="button secondary" :disabled="!instruction.trim() || pending || dirty" @click="generate">
          {{ pending ? '正在生成…' : '生成修改建议' }}
        </button>
        <span class="muted">{{ model }}</span>
      </div>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-if="applied" class="muted" role="status">已填入当前镜头，请点击「保存镜头」完成修改。</p>
      <p v-else-if="dirty" class="muted">请先保存当前镜头的修改。</p>

      <div v-if="preview" class="suggestion-preview">
        <h3>修改预览</h3>
        <label>建议镜头内容<textarea v-model="description" rows="3" maxlength="4000" /></label>
        <label>建议构图、运镜与音效<textarea v-model="composition" rows="3" maxlength="4000" /></label>
        <div v-if="preview.dialogue.length" class="source-dialogue">
          <h4>保留剧本原对白与旁白</h4>
          <p v-for="(line, index) in preview.dialogue" :key="index">{{ line }}</p>
        </div>
        <div class="suggestion-actions">
          <button type="button" class="button secondary" :disabled="dirty || pending || !description.trim()" @click="apply">填入镜头草稿</button>
          <button type="button" class="button secondary" :disabled="pending" @click="preview = undefined">舍弃建议</button>
          <span v-if="preview.generation.totalTokens !== undefined" class="muted">本次用量 {{ preview.generation.totalTokens }} tokens</span>
        </div>
      </div>
    </div>
  </details>
</template>

<style scoped>
.shot-suggestion { border: 1px solid var(--line); background: var(--panel); border-radius: 9px; padding: 12px; }
.shot-suggestion summary { cursor: pointer; font-size: 13px; font-weight: 600; }
.shot-suggestion summary svg { margin-right: 4px; vertical-align: middle; color: var(--accent); }
.suggestion-fields, .suggestion-preview { display: grid; min-width: 0; gap: 10px; margin-top: 12px; }
.suggestion-fields label { display: grid; gap: 6px; font-size: 13px; }
.suggestion-fields textarea { width: 100%; resize: vertical; }
.suggestion-fields p, .suggestion-preview :is(h3, h4) { margin: 0; }
.suggestion-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.suggestion-actions span { overflow-wrap: anywhere; }
.suggestion-preview { padding-top: 12px; border-top: 1px solid var(--line); }
.source-dialogue { display: grid; gap: 4px; font-size: 12px; }
.source-dialogue p { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
