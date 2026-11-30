<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef } from 'vue'
import { Sparkles } from '@lucide/vue'
import { api, json } from '../api'

const props = defineProps<{
  projectId: string
  assetId: string
  versionId: string
  versionNumber: number
  textModel?: string
  busy: boolean
}>()
const emit = defineEmits<{ apply: [description: string] }>()

const instruction = shallowRef('')
const suggestion = shallowRef('')
const error = shallowRef('')
const request = shallowRef<AbortController>()
const canRequest = computed(() => Boolean(instruction.value.trim() && props.textModel && !props.busy && !request.value))

onBeforeUnmount(() => request.value?.abort())

async function suggest() {
  if (!canRequest.value) return
  const controller = new AbortController()
  request.value = controller
  suggestion.value = ''
  error.value = ''
  try {
    const result = await api<{ versionId: string; description: string }>(
      `/projects/${props.projectId}/assets/${props.assetId}/revision-suggestion`,
      { ...json('POST', { versionId: props.versionId, instruction: instruction.value.trim() }), signal: controller.signal },
    )
    if (controller.signal.aborted) return
    if (result.versionId !== props.versionId) throw new Error('资产版本已切换，请重新生成建议。')
    suggestion.value = result.description
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法生成修改建议。'
  } finally {
    request.value = undefined
  }
}

function applySuggestion() {
  emit('apply', suggestion.value)
  suggestion.value = ''
}
</script>

<template>
  <section class="asset-revision" aria-label="AI 修改资产描述">
    <h3><Sparkles :size="16" aria-hidden="true" /> AI 修改 · V{{ versionNumber }}</h3>
    <template v-if="textModel">
      <p class="muted">使用 {{ textModel }} 生成修改建议。新草稿默认沿用当前版本的参考图和资料。</p>
      <label class="revision-field">修改要求
        <textarea v-model="instruction" rows="3" maxlength="2000" :disabled="busy || Boolean(request)"
          placeholder="例如，把外套改成深蓝色，保留人物的发型和体型。" />
      </label>
      <button class="button secondary" type="button" :disabled="!canRequest" @click="suggest">
        {{ request ? '生成建议中…' : '生成修改建议' }}
      </button>
      <p v-if="error" class="revision-error" role="alert">{{ error }}</p>
      <div v-if="suggestion" class="revision-result">
        <strong>建议描述</strong>
        <p>{{ suggestion }}</p>
        <button class="button secondary" type="button" :disabled="busy" @click="applySuggestion">填入新版本描述</button>
      </div>
    </template>
    <p v-else class="muted">先从左下角账号菜单配置文本模型，再回来生成建议。</p>
  </section>
</template>

<style scoped>
.asset-revision { display: grid; gap: 10px; padding: 14px; border: 1px solid var(--line); border-radius: 9px; }
.asset-revision h3 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: .96rem; }
.asset-revision h3 svg { color: var(--accent); }
.asset-revision p { margin: 0; overflow-wrap: anywhere; }
.asset-revision button { justify-self: start; }
.revision-field { display: grid; gap: 5px; min-width: 0; }
.revision-field textarea { width: 100%; resize: vertical; }
.revision-error { color: var(--danger, #ffb4ad); }
.revision-result { display: grid; gap: 8px; padding-top: 10px; border-top: 1px solid var(--line); }
.revision-result p { white-space: pre-wrap; }
</style>
