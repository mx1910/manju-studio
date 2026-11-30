<script setup lang="ts">
import { Archive, ArrowRight, FileText, Film, Lightbulb, Plus, RotateCcw, Search, Upload } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, reactive, shallowRef, useTemplateRef } from 'vue'
import type { DramaSeriesSummary, ProjectSummary, SeriesCreateInput } from '../../../shared/domain'
import { scriptDraftInputLimit, scriptImportByteLimit, scriptImportTextLimit, seriesEpisodeCount, shortFilmDuration, shortFilmStyleLimit } from '../../../shared/domain'
import { ApiError, api } from '../../api'

const props = defineProps<{ items: DramaSeriesSummary[]; archived: DramaSeriesSummary[]; singleFilms: ProjectSummary[]; busy: boolean }>()
const emit = defineEmits<{
  create: [input: SeriesCreateInput]
  open: [id: string]
  openSingle: [id: string]
  archive: [id: string, archived: boolean]
}>()

const styles = ['电影感 · 漫剧', '国风水墨', '手绘动画', '日系动漫', '复古胶片', '写实电影']
const counts = Array.from({ length: seriesEpisodeCount.max - seriesEpisodeCount.min + 1 }, (_, index) => index + seriesEpisodeCount.min)
const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
const draft = reactive({
  sourceMode: 'idea' as SeriesCreateInput['sourceMode'],
  sourceText: '',
  title: '',
  aspect: '9:16' as SeriesCreateInput['aspect'],
  durationSeconds: shortFilmDuration.default as number | '',
  episodeCount: seriesEpisodeCount.default as number,
  style: styles[0],
  customStyle: '',
})
const showForm = shallowRef(false)
const showArchived = shallowRef(false)
const query = shallowRef('')
const fileName = shallowRef('')
const fileError = shallowRef('')
const importing = shallowRef(false)
const titleInput = useTemplateRef<HTMLInputElement>('title-input')
const createButton = useTemplateRef<HTMLButtonElement>('create-button')
let upload: AbortController | undefined
let pendingCreate: { signature: string; requestId: string } | undefined

const modeIsScript = computed(() => draft.sourceMode === 'import')
const textLimit = computed(() => modeIsScript.value ? scriptImportTextLimit : scriptDraftInputLimit)
const overLimit = computed(() => draft.sourceText.length > textLimit.value)
const visualStyle = computed(() => draft.style === 'custom' ? draft.customStyle.trim() : draft.style)
const canCreate = computed(() => !props.busy && !importing.value && !overLimit.value && Boolean(draft.sourceText.trim())
  && Boolean(visualStyle.value) && visualStyle.value.length <= shortFilmStyleLimit
  && typeof draft.durationSeconds === 'number' && Number.isInteger(draft.durationSeconds)
  && draft.durationSeconds >= shortFilmDuration.min && draft.durationSeconds <= shortFilmDuration.max)
const series = computed(() => {
  const list = showArchived.value ? props.archived : props.items
  const text = query.value.trim().normalize('NFKC').toLocaleLowerCase('zh-CN')
  return text ? list.filter(item => item.title.normalize('NFKC').toLocaleLowerCase('zh-CN').includes(text)) : list
})

async function toggleForm() {
  showForm.value = !showForm.value
  if (!showForm.value) upload?.abort()
  await nextTick()
  if (showForm.value) titleInput.value?.focus()
  else createButton.value?.focus()
}

function submit() {
  if (!canCreate.value || typeof draft.durationSeconds !== 'number') return
  const firstLine = draft.sourceText.trim().split(/\r\n|\r|\n/u, 1)[0].trim()
  const fallbackTitle = firstLine.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trim()
  const input: Omit<SeriesCreateInput, 'requestId'> = {
    title: draft.title.trim() || fallbackTitle,
    sourceMode: draft.sourceMode,
    sourceText: modeIsScript.value ? draft.sourceText : draft.sourceText.trim(),
    aspect: draft.aspect,
    episodeCount: draft.episodeCount,
    durationSeconds: draft.durationSeconds,
    visualStyle: visualStyle.value,
  }
  const signature = JSON.stringify(input)
  if (pendingCreate?.signature !== signature) pendingCreate = { signature, requestId: crypto.randomUUID() }
  emit('create', { ...input, requestId: pendingCreate.requestId })
}

