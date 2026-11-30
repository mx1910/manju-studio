<script setup lang="ts">
import { ArrowUp, Sparkles } from '@lucide/vue'
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { FilmRevision, FilmRevisionTarget } from '../../shortFilmRevision'
import { api, json } from '../../api'

const props = defineProps<{
  projectId: string
  revision: number
  target?: FilmRevisionTarget
  unavailable: string
  textModel?: string
  modelSettings: boolean
  busy: boolean
  proposeBrief: (instruction?: string) => Promise<void>
}>()
const emit = defineEmits<{ apply: [suggestion: FilmRevision, revision: number]; settings: []; pending: [value: boolean] }>()
const instruction = shallowRef('')
const submitted = shallowRef('')
const loading = shallowRef(false)
const failure = shallowRef('')
const preview = shallowRef<{ suggestion: FilmRevision; revision: number }>()
let pending: AbortController | undefined
const limit = computed(() => props.target?.kind === 'brief' ? 600 : 2000)
const targetKey = computed(() => {
  const target = props.target
  if (!target) return ''
  if (target.kind === 'asset') return `${target.assetId}/${target.versionId}`
  if (target.kind === 'shot') return target.shotId
  return target.kind === 'script' ? target.versionId : 'brief'
})

watch(targetKey, () => {
  pending?.abort()
  instruction.value = ''
  submitted.value = ''
  preview.value = undefined
  failure.value = ''
})
watch(() => props.revision, () => {
  if (props.target?.kind !== 'brief') pending?.abort()
  preview.value = undefined
})
onBeforeUnmount(() => pending?.abort())

async function requestSuggestion(target: Exclude<FilmRevisionTarget, { kind: 'brief' }>, text: string, controller: AbortController) {
  const root = `/projects/${props.projectId}`
  const options = (data: object) => ({ ...json('POST', data), signal: controller.signal })
  if (target.kind === 'script') {
    const result = await api<Extract<FilmRevision, { kind: 'script' }> & { baseVersionId: string }>(
      `${root}/short-film/script-suggestion`, options({ baseVersionId: target.versionId, revision: props.revision, instruction: text }),
    )
    if (result.baseVersionId !== target.versionId) throw new Error('剧本版本已变化，请重新提交。')
    return { kind: 'script', versionId: result.baseVersionId, text: result.text, generation: result.generation } as const
  }
  if (target.kind === 'asset') {
    const result = await api<{ versionId: string; description: string }>(`${root}/assets/${target.assetId}/revision-suggestion`,
      options({ versionId: target.versionId, instruction: text }),
    )
    if (result.versionId !== target.versionId) throw new Error('资产版本已变化，请重新提交。')
    return { kind: 'asset', assetId: target.assetId, ...result } as const
  }
  const result = await api<Omit<Extract<FilmRevision, { kind: 'shot' }>, 'kind' | 'shotId'>>(
    `${root}/shots/${target.shotId}/suggestion`, options({ revision: props.revision, instruction: text }),
  )
  return { kind: 'shot', shotId: target.shotId, ...result } as const
}

async function send() {
  const target = props.target
  const text = instruction.value.trim()
  if (!target || !props.textModel || props.busy || loading.value || (!text && target.kind !== 'brief')) return
  if (text.length > limit.value) return
  const controller = new AbortController()
  pending = controller
  const revision = props.revision
  loading.value = true
  failure.value = ''
  preview.value = undefined
  submitted.value = text
  if (target.kind !== 'brief') emit('pending', true)
  try {
    if (target.kind === 'brief') await props.proposeBrief(text)
    else {
      const suggestion = await requestSuggestion(target, text, controller)
      if (!controller.signal.aborted && revision === props.revision) preview.value = { suggestion, revision }
    }
  } catch (error) {
    if (!controller.signal.aborted) failure.value = error instanceof Error ? error.message : '暂时无法完成修改。'
  } finally {
    if (pending === controller) {
      pending = undefined
      loading.value = false
      if (target.kind !== 'brief') emit('pending', false)
    }
  }
}

function apply() {
  if (!preview.value || props.busy) return
  emit('apply', preview.value.suggestion, preview.value.revision)
}
</script>

<template>
  <div class="film-conversation">
    <p v-if="submitted" class="film-message">{{ submitted }}</p>
    <p v-if="failure" role="alert" class="feedback error">{{ failure }}</p>
    <div v-if="preview" class="film-revision" aria-label="修改预览">
      <h3><Sparkles :size="16" aria-hidden="true" /> 修改预览</h3>
      <pre>{{ preview.suggestion.kind === 'script' ? preview.suggestion.text : preview.suggestion.description }}</pre>
      <template v-if="preview.suggestion.kind === 'shot'">
        <p v-if="preview.suggestion.composition">{{ preview.suggestion.composition }}</p>
        <p v-if="preview.suggestion.dialogue.length" class="muted">原台词 {{ preview.suggestion.dialogue.join(' / ') }}</p>
      </template>
      <div class="film-revision-actions">
        <button class="button secondary" type="button" :disabled="busy" @click="preview = undefined">舍弃建议</button>
        <button class="button primary" type="button" :disabled="busy" @click="apply">应用修改</button>
      </div>
    </div>
    <form class="film-composer" :aria-busy="loading" @submit.prevent="send">
      <div class="film-composer-header">
        <label for="film-revision-input">修改要求</label>
        <span v-if="target">{{ target.label }}</span>
        <button v-if="modelSettings && !textModel" type="button" class="breadcrumb" :disabled="busy" @click="emit('settings')">配置文本模型</button>
      </div>
      <div class="film-composer-input">
        <textarea id="film-revision-input" v-model="instruction" rows="2" :maxlength="limit"
          :placeholder="target && textModel ? '输入你想调整的地方…' : !textModel ? '启用文本模型后可提交修改要求。' : unavailable"
          :disabled="busy || loading || !target || !textModel" />
        <button type="submit" class="button primary" :aria-label="instruction.trim() ? '发送修改要求' : '用 AI 整理需求'"
          :disabled="busy || loading || !target || !textModel || (!instruction.trim() && target.kind !== 'brief')">
          <ArrowUp :size="17" aria-hidden="true" /> {{ loading ? '修改中…' : instruction.trim() || target?.kind !== 'brief' ? '发送' : '整理需求' }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.film-conversation { display: contents; }
.film-message { margin: 0; padding: 10px 13px; white-space: pre-wrap; overflow-wrap: anywhere; max-width: min(650px, 100%); justify-self: end; border: 1px solid var(--line); border-radius: 10px; background: var(--panel-raised, var(--panel)); }
.film-revision, .film-composer { display: grid; gap: 10px; padding: 13px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); min-width: 0; }
.film-revision h3 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 15px; }
.film-revision pre, .film-revision p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.6; }
.film-revision pre { max-height: 320px; overflow: auto; }
.film-revision-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.film-composer { position: sticky; bottom: 10px; z-index: 3; box-shadow: 0 5px 28px #0005; }
.film-composer-header { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.film-composer-header span { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.film-composer-header button { margin-inline-start: auto; }
.film-composer-input { display: flex; align-items: flex-end; gap: 8px; }
.film-composer-input textarea { min-width: 0; flex: 1; resize: vertical; }
.film-composer-input button { flex: none; }
</style>
