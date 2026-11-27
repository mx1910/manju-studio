<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, shallowRef } from 'vue'
import type { GenerationJob, ImageEditRegion, ShotCandidate, ShotManifest } from '../../../shared/domain.js'
import { ApiError, api, json } from '../../api'

const props = defineProps<{ projectId: string; manifest: ShotManifest; candidate: ShotCandidate; busy: boolean }>()
const emit = defineEmits<{ close: []; resultReady: []; usageChanged: [] }>()

const assetId = shallowRef('')
const instruction = shallowRef('')
const region = reactive<ImageEditRegion>({ x: 25, y: 25, width: 50, height: 50 })
const submitting = shallowRef(false)
const polling = shallowRef(false)
const sourceLoaded = shallowRef(false)
const job = shallowRef<GenerationJob>()
const error = shallowRef('')
const lifetime = new AbortController()
let pending: { key: string; id: string } | undefined
let pollTimer: number | undefined
let remainingPolls = 0

const instructionLimit = 1000
const regionFields = [
  { key: 'x', label: '距左边 (%)', min: 0, max: 99 },
  { key: 'y', label: '距上边 (%)', min: 0, max: 99 },
  { key: 'width', label: '宽度 (%)', min: 1, max: 100 },
  { key: 'height', label: '高度 (%)', min: 1, max: 100 },
] as const
const jobStates: Record<GenerationJob['state'], string> = {
  queued: '排队中',
  running: '处理中',
  succeeded: '已完成',
  failed: '处理失败',
  uncertain: '等待核对',
  cancelled: '已取消',
}

const editableAssets = computed(() => {
  const allowed = new Set(props.manifest.generation?.scope.changeableAssetIds)
  return props.manifest.assets.filter(asset => allowed.has(asset.id))
})
const validSource = computed(() => props.manifest.projectId === props.projectId
  && props.manifest.id === props.candidate.manifestId && props.candidate.kind === 'image'
  && props.candidate.localPlaceholder === true && props.manifest.generation?.kind === 'image')
const description = computed(() => instruction.value.trim())
const validRegion = computed(() => regionFields.every(({ key, min, max }) => {
  const value = region[key]
  return Number.isInteger(value) && value >= min && value <= max
}) && region.x + region.width <= 100 && region.y + region.height <= 100)
const regionStyle = computed(() => ({
  left: `${region.x}%`, top: `${region.y}%`, width: `${region.width}%`, height: `${region.height}%`,
}))
const activeJob = computed(() => job.value?.state === 'queued' || job.value?.state === 'running')
const formBusy = computed(() => props.busy || submitting.value || activeJob.value)
const canSubmit = computed(() => validSource.value && !formBusy.value && sourceLoaded.value && validRegion.value
  && editableAssets.value.some(asset => asset.id === assetId.value)
  && description.value.length > 0 && description.value.length <= instructionLimit)
const projectPath = computed(() => `/projects/${encodeURIComponent(props.projectId)}`)
const sourceUrl = computed(() => `/api${projectPath.value}/media/${encodeURIComponent(props.candidate.mediaId)}`)
const resultUrl = computed(() => job.value?.imageResult
  && `/api${projectPath.value}/media/${encodeURIComponent(job.value.imageResult.mediaId)}`)

function ownsJob(result: GenerationJob) {
  return result.projectId === props.projectId && result.shotId === props.manifest.shot.id
    && result.manifestId === props.manifest.id && result.kind === 'image' && result.reservedUnits === 0
}

function setJob(result: GenerationJob) {
  if (!ownsJob(result)) throw new ApiError(409, '任务回执与当前图片候选不一致。')
  const previousMediaId = job.value?.imageResult?.mediaId
  const usageChanged = result.id !== job.value?.id || result.state !== job.value?.state
  job.value = result
  if (usageChanged) emit('usageChanged')
  if (result.state === 'succeeded' && result.imageResult && result.imageResult.mediaId !== previousMediaId) {
    emit('resultReady')
  }
}

function schedulePoll() {
  if (lifetime.signal.aborted || !activeJob.value) return
  if (remainingPolls <= 0) {
    error.value ||= '任务仍在处理，可刷新查看状态。'
    return
  }
  pollTimer = window.setTimeout(poll, 2000)
}

async function poll() {
  const tracked = job.value
  if (!tracked || !activeJob.value || polling.value || lifetime.signal.aborted) return
  clearTimeout(pollTimer)
  polling.value = true
  remainingPolls -= 1
  try {
    const result = await api<GenerationJob>(
      `${projectPath.value}/generation/jobs/${encodeURIComponent(tracked.id)}`,
      { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(12_000)]) },
    )
    if (lifetime.signal.aborted) return
    if (result.id !== tracked.id) throw new ApiError(409, '任务编号与当前记录不一致。')
    setJob(result)
    error.value = ''
  } catch (cause) {
    if (lifetime.signal.aborted) return
    error.value = cause instanceof ApiError ? cause.message : '暂时无法读取任务状态。'
    if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) remainingPolls = 0
  } finally {
    polling.value = false
    schedulePoll()
  }
}

function refreshTask() {
  remainingPolls = 60
  void poll()
}

