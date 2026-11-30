<script setup lang="ts">
import { Check, FileText, Pencil } from '@lucide/vue'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { scriptImportTextLimit } from '../../shared/domain'
import type { Project } from '../../shared/domain'

const props = defineProps<{ project: Project; busy: boolean; canRewrite?: boolean; confirmLabel?: string }>()
const emit = defineEmits<{
  approve: [id: string]
  revise: [input: { baseVersionId: string; text: string }]
  rewrite: []
  editing: [value: boolean]
}>()
const current = computed(() => props.project.versions.at(-1))
const approved = computed(() => Boolean(current.value && current.value.id === props.project.approvedScriptId))
const editing = shallowRef(false)
const editedText = shallowRef('')
const editor = useTemplateRef<HTMLTextAreaElement>('editor')
const fits = computed(() => editedText.value.length <= scriptImportTextLimit && Boolean(editedText.value.trim()))
const receipt = computed(() => current.value?.generation)

watch(() => current.value?.id, () => { editing.value = false })
watch(editing, value => emit('editing', value))

async function openEditor() {
  if (!current.value) return
  editedText.value = current.value.text
  editing.value = true
  await nextTick()
  editor.value?.focus()
}

function saveEdit() {
  if (props.busy || !current.value || !fits.value) return
  emit('revise', { baseVersionId: current.value.id, text: editedText.value })
}
</script>

<template>
  <section v-if="current" class="draft-review" aria-label="本集剧本">
    <header>
      <div>
        <h2><FileText :size="19" aria-hidden="true" /> {{ approved ? '正式剧本' : '待确认剧本' }}</h2>
        <p class="muted">第 {{ project.versions.length }} 版 · {{ current.scenes.length }} 场</p>
      </div>
      <p v-if="receipt?.source === 'provider'" class="draft-receipt">
        文本模型 {{ receipt.model }}
        <span v-if="receipt.totalTokens !== undefined"> · 服务商报告 {{ receipt.totalTokens.toLocaleString() }} tokens</span>
      </p>
      <p v-else-if="current.kind === 'template'" class="draft-receipt">来源：本地模板</p>
      <p v-else-if="current.kind === 'parsed'" class="draft-receipt">来源：导入原稿</p>
    </header>
    <form v-if="editing" class="draft-edit" @submit.prevent="saveEdit">
      <label>修订剧本
        <textarea ref="editor" v-model="editedText" rows="10" :maxlength="scriptImportTextLimit" :disabled="busy" required />
      </label>
      <div class="draft-actions">
        <button class="button secondary" type="button" :disabled="busy" @click="editing = false">取消编辑</button>
        <button class="button primary" type="submit" :disabled="busy || !fits">保存为新版本</button>
      </div>
    </form>
    <template v-else>
      <pre class="draft-text">{{ current.text }}</pre>
      <div class="draft-actions">
        <button v-if="canRewrite && !receipt" class="button secondary" type="button" :disabled="busy"
          @click="emit('rewrite')">用文本模型生成新版本</button>
        <button class="button secondary" type="button" :disabled="busy" @click="openEditor"><Pencil :size="16" aria-hidden="true" /> 编辑剧本</button>
        <button v-if="!approved" class="button primary" type="button" :disabled="busy" @click="emit('approve', current.id)">
          <Check :size="16" aria-hidden="true" /> {{ confirmLabel ?? '确认为正式剧本' }}
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.draft-review { display: grid; gap: 13px; min-width: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: clamp(14px, 2vw, 24px); }
.draft-review header { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.draft-review h2 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 19px; }
.draft-review h2 svg { color: var(--accent); }
.draft-review p { margin: 5px 0 0; }
.draft-receipt { max-width: 100%; overflow-wrap: anywhere; color: #cfbaf7; font-size: 13px; }
.draft-text { margin: 0; max-height: 360px; overflow: auto; padding: 14px; background: var(--shell); border: 1px solid var(--line); border-radius: 7px; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.75; }
.draft-edit { display: grid; gap: 12px; }
.draft-edit textarea { line-height: 1.65; }
.draft-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
</style>
