<script setup lang="ts">
import { ArrowRight, FileText, Lightbulb, ListTree, Plus, Upload } from '@lucide/vue'
import { computed, shallowRef } from 'vue'
import { outlineDuration, scriptDraftInputLimit, scriptImportByteLimit, scriptImportTextLimit } from '../../shared/domain'
import type { ProjectStart } from '../useWorkspace'

const props = defineProps<{ busy: boolean }>()
const emit = defineEmits<{ create: [title: string, start?: ProjectStart] }>()
const entries = [
  { id: 'idea', label: '一句话', icon: Lightbulb },
  { id: 'outline', label: '故事大纲', icon: ListTree },
  { id: 'script', label: '完整剧本', icon: FileText },
  { id: 'blank', label: '空白项目', icon: Plus },
] as const
type Entry = typeof entries[number]['id']
const mode = shallowRef<Entry>('idea')
const scriptInput = shallowRef<'paste' | 'file'>('paste')
const title = shallowRef('')
const idea = shallowRef('')
const outline = shallowRef('')
const script = shallowRef('')
const durationSeconds = shallowRef<number | ''>(outlineDuration.default)
const file = shallowRef<File>()
const fileError = shallowRef('')
const validDuration = computed(() => typeof durationSeconds.value === 'number' && Number.isInteger(durationSeconds.value)
  && durationSeconds.value >= outlineDuration.min && durationSeconds.value <= outlineDuration.max)
const canCreate = computed(() => {
  if (props.busy) return false
  if (mode.value === 'blank') return Boolean(title.value.trim())
  if (mode.value === 'idea') return Boolean(idea.value.trim() && idea.value.length <= scriptDraftInputLimit)
  if (mode.value === 'outline') return Boolean(outline.value.trim() && outline.value.length <= scriptDraftInputLimit && validDuration.value)
  return scriptInput.value === 'file' ? Boolean(file.value) : Boolean(script.value.trim() && script.value.length <= scriptImportTextLimit)
})
const actionLabel = computed(() => ({
  idea: '创建并生成草稿', outline: '创建并扩写大纲', script: '创建并导入剧本', blank: '创建项目',
})[mode.value])

function projectTitle(fallback = '') {
  return (title.value.trim() || fallback.trim() || '未命名漫剧').slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '')
}

function titleFromText(text: string) {
  return projectTitle(text.trim().split(/\r\n|\r|\n/u, 1)[0])
}

function submit() {
  if (!canCreate.value) return
  if (mode.value === 'blank') {
    emit('create', projectTitle())
  } else if (mode.value === 'idea') {
    emit('create', titleFromText(idea.value), { mode: 'idea', text: idea.value.trim() })
  } else if (mode.value === 'outline' && typeof durationSeconds.value === 'number') {
    emit('create', titleFromText(outline.value), { mode: 'outline', text: outline.value.trim(), durationSeconds: durationSeconds.value })
  } else if (mode.value === 'script' && scriptInput.value === 'paste') {
    emit('create', titleFromText(script.value), { mode: 'import', text: script.value })
  } else if (mode.value === 'script' && file.value) {
    emit('create', projectTitle(file.value.name.replace(/\.(?:txt|docx)$/iu, '')), { mode: 'import', file: file.value })
  }
}

function selectFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const selected = input.files?.[0]
  file.value = undefined
  fileError.value = ''
  if (!selected) return
  if (!/\.(?:txt|docx)$/iu.test(selected.name) || selected.name.length > 255) {
    fileError.value = '请选择文件名不超过 255 字的 TXT 或 DOCX 剧本。'
  } else if (!selected.size || selected.size > scriptImportByteLimit) {
    fileError.value = '剧本文件大小应在 2 MiB 以内。'
  } else {
    file.value = selected
    return
  }
  input.value = ''
}

function setScriptInput(input: typeof scriptInput.value) {
  scriptInput.value = input
  if (input === 'paste') {
    file.value = undefined
    fileError.value = ''
  }
}

function chooseMode(next: Entry) {
  mode.value = next
  if (next !== 'script') {
    file.value = undefined
    fileError.value = ''
  }
}
</script>

