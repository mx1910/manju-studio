<script setup lang="ts">
import { computed, reactive, shallowRef, watch } from 'vue'
import { Check, Clapperboard, Download, FileText, GitBranch, ListChecks, LockKeyhole, Pencil, Sparkles, Upload } from '@lucide/vue'
import ScriptReviewPanel from './ScriptReviewPanel.vue'
import type { TextProvider } from '../useWorkspace'
import { outlineDuration } from '../../shared/domain'
import type { AddScriptInput, Project, ScriptKind, ScriptMode, ScriptSegment } from '../../shared/domain'

const props = defineProps<{ project: Project; busy: boolean; textProvider: TextProvider }>()
const emit = defineEmits<{
  addScript: [input: AddScriptInput]
  resumeScript: [mode: Exclude<ScriptMode, 'import'>]
  importFile: [file: File]
  addVersion: [input: { text: string; baseVersionId: string }]
  approve: [versionId: string]
  analyze: [versionId: string]
  suggest: [versionId: string]
  decideSuggestion: [input: { versionId: string; suggestionId: string; decision: 'accepted' | 'rejected' }]
  createShots: []
}>()

const modes: Record<ScriptMode, { name: string; label: string; placeholder: string }> = {
  idea: { name: '一句话创作', label: '故事创意', placeholder: '例如：一名修表匠每修好一只遗失的表，就能看见主人忘记的一段记忆。' },
  outline: { name: '故事大纲', label: '故事大纲', placeholder: '输入人物、故事设定和主要情节。也可以写下你希望保留的结局。' },
  import: { name: '完整剧本', label: '剧本原文', placeholder: '场一 北门书店\n林遥：这封信是昨天送来的吗？\n店员：十年前。' },
}
const kinds: Record<ScriptKind, string> = {
  parsed: '原稿解析',
  template: '本地草稿',
  generated: 'DeepSeek 草稿',
  edited: '导演修订',
}
const segmentLabels: Record<ScriptSegment['kind'], string> = {
  action: '动作',
  dialogue: '对白',
  narration: '旁白',
}

const mode = shallowRef<ScriptMode>('idea')
const canUseDeepSeek = computed(() => mode.value !== 'import' && props.textProvider === 'deepseek')
const inputs = reactive<Record<ScriptMode, string>>({ idea: '', outline: '', import: '' })
const durationSeconds = shallowRef<number | ''>(outlineDuration.default)
const text = computed({
  get: () => inputs[mode.value],
  set: (value: string) => { inputs[mode.value] = value },
})
const selectedId = shallowRef('')
const editingId = shallowRef('')
const editText = shallowRef('')
const upload = shallowRef<HTMLInputElement | null>(null)
const versions = computed(() => [...props.project.versions].sort((a, b) => a.createdAt.localeCompare(b.createdAt)))
const latest = computed(() => versions.value.at(-1))
const selected = computed(() => versions.value.find(version => version.id === selectedId.value) ?? latest.value)
const versionNumber = computed(() => versions.value.findIndex(version => version.id === selected.value?.id) + 1)
const sourceTitle = computed(() => {
  const source = props.project.source
  if (!source) return '原始输入'
  return source.filename || (source.mode === 'import' ? '原始剧本' : modes[source.mode].label)
})
const pendingMode = computed(() => {
  const sourceMode = props.project.source?.mode
  if (!props.project.versions.length && (sourceMode === 'idea' || sourceMode === 'outline')) return sourceMode
})
const existingShots = computed(() => props.project.shots.filter(shot => shot.scriptVersionId === selected.value?.id).length)
const selectedIsApproved = computed(() => selected.value?.id === props.project.approvedScriptId)
const analysisReady = computed(() => Boolean(selected.value?.scenes.length
  && selected.value.scenes.every(scene => scene.segments !== undefined)))
const canSaveEdit = computed(() => Boolean(editText.value.trim()) && editText.value !== selected.value?.text)

watch(() => props.project.id, () => {
  mode.value = 'idea'
  Object.assign(inputs, { idea: '', outline: '', import: '' })
  durationSeconds.value = outlineDuration.default
  selectedId.value = ''
  editingId.value = ''
})