async function importDraft(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const file = input.files?.item(0)
  input.value = ''
  if (!file || props.busy || importing.value) return
  fileError.value = ''
  if (!/\.(?:txt|docx)$/iu.test(file.name) || file.name.length > 255) {
    fileError.value = '请选择文件名不超过 255 字的 TXT 或 DOCX 剧本。'
    return
  }
  if (!file.size || file.size > scriptImportByteLimit) {
    fileError.value = '请选择 2 MiB 以内的非空剧本。'
    return
  }
  const controller = new AbortController()
  upload = controller
  importing.value = true
  try {
    const result = await api<{ text: string }>(`/series/import?filename=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    })
    if (!controller.signal.aborted) {
      draft.sourceText = result.text
      fileName.value = file.name
    }
  } catch (error) {
    if (!controller.signal.aborted) fileError.value = error instanceof ApiError ? error.message : '暂时无法读取剧本，请重试。'
  } finally {
    if (upload === controller) {
      upload = undefined
      importing.value = false
    }
  }
}

onBeforeUnmount(() => upload?.abort())
</script>

<template>
  <div class="series-library">
    <header class="library-heading">
      <div>
        <h1>剧情短剧</h1>
        <p class="muted">建一部短剧，确认总纲后管理共享资产和各集制作。</p>
      </div>
      <button ref="create-button" class="button primary" type="button" :aria-expanded="showForm" :disabled="busy"
        @click="toggleForm">
        <Plus v-if="!showForm" :size="17" aria-hidden="true" />
        {{ showForm ? '收起新建表单' : '新建短剧' }}
      </button>
    </header>

    <form v-if="showForm" class="series-builder" aria-label="新建短剧" @submit.prevent="submit">
      <fieldset :disabled="busy || importing">
        <div class="series-draft">
          <label>短剧名称
            <input ref="title-input" v-model="draft.title" placeholder="留空时用原文首行命名" maxlength="120" />
          </label>
          <div class="source-mode" role="group" aria-label="短剧来源">
            <button type="button" :aria-pressed="!modeIsScript" @click="draft.sourceMode = 'idea'"><Lightbulb :size="16" aria-hidden="true" /> 故事创意</button>
            <button type="button" :aria-pressed="modeIsScript" @click="draft.sourceMode = 'import'"><FileText :size="16" aria-hidden="true" /> 粘贴或上传剧本</button>
          </div>
          <label>{{ modeIsScript ? '剧本原文' : '故事创意' }}
            <textarea v-model="draft.sourceText" rows="7" required :aria-invalid="overLimit || undefined"
              :placeholder="modeIsScript ? '粘贴整部短剧的剧本。用「第 1 集」「第 2 集」标出分集边界，可自动识别。' : '例：一个修表匠发现，每修好一块旧表，就会听见失主隐藏的一段记忆。'" />
          </label>
          <p v-if="overLimit" class="feedback error" role="alert">当前输入最多 {{ textLimit }} 字，请缩短内容。</p>
          <template v-if="modeIsScript">
            <label class="file-choice"><span><Upload :size="16" aria-hidden="true" /> 上传 TXT 或 DOCX</span>
              <input type="file" accept=".txt,.docx" @change="importDraft" />
            </label>
            <span v-if="importing || fileName" role="status" class="muted">{{ importing ? '正在读取剧本…' : `已读取 ${fileName}` }}</span>
            <p v-if="fileError" class="feedback error" role="alert">{{ fileError }}</p>
          </template>
        </div>

        <div class="series-settings">
          <h2>制作规格</h2>
          <label>分集数量
            <select v-model.number="draft.episodeCount">
              <option v-for="count in counts" :key="count" :value="count">{{ count }} 集</option>
            </select>
          </label>
          <label>画幅
            <select v-model="draft.aspect">
              <option value="9:16">竖屏 9:16</option>
              <option value="16:9">横屏 16:9</option>
              <option value="1:1">方形 1:1</option>
            </select>
          </label>
          <label>画风
            <select v-model="draft.style">
              <option v-for="style in styles" :key="style">{{ style }}</option>
              <option value="custom">自定义画风</option>
            </select>
          </label>
          <label v-if="draft.style === 'custom'">自定义画风
            <input v-model="draft.customStyle" required :maxlength="shortFilmStyleLimit" placeholder="输入视觉风格" />
          </label>
          <label>单集目标时长（秒）
            <input v-model.number="draft.durationSeconds" type="number" required
              :min="shortFilmDuration.min" :max="shortFilmDuration.max" step="1" />
          </label>
        </div>
      </fieldset>
      <div class="builder-footer">
        <p class="muted">{{ modeIsScript ? '先检查分集原文和总纲，再开始制作。' : '初稿可以修改，确认后才正式建立分集。' }}</p>
        <button class="button primary" type="submit" :disabled="!canCreate">
          {{ busy ? '正在创建…' : modeIsScript ? '整理剧本与分集' : '生成短剧总纲' }} <ArrowRight :size="16" aria-hidden="true" />
        </button>
      </div>
    </form>

    <section class="series-list" aria-labelledby="series-list-title">
      <div class="list-heading">
        <h2 id="series-list-title">我的短剧</h2>
        <div class="library-tools">
          <div class="series-filter" role="group" aria-label="短剧状态">
            <button type="button" :aria-pressed="!showArchived" @click="showArchived = false">创作中</button>
            <button type="button" :aria-pressed="showArchived" @click="showArchived = true">已归档</button>
          </div>
          <label class="series-search"><Search :size="16" aria-hidden="true" />
            <input v-model="query" type="search" aria-label="搜索短剧" placeholder="搜索短剧" maxlength="120" />
          </label>
        </div>
      </div>

      <ul v-if="series.length" class="series-items">
        <li v-for="item in series" :key="item.id" class="series-item">
          <div class="episode-count"><strong>{{ item.episodeCount }}</strong> 集</div>
          <div class="series-info">
            <strong>{{ item.title }}</strong>
            <small>{{ item.aspect }} · {{ item.visualStyle }} · {{ date.format(new Date(item.updatedAt)) }}</small>
          </div>
          <span class="production-state">{{ item.confirmedAt ? '分集制作' : '总纲待确认' }}</span>
          <div class="row-actions">
            <button class="button secondary" type="button" :aria-label="`打开${item.title}`" :disabled="busy"
              @click="emit('open', item.id)">打开 <ArrowRight :size="15" aria-hidden="true" /></button>
            <button class="icon-button archive-action" type="button" :aria-label="`${showArchived ? '恢复' : '归档'}${item.title}`"
              :title="showArchived ? '恢复短剧' : '归档短剧'" :disabled="busy" @click="emit('archive', item.id, !showArchived)">
              <RotateCcw v-if="showArchived" :size="18" aria-hidden="true" />
              <Archive v-else :size="18" aria-hidden="true" />
            </button>
          </div>
        </li>
      </ul>
      <p v-else class="empty-series muted">{{ query.trim() ? '没有匹配的短剧。' : showArchived ? '这里还没有已归档的短剧。' : '创建一部短剧后可在这里继续制作。' }}</p>
    </section>

    <details v-if="singleFilms.length" class="legacy-films">
      <summary>已有单集短片（{{ singleFilms.length }}）</summary>
      <ul>
        <li v-for="item in singleFilms" :key="item.id">
          <button class="legacy-entry" type="button" :disabled="busy" @click="emit('openSingle', item.id)">
            <Film :size="16" aria-hidden="true" /><span>{{ item.title }}</span><ArrowRight :size="15" aria-hidden="true" />
          </button>
        </li>
      </ul>
    </details>
  </div>
</template>

<style scoped>
.series-library { width: min(100%, 1110px); margin-inline: auto; }
.library-heading, .list-heading, .library-tools, .builder-footer, .row-actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.library-heading { padding-block: 10px 22px; }
.library-heading h1 { margin: 0; color: #f0e7fc; font-family: 'Noto Serif CJK SC', 'Songti SC', SimSun, serif; font-size: clamp(33px, 5vw, 57px); }
.library-heading p { margin: 9px 0 0; line-height: 1.55; }
.series-builder { border: 1px solid #48405f; border-top: 2px solid #a68ce8; border-radius: 13px; background: #1c1826; }
.series-builder fieldset { min-width: 0; padding: clamp(13px, 2.4vw, 24px); border: 0; margin: 0; display: grid; grid-template-columns: minmax(0, 2.2fr) minmax(185px, 1fr); gap: clamp(15px, 3vw, 28px); }
.series-draft, .series-settings { min-width: 0; display: grid; align-content: start; gap: 13px; }
.series-settings { border-left: 1px solid #393045; padding-left: clamp(15px, 3vw, 28px); }
.series-settings h2, .list-heading h2 { margin: 0; font-size: 18px; }
.source-mode, .series-filter { display: flex; flex-wrap: wrap; gap: 7px; }
.source-mode button, .series-filter button { display: inline-flex; gap: 6px; align-items: center; border: 1px solid #3e374a; border-radius: 8px; padding: 8px 10px; color: var(--muted); background: transparent; cursor: pointer; }
.source-mode button[aria-pressed='true'], .series-filter button[aria-pressed='true'] { color: var(--ink); background: #372c4e; border-color: #675688; }
.series-draft textarea { min-height: 150px; }
.file-choice { display: grid; gap: 6px; }
.file-choice > span { display: inline-flex; align-items: center; gap: 6px; }
.file-choice input::file-selector-button { border: 0; border-radius: 4px; color: var(--ink); background: #372c4e; margin-inline-end: 8px; padding: 4px 7px; cursor: pointer; }
.builder-footer { padding: 12px clamp(13px, 2.4vw, 24px); border-top: 1px solid #393045; }
.builder-footer p { margin: 0; }
.series-list { margin-top: 26px; }
.series-filter button, .series-search input { min-height: 38px; }
.series-search { position: relative; }
.series-search svg { position: absolute; inset-inline-start: 11px; inset-block-start: 11px; color: var(--muted); pointer-events: none; }
.series-search input { width: min(220px, 70vw); padding: 8px 8px 8px 34px; }
.series-items, .legacy-films ul { display: grid; gap: 8px; list-style: none; margin-block: 12px 0; padding: 0; }
.series-item { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 13px; min-width: 0; border: 1px solid var(--line); border-radius: 9px; background: var(--panel); padding: 9px 12px; }
.series-item:hover, .legacy-entry:hover:not(:disabled) { border-color: #675688; }
.episode-count { min-width: 53px; padding: 8px 5px; border-inline-start: 2px solid var(--accent); background: #262036; color: #dfd4f6; text-align: center; }
.episode-count strong { font-size: 19px; font-variant-numeric: tabular-nums; }
.series-info { display: grid; gap: 4px; min-width: 0; }
.series-info strong, .legacy-entry span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.series-info small, .production-state { color: var(--muted); }
.series-info small { overflow-wrap: anywhere; }
.archive-action { width: 36px; height: 38px; }
.empty-series { padding: 13px; border-block: 1px solid var(--line); }
.legacy-films { margin-top: 22px; color: var(--muted); }
.legacy-films summary { cursor: pointer; }
.legacy-entry { width: 100%; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; border: 1px solid var(--line); border-radius: 8px; padding: 9px; text-align: left; color: var(--ink); background: var(--panel); cursor: pointer; }
@media (max-width: 720px) {
  .series-builder fieldset { grid-template-columns: minmax(0, 1fr); }
  .series-settings { border-left: 0; border-top: 1px solid #393045; padding: 13px 0 0; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .series-settings h2 { grid-column: 1 / -1; }
  .series-item { grid-template-columns: auto minmax(0, 1fr) auto; gap: 8px; }
  .production-state { grid-column: 2; }
  .row-actions { grid-column: 3; grid-row: 1 / span 2; }
}
@media (max-width: 425px) { .row-actions { justify-content: end; } }
</style>