<template>
  <section class="creation" aria-labelledby="creation-title">
    <h2 id="creation-title">新建作品</h2>
    <div class="entry-switch" role="group" aria-label="创作方式">
      <button v-for="entry in entries" :key="entry.id" class="entry-option" type="button" :aria-pressed="mode === entry.id"
        :disabled="busy" @click="chooseMode(entry.id)">
        <component :is="entry.icon" :size="16" aria-hidden="true" />
        {{ entry.label }}
      </button>
    </div>
    <form class="entry-form" @submit.prevent="submit">
      <label>项目名称 <input v-model="title" :required="mode === 'blank'" maxlength="120" :disabled="busy"
        :placeholder="mode === 'blank' ? '为新项目起个名字' : '可选，留空时从输入取名'"></label>
      <label v-if="mode === 'idea'">故事创意<textarea v-model="idea" rows="4" :maxlength="scriptDraftInputLimit"
        placeholder="例如，末班地铁停在一座地图上没有的车站。" :disabled="busy" required /></label>
      <template v-if="mode === 'outline'">
        <label>故事大纲<textarea v-model="outline" rows="4" :maxlength="scriptDraftInputLimit"
          placeholder="写下主要人物、剧情转折和你想保留的结局。" :disabled="busy" required /></label>
        <label class="duration-entry">目标时长（秒）<input v-model.number="durationSeconds" type="number"
          :min="outlineDuration.min" :max="outlineDuration.max" step="1" :disabled="busy" required></label>
      </template>
      <template v-if="mode === 'script'">
        <div class="script-switch" role="group" aria-label="剧本来源">
          <button type="button" class="mode-button" :aria-pressed="scriptInput === 'paste'" :disabled="busy"
            @click="setScriptInput('paste')"><FileText :size="15" aria-hidden="true" /> 粘贴剧本</button>
          <button type="button" class="mode-button" :aria-pressed="scriptInput === 'file'" :disabled="busy"
            @click="setScriptInput('file')"><Upload :size="15" aria-hidden="true" /> 导入文件</button>
        </div>
        <label v-if="scriptInput === 'paste'">剧本原文<textarea v-model="script" rows="4" :maxlength="scriptImportTextLimit"
          placeholder="粘贴完整剧本，场次、动作和原台词会随原稿保存。" :disabled="busy" required /></label>
        <label v-else>剧本文件 <input type="file" accept=".txt,.docx" :disabled="busy" @change="selectFile"></label>
        <p v-if="fileError" class="feedback error" role="alert">{{ fileError }}</p>
      </template>
      <div class="entry-submit">
        <button class="button primary" type="submit" :disabled="!canCreate">
          {{ busy ? '正在创建…' : actionLabel }} <ArrowRight :size="16" aria-hidden="true" />
        </button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.creation { min-width: 0; display: grid; align-content: start; gap: 16px; padding: clamp(16px, 2.65vw, 29px); background: #191924; border: 1px solid #363448; border-radius: 16px; container-type: inline-size; }
.creation h2 { font-size: 20px; margin: 0; }
.entry-switch { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; background: #12131c; border: 1px solid #2e3040; padding: 4px; border-radius: 10px; }
.entry-option { min-height: 40px; display: flex; align-items: center; justify-content: center; gap: 6px; padding: 6px; border: 1px solid transparent; border-radius: 7px; background: none; color: #a9acc3; font-weight: 600; white-space: nowrap; cursor: pointer; }
.entry-option svg { flex: none; }
.entry-option:hover:not(:disabled) { background: #202133; color: var(--ink); }
.entry-option[aria-pressed='true'], .mode-button[aria-pressed='true'] { background: #302647; border-color: #654e87; color: #efe6ff; }
.entry-form { display: grid; gap: 12px; }
.entry-form textarea { line-height: 1.65; }
.entry-form .feedback { margin: 0; }
.duration-entry { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.duration-entry input { width: 87px; }
.script-switch { display: flex; flex-wrap: wrap; gap: 6px; }
.mode-button { display: inline-flex; align-items: center; gap: 6px; padding: 7px 9px; border: 1px solid #343546; border-radius: 7px; background: #20212e; color: #c6c0d7; cursor: pointer; }
.entry-submit { display: flex; justify-content: flex-end; margin-top: 2px; }
.entry-submit .button { gap: 10px; }
@container (max-width: 365px) { .entry-switch { grid-template-columns: repeat(2, 1fr); } .entry-option { justify-content: flex-start; padding-inline: 10px; } }
</style>