watch(() => latest.value?.id, (id) => {
  if (id) selectedId.value = id
  editingId.value = ''
})

function submitSource(event: SubmitEvent) {
  if (props.busy || !text.value.trim()) return
  const input: AddScriptInput = { mode: mode.value, text: text.value }
  if (input.mode === 'outline') {
    const duration = durationSeconds.value
    if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < outlineDuration.min || duration > outlineDuration.max) return
    input.durationSeconds = duration
  }
  if (canUseDeepSeek.value && event.submitter instanceof HTMLButtonElement && event.submitter.value === 'deepseek') {
    input.textModel = 'deepseek'
  }
  emit('addScript', input)
}

function chooseFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const file = input.files?.item(0)
  if (file && !props.busy) emit('importFile', file)
  input.value = ''
}

function chooseVersion(id: string) {
  selectedId.value = id
  editingId.value = ''
}

function startEdit() {
  if (!selected.value) return
  editingId.value = selected.value.id
  editText.value = selected.value.text
}

function saveEdit() {
  if (!props.busy && editingId.value && canSaveEdit.value) {
    emit('addVersion', { baseVersionId: editingId.value, text: editText.value })
  }
}
</script>

<template>
  <section v-if="!project.source" class="studio-panel script-entry" aria-label="剧本创作入口">
    <div class="panel-icon"><FileText :size="22" /></div>
    <h2>从哪开始？</h2>
    <div class="mode-picker" role="group" aria-label="剧本创作方式">
      <button
        v-for="(option, key) in modes"
        :key="key"
        type="button"
        class="mode-button"
        :aria-pressed="mode === key"
        :disabled="busy"
        @click="mode = key"
      >{{ option.name }}</button>
    </div>

    <form class="source-form" @submit.prevent="submitSource">
      <label for="script-source">{{ modes[mode].label }}</label>
      <textarea id="script-source" v-model="text" rows="8" :maxlength="mode === 'import' ? 80000 : 8000" :placeholder="modes[mode].placeholder" required :disabled="busy" />
      <div v-if="mode === 'outline'" class="outline-duration">
        <label for="outline-duration">目标时长（秒）</label>
        <input id="outline-duration" v-model.number="durationSeconds" type="number" :min="outlineDuration.min" :max="outlineDuration.max" step="1" required :disabled="busy" />
      </div>
      <div class="entry-foot">
        <p class="muted entry-hint">
          <template v-if="mode === 'import'">保留原文，按场次提取分镜依据。</template>
          <template v-else-if="mode === 'idea'">在本地策划故事、编写剧本并审阅草案，目标时长约 60 秒。</template>
          <template v-else>按目标时长在本地扩写，保留原大纲供核对。</template>
        </p>
        <div class="actions">
          <template v-if="mode === 'import'">
            <input ref="upload" type="file" accept=".txt,.docx,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden @change="chooseFile" />
            <button class="button secondary" type="button" :disabled="busy" @click="upload?.click()"><Upload :size="17" /> 上传 TXT / DOCX</button>
          </template>
          <button class="button primary" type="submit" :disabled="busy || !text.trim()">
            <FileText v-if="mode === 'import'" :size="17" /><Sparkles v-else :size="17" />
            {{ mode === 'import' ? '解析剧本' : '生成草稿' }}
          </button>
          <button v-if="canUseDeepSeek" class="button secondary" type="submit" name="textModel" value="deepseek"
            aria-describedby="deepseek-draft-note" :disabled="busy || !text.trim()">
            <Sparkles :size="17" aria-hidden="true" /> 用 DeepSeek 生成
          </button>
        </div>
      </div>
      <p v-if="canUseDeepSeek" id="deepseek-draft-note" class="muted entry-hint">选择 DeepSeek 生成会发送本次输入，并使用已配置密钥的额度。</p>
    </form>
  </section>

  <section v-else-if="pendingMode"
    class="studio-panel text-panel script-resume" aria-labelledby="saved-source-title" :aria-busy="busy">
    <div class="panel-heading">
      <h2 id="saved-source-title"><LockKeyhole :size="17" aria-hidden="true" /> {{ pendingMode === 'outline' ? '大纲已保存' : '创意已保存' }}</h2>
      <span class="status status-neutral">草案待完成</span>
    </div>
    <pre class="script-text">{{ project.source.text }}</pre>
    <div class="actions">
      <button class="button primary" type="button" :disabled="busy" @click="emit('resumeScript', pendingMode)">
        <Sparkles :size="17" aria-hidden="true" /> {{ pendingMode === 'outline' ? '继续扩写大纲' : '继续生成草案' }}
      </button>
    </div>
  </section>

  <div v-else class="script-workspace">
    <section class="studio-panel versions-panel" aria-label="剧本版本">
      <div class="panel-heading">
        <h2><GitBranch :size="18" /> 剧本版本</h2>
        <div class="actions">
          <span v-if="existingShots" class="muted">已建立 {{ existingShots }} 个镜头</span>
          <button v-else class="button primary" type="button" :disabled="busy || !selectedIsApproved" @click="emit('createShots')">
            <Clapperboard :size="17" /> 生成初始分镜
          </button>
        </div>
      </div>
      <div v-if="versions.length" class="mode-picker" role="group" aria-label="选择剧本版本">
        <button
          v-for="(version, index) in versions"
          :key="version.id"
          type="button"
          class="mode-button"
          :aria-pressed="selected?.id === version.id"
          @click="chooseVersion(version.id)"
        >
          V{{ index + 1 }} · {{ kinds[version.kind] }}
          <Check v-if="project.approvedScriptId === version.id" :size="15" aria-label="正式版本" />
        </button>
      </div>
    </section>

    <div class="script-columns">
      <section class="studio-panel text-panel">
        <div class="panel-heading">
          <h2><LockKeyhole :size="17" /> {{ sourceTitle }}</h2>
          <span class="status status-neutral">原文已保留</span>
        </div>
        <pre class="script-text">{{ project.source.text }}</pre>
        <div v-if="project.source.file" class="actions">
          <a class="button secondary download-source" :href="`/api/projects/${project.id}/script/original`" download>
            <Download :size="16" aria-hidden="true" /> 下载原文件
          </a>
        </div>
      </section>

      <section v-if="selected" class="studio-panel text-panel">
        <div class="panel-heading">
          <h2><FileText :size="17" /> V{{ versionNumber }} {{ kinds[selected.kind] }}</h2>
          <span class="status" :class="{ 'status-neutral': !selectedIsApproved }">{{ selectedIsApproved ? '正式剧本' : '未采用' }}</span>
        </div>
        <form v-if="editingId === selected.id" class="edit-form" @submit.prevent="saveEdit">
          <label for="script-revision">修订后的剧本</label>
          <textarea id="script-revision" v-model="editText" rows="10" maxlength="80000" :disabled="busy" required />
          <div class="actions">
            <button class="button secondary" type="button" :disabled="busy" @click="editingId = ''">取消</button>
            <button class="button primary" type="submit" :disabled="busy || !canSaveEdit">保存新版本</button>
          </div>
        </form>
        <template v-else>
          <pre class="script-text">{{ selected.text }}</pre>
          <div class="actions">
            <button class="button secondary" type="button" :disabled="busy" @click="startEdit"><Pencil :size="16" /> 编辑为新版本</button>
            <button v-if="!selectedIsApproved" class="button primary" type="button" :disabled="busy" @click="emit('approve', selected.id)">
              <Check :size="17" /> 批准剧本
            </button>
          </div>
        </template>
      </section>
    </div>

    <ScriptReviewPanel v-if="selected" :key="selected.id" :version="selected" :versions="versions"
      :source-text="project.source.text" :busy="busy" @generate="emit('suggest', $event)"
      @decide="emit('decideSuggestion', $event)" @select-version="chooseVersion" />

    <section v-if="selected?.scenes.length" class="studio-panel">
      <div class="panel-heading">
        <h2><Clapperboard :size="18" /> {{ selected.kind === 'parsed' ? '场次与原文依据' : '场次与版本片段' }}</h2>
        <div class="actions">
          <span class="muted">{{ selected.scenes.length }} 个场次</span>
          <span class="status" :class="{ 'status-neutral': !analysisReady }" role="status">{{ analysisReady ? '已分析' : '待分析' }}</span>
          <button v-if="!analysisReady" type="button" class="button secondary" :disabled="busy" @click="emit('analyze', selected.id)">
            <ListChecks :size="17" aria-hidden="true" /> 分析场次
          </button>
        </div>
      </div>
      <div class="scene-list">
        <details v-for="scene in selected.scenes" :key="scene.id" class="scene">
          <summary>
            <span class="scene-title">{{ scene.title }}</span>
            <span v-if="scene.location && scene.location !== scene.title" class="muted">{{ scene.location }}</span>
          </summary>
          <p v-if="scene.characters.length" class="muted">出场人物 · {{ scene.characters.join('、') }}</p>
          <pre class="scene-text">{{ scene.text }}</pre>
          <div v-if="scene.segments !== undefined" class="scene-analysis">
            <ol v-if="scene.segments.length" class="segment-list" aria-label="结构化片段">
              <li v-for="segment in scene.segments" :key="segment.start" class="segment">
                <div class="segment-label">
                  <span>{{ segmentLabels[segment.kind] }}</span>
                  <span v-if="segment.speaker" class="segment-speaker">{{ segment.speaker }}</span>
                </div>
                <pre class="segment-text">{{ segment.text }}</pre>
              </li>
            </ol>
            <span v-else class="muted">该场没有识别到动作、对白或旁白。</span>
          </div>
        </details>
      </div>
    </section>
  </div>
