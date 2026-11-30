<script setup lang="ts">
import { ArrowUpRight, ChevronDown, Clapperboard, Image, Puzzle, Sparkles, Video } from '@lucide/vue'
import { computed, nextTick, shallowRef, useId, useTemplateRef } from 'vue'
import { mediaStarterPromptLimit, scriptDraftInputLimit, scriptImportTextLimit } from '../../shared/domain'
import type { HomePromptDraft } from '../useWorkspace'
import FilmReferenceInput from './FilmReferenceInput.vue'
import { skillPresets } from './workspace/skill-presets'

const props = defineProps<{ busy: boolean; textModel?: string; modelSettings: boolean }>()
const emit = defineEmits<{ submit: []; skills: []; settings: [] }>()
const draft = defineModel<HomePromptDraft>({ required: true })
const helpId = useId()
const instructionsId = useId()
const pickerId = useId()
const pickerOpen = shallowRef(false)
const editor = useTemplateRef<HTMLTextAreaElement>('editor')
const picker = useTemplateRef<HTMLElement>('picker')
const pickerToggle = useTemplateRef<HTMLButtonElement>('picker-toggle')
const modes = {
  'short-film': {
    label: '剧情短片', icon: Clapperboard, action: '开始制作短片',
    placeholder: '例：末班车上，一个女孩发现车窗倒映着明天的自己。',
    help: '进入单集制作，可确认画幅、画风和目标时长。',
  },
  agent: {
    label: 'Agent', icon: Sparkles, action: '交给 Agent',
    placeholder: '例：围绕一封寄错的信，写一个有反转的温情故事。',
    help: '由策划、编剧和审阅协作，生成一份可编辑的剧本草稿。',
  },
  image: {
    label: '图片生成', icon: Image, action: '准备图片生成',
    placeholder: '例：雨夜的街角书店，暖色橱窗，横向街景，手绘质感。',
    help: '根据描述准备图片任务，在生成页确认模型和用量。',
  },
  video: {
    label: '视频生成', icon: Video, action: '准备视频生成',
    placeholder: '例：镜头穿过雨雾缓慢推近，书店的灯逐盏亮起来。',
    help: '根据描述准备视频任务，在生成页确认模型和用量。',
  },
} as const

const mode = computed({
  get: () => draft.value.mode,
  set: (value: HomePromptDraft['mode']) => {
    pickerOpen.value = false
    draft.value = { ...draft.value, mode: value }
  },
})
const prompt = computed({
  get: () => draft.value.text,
  set: (value: string) => { draft.value = { ...draft.value, text: value } },
})
const active = computed(() => modes[mode.value])
const fromScript = computed(() => mode.value === 'short-film' && draft.value.filmSource === 'import')
const isWriting = computed(() => mode.value === 'agent' || mode.value === 'short-film' && !fromScript.value)
const limit = computed(() => {
  if (fromScript.value) return scriptImportTextLimit
  return mode.value === 'image' || mode.value === 'video' ? mediaStarterPromptLimit : scriptDraftInputLimit
})
const overLimit = computed(() => prompt.value.length > limit.value)
const canSubmit = computed(() => !props.busy && Boolean(prompt.value.trim()) && !overLimit.value)
const promptHelp = computed(() => {
  if (fromScript.value) return '进入需求确认，导入时保留剧本原文。'
  if (mode.value === 'short-film' && props.textModel) return '先用配置的文本模型整理需求，确认后再生成剧本。'
  return active.value.help
})

function selectReference(reference?: File) {
  draft.value = { ...draft.value, reference }
}

function chooseSource(filmSource: HomePromptDraft['filmSource']) {
  draft.value = { ...draft.value, filmSource }
}

function submit() {
  if (canSubmit.value) emit('submit')
}

function submitWithKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !(event.ctrlKey || event.metaKey)) return
  event.preventDefault()
  submit()
}

async function togglePicker() {
  pickerOpen.value = !pickerOpen.value
  if (!pickerOpen.value) return
  await nextTick()
  picker.value?.querySelector('button')?.focus()
}

function dismissPicker(event: KeyboardEvent) {
  if (!pickerOpen.value) return
  event.stopPropagation()
  pickerOpen.value = false
  pickerToggle.value?.focus()
}

async function usePreset(seed: string) {
  prompt.value = prompt.value.trim() ? `${prompt.value}\n\n${seed}` : seed
  pickerOpen.value = false
  await nextTick()
  editor.value?.focus({ preventScroll: true })
  editor.value?.setSelectionRange(prompt.value.length, prompt.value.length)
}
</script>