async function pendingRequest(identity: string): Promise<{ key: string; id: string }> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  const key = `manju:region-edit:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`
  if (pending?.key === key) return pending
  let stored: string | null = null
  try { stored = sessionStorage.getItem(key) } catch { /* Storage may be disabled. */ }
  const id = stored && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(stored)
    ? stored : crypto.randomUUID()
  pending = { key, id }
  try { sessionStorage.setItem(key, id) } catch { /* The local request still supports retry. */ }
  return pending
}

async function submit() {
  if (!canSubmit.value) return
  const payload = {
    manifestId: props.manifest.id,
    manifestHash: props.manifest.hash,
    assetId: assetId.value,
    region: { ...region },
    instruction: description.value,
  }
  const candidateId = props.candidate.id
  const endpoint = `${projectPath.value}/shots/${encodeURIComponent(props.manifest.shot.id)}/candidates/${encodeURIComponent(candidateId)}/local-edit`
  const identity = JSON.stringify([endpoint, payload])

  submitting.value = true
  error.value = ''
  try {
    const attempt = await pendingRequest(identity)
    if (lifetime.signal.aborted) return
    const result = await api<GenerationJob>(endpoint, {
      ...json('POST', { ...payload, requestId: attempt.id }),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
    })
    if (lifetime.signal.aborted) return
    setJob(result)
    pending = undefined
    try { sessionStorage.removeItem(attempt.key) } catch { /* Storage may be disabled. */ }
    remainingPolls = 60
    schedulePoll()
  } catch (cause) {
    if (!lifetime.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '未收到任务回执，可用相同内容重试。'
  } finally {
    submitting.value = false
  }
}

onBeforeUnmount(() => {
  lifetime.abort()
  clearTimeout(pollTimer)
})
</script>

<template>
  <section class="region-editor" aria-label="候选局部修改" :aria-busy="submitting || polling">
    <header class="region-editor-header">
      <h3>候选局部修改</h3>
      <button type="button" class="button secondary" @click="emit('close')">关闭</button>
    </header>
    <p v-if="!validSource" class="muted">这个候选无法在当前清单中进行局部修改。</p>
    <p v-else-if="!editableAssets.length" class="muted">请先在镜头中允许资产局部修改，再生成新的候选。</p>
    <form v-else class="region-editor-form" @submit.prevent="submit">
      <div class="region-preview">
        <img :src="sourceUrl" alt="源候选图片" @load="sourceLoaded = true" @error="sourceLoaded = false">
        <span v-if="sourceLoaded && validRegion" class="region-outline" :style="regionStyle" aria-hidden="true" />
      </div>
      <fieldset class="region-fields" :disabled="formBusy">
        <label class="region-label">
          修改资产
          <select v-model="assetId" required>
            <option value="" disabled>选择允许修改的资产</option>
            <option v-for="asset in editableAssets" :key="asset.id" :value="asset.id">{{ asset.name }}</option>
          </select>
        </label>
        <div class="region-coordinates">
          <label v-for="field in regionFields" :key="field.key" class="region-label">
            {{ field.label }}
            <input v-model.number="region[field.key]" type="number" step="1" :min="field.min" :max="field.max"
              :aria-invalid="!validRegion || undefined" required>
          </label>
        </div>
        <p v-if="!validRegion" class="feedback error">以整数百分比框选图片内的区域。</p>
        <label class="region-label">
          修改说明
          <textarea v-model="instruction" rows="2" :maxlength="instructionLimit" required />
        </label>
        <p class="muted">本地预览会标记所选区域，并把修改说明随任务保存。用量为 0。</p>
        <button type="submit" class="button primary region-confirm" :disabled="!canSubmit">
          {{ submitting ? '正在提交…' : '确认局部修改' }}
        </button>
      </fieldset>
    </form>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <div v-if="job" class="region-job">
      <span role="status">任务状态 · {{ jobStates[job.state] }}</span>
      <button v-if="activeJob && error" type="button" class="button secondary" :disabled="polling"
        @click="refreshTask">刷新任务状态</button>
      <a v-if="job.state === 'succeeded' && resultUrl" :href="resultUrl" target="_blank" rel="noopener noreferrer">打开局部修改结果</a>
    </div>
  </section>
</template>

<style scoped>
.region-editor { display: grid; min-width: 0; gap: 12px; padding: 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.region-editor-header, .region-job { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.region-editor-header { justify-content: space-between; }
.region-editor-header h3, .region-editor p { margin: 0; }
.region-editor-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 16px; align-items: start; }
.region-preview { position: relative; justify-self: start; max-width: 100%; }
.region-preview img { display: block; max-width: 100%; max-height: 340px; }
.region-outline { position: absolute; box-sizing: border-box; border: 2px solid var(--accent); background: rgb(137 97 255 / 18%); pointer-events: none; }
.region-fields, .region-label { display: grid; min-width: 0; gap: 8px; }
.region-fields { margin: 0; padding: 0; border: 0; }
.region-coordinates { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.region-label input, .region-label select, .region-label textarea { box-sizing: border-box; width: 100%; min-width: 0; }
.region-confirm { justify-self: start; }
</style>