</template>

<style scoped>
.script-workspace, .source-form, .edit-form, .scene-list { display: grid; gap: 16px; }
.studio-panel {
  min-width: 0;
  padding: 24px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
}
.script-entry, .script-resume { max-width: 930px; }
.studio-panel h2 { margin: 0; }
.script-entry h2 { margin: 14px 0 20px; }
.panel-icon {
  display: grid;
  place-items: center;
  width: 46px;
  height: 46px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.script-entry .mode-picker { margin-bottom: 22px; }
.versions-panel .mode-picker { margin-top: 16px; }
.mode-picker, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.actions { justify-content: flex-end; }
.mode-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  cursor: pointer;
}
.mode-button:hover { color: var(--ink); }
.mode-button[aria-pressed='true'] {
  border-color: color-mix(in srgb, var(--accent) 52%, var(--line));
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.source-form, .edit-form { gap: 8px; }
.source-form textarea, .edit-form textarea { width: 100%; resize: vertical; }
.outline-duration { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
.outline-duration input { width: 7rem; }
.entry-foot, .panel-heading { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
.entry-foot { margin-top: 6px; }
.entry-hint { margin: 0; font-size: 0.875rem; }
.panel-heading h2 { display: flex; align-items: center; gap: 9px; overflow-wrap: anywhere; }
.panel-heading h2 svg { flex-shrink: 0; color: var(--accent); }
.script-columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.text-panel { display: grid; gap: 14px; align-content: start; }
.download-source { text-decoration: none; }
.script-text, .scene-text { margin: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.67; }
.script-text {
  min-height: 130px;
  max-height: 520px;
  overflow: auto;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: color-mix(in srgb, var(--panel) 90%, black);
}
.status { color: #8cddb3; font-size: 0.8rem; }
.status-neutral { color: var(--muted); }
.scene-list { margin-top: 15px; gap: 9px; }
.scene { padding: 11px 14px; border: 1px solid var(--line); border-radius: 9px; }
.scene summary { cursor: pointer; }
.scene-title { margin-right: 8px; }
.scene-text { margin-top: 12px; }
.scene p { margin: 10px 0 0; }
.scene-analysis { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.segment-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.segment {
  display: grid;
  grid-template-columns: 90px minmax(0, 1fr);
  gap: 8px;
  align-items: start;
  padding: 7px 9px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--panel) 90%, black);
}
.segment-label { color: var(--accent); font-size: 0.86rem; overflow-wrap: anywhere; }
.segment-speaker { display: block; margin-top: 2px; color: var(--muted); }
.segment-text { margin: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; }
@media (max-width: 760px) {
  .script-columns { grid-template-columns: minmax(0, 1fr); }
  .studio-panel { padding: 16px; }
  .entry-foot .actions { justify-content: flex-start; }
}
@media (max-width: 470px) {
  .segment { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .segment-speaker { display: inline; margin-left: 8px; }
}
</style>