<template>
  <form class="prompt-sheet" :aria-busy="busy" @submit.prevent="submit" @keydown.esc="dismissPicker">
    <label :for="instructionsId" class="prompt-label">创作指令</label>
    <textarea :id="instructionsId" ref="editor" v-model="prompt" class="prompt-input" rows="5" :disabled="busy"
      :placeholder="fromScript ? '粘贴完整的单集剧本，保留原有台词和换行。' : active.placeholder"
      :aria-describedby="helpId" :aria-invalid="overLimit || undefined" @keydown.enter="submitWithKey" />

    <div class="prompt-tools">
      <div class="prompt-actions">
        <div class="mode-select">
          <component :is="active.icon" :size="17" aria-hidden="true" />
          <select v-model="mode" aria-label="创作模式" :disabled="busy">
            <option v-for="(item, value) in modes" :key="value" :value="value">{{ item.label }}</option>
          </select>
          <ChevronDown :size="14" aria-hidden="true" />
        </div>
        <div v-if="mode === 'short-film'" class="source-options" role="group" aria-label="短片输入方式">
          <button type="button" :aria-pressed="!fromScript" :disabled="busy" @click="chooseSource('idea')">一句话创意</button>
          <button type="button" :aria-pressed="fromScript" :disabled="busy" @click="chooseSource('import')">粘贴短片剧本</button>
        </div>
        <button v-if="mode === 'agent'" ref="picker-toggle" class="button secondary prompt-skill" type="button" :disabled="busy"
          :aria-expanded="pickerOpen" :aria-controls="pickerId" @click="togglePicker">
          <Puzzle :size="15" aria-hidden="true" /> 使用模板
        </button>
      </div>
      <button class="button primary prompt-submit" type="submit" :disabled="!canSubmit" aria-keyshortcuts="Control+Enter Meta+Enter">
        {{ busy ? '正在准备…' : active.action }} <ArrowUpRight :size="17" aria-hidden="true" />
      </button>
    </div>
    <FilmReferenceInput v-if="mode === 'short-film'" class="prompt-reference" :disabled="busy"
      :filename="draft.reference?.name" @select="selectReference" @remove="selectReference()" />
    <div v-if="mode === 'agent'" v-show="pickerOpen" :id="pickerId" ref="picker" class="preset-picker" role="group" aria-label="可用创作模板">
      <button v-for="preset in skillPresets" :key="preset.title" type="button" class="button secondary preset-option"
        :disabled="busy" :aria-label="`使用${preset.title}模板`" @click="usePreset(preset.seed)">
        <component :is="preset.icon" :size="16" aria-hidden="true" /> {{ preset.title }}
      </button>
      <button type="button" class="breadcrumb preset-library" :disabled="busy" @click="emit('skills')">
        浏览完整模板 <ArrowUpRight :size="14" aria-hidden="true" />
      </button>
    </div>
    <div class="prompt-meta">
      <p :id="helpId" :class="{ 'prompt-overflow': overLimit }" :role="overLimit ? 'status' : undefined">
        {{ overLimit ? `当前模式最多支持 ${limit} 个字符，请缩短内容。` : promptHelp }}
      </p>
      <span class="prompt-count" aria-hidden="true">{{ prompt.length }} / {{ limit }}</span>
    </div>
    <div v-if="isWriting" class="prompt-model">
      <span>{{ textModel ? `编剧模型：${textModel}` : '编剧方式：本地模板' }}</span>
      <button v-if="modelSettings" class="breadcrumb" type="button" :disabled="busy" @click="emit('settings')">模型设置</button>
    </div>
  </form>
</template>

<style scoped>
.prompt-model { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 5px; color: #d2c0ef; font-size: 13px; }
.prompt-model span { overflow-wrap: anywhere; }
.prompt-reference { margin-top: 12px; }
.prompt-sheet {
  min-width: 0;
  padding: clamp(16px, 2.5vw, 26px);
  border: 1px solid #48405f;
  border-top: 2px solid #a68ce8;
  border-radius: 13px;
  background: #201b2b;
}
.prompt-label { width: fit-content; margin-bottom: 9px; color: #e5d9fa; font-weight: 700; }
.prompt-input { min-height: 158px; display: block; background: #14111d; border-color: #4c405f; line-height: 1.7; }
.prompt-input::placeholder { color: #9d91ad; }
.prompt-tools { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-top: 15px; }
.prompt-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.mode-select { position: relative; display: grid; grid-template-columns: auto; max-width: 100%; align-items: center; color: #ded1fa; }
.mode-select select { min-height: 39px; appearance: none; padding: 7px 32px; color: inherit; border-color: #62517c; background: #302641; font-weight: 650; cursor: pointer; }
.mode-select svg { position: absolute; inset-inline-start: 10px; pointer-events: none; }
.mode-select svg:last-child { inset-inline: auto 10px; }
.source-options { display: flex; flex-wrap: wrap; gap: 3px; padding: 2px; border: 1px solid #4a3e5a; border-radius: 8px; }
.source-options button { min-height: 33px; padding: 5px 7px; border: 1px solid transparent; border-radius: 5px; background: transparent; color: #c5b8d6; cursor: pointer; }
.source-options button[aria-pressed='true'] { border-color: #5f4e77; background: #392b4d; color: #f2e9ff; }
.prompt-skill { color: #e4d9ed; background: #2b2336; border-color: #4c405d; }
.prompt-skill[aria-expanded='true'] { background: #392b4d; border-color: #776198; }
.prompt-submit { margin-inline-start: auto; }
.preset-picker { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin-top: 12px; padding: 10px; border: 1px solid #4a3e5a; border-radius: 8px; background: #17131f; }
.preset-option { min-height: 35px; padding: 6px 9px; border-color: #463951; background: #251e31; color: #e8def4; font-size: 13px; }
.preset-option svg { color: #c7aceb; }
.preset-library { margin-inline-start: auto; }
.prompt-meta { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-top: 12px; color: #b9adc9; font-size: 12px; line-height: 1.5; }
.prompt-meta p { margin: 0; }
.prompt-meta .prompt-overflow { color: #ffbdce; }
.prompt-count { flex: none; font-variant-numeric: tabular-nums; }
@media (max-width: 460px) {
  .prompt-label { font-size: 13px; }
  .prompt-input { min-height: 125px; }
  .prompt-actions { width: 100%; }
  .prompt-submit { flex: 1 1 100%; }
}
</style>
