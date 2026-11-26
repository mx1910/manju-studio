<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { Image as ImageIcon } from '@lucide/vue'
import type { GenerationJob, ShotImagePlan, ShotManifest } from '../../../shared/domain.js'
import { ApiError, api, json } from '../../api'

const props = defineProps<{ manifest: ShotManifest; busy: boolean; archived: boolean }>()
const plan = shallowRef<ShotImagePlan>()
const checking = shallowRef(false)
const submitting = shallowRef(false)
const submittedSinceCheck = shallowRef(false)
const error = shallowRef('')
const request = new AbortController()
const requestIds = new Map<string, string>()
const { id, hash, projectId, episodeId, shot } = props.manifest
const projectPath = `/projects/${encodeURIComponent(projectId)}`
const path = `${projectPath}/shots/${encodeURIComponent(shot.id)}/image-plan`
const jobsPath = `${projectPath}/generation/jobs`
const latestJob = shallowRef<GenerationJob>()
const loadingJob = shallowRef(false)
const jobError = shallowRef('')
const jobStates: Record<GenerationJob['state'], string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '生成失败',
  uncertain: '等待核对',
  cancelled: '已取消',
}
const imageUrl = computed(() => {
  const mediaId = latestJob.value?.imageResult?.mediaId
  return mediaId && `/api${projectPath}/media/${encodeURIComponent(mediaId)}`
})
const imageLabel = computed(() => latestJob.value?.imageResult?.localPlaceholder ? '本地占位图' : '镜头生成图片')
const maxPolls = 60
let pollTimer: number | undefined
let remainingPolls = 0
let jobRequestVersion = 0

onMounted(loadLatestJob)
onBeforeUnmount(() => {
  request.abort()
  clearTimeout(pollTimer)
})

function belongsToManifest(job: GenerationJob) {
  return job.projectId === projectId && job.shotId === shot.id && job.manifestId === id && job.kind === 'image'
    && (!episodeId || job.episodeId === episodeId)
}

async function readJob<T>(url: string) {
  const lookup = new AbortController()
  const cancel = () => lookup.abort()
  const timer = window.setTimeout(cancel, 10000)
  request.signal.addEventListener('abort', cancel, { once: true })
  try {
    return await api<T>(url, { signal: lookup.signal })
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', cancel)
  }
}

function scheduleJobPoll() {
  clearTimeout(pollTimer)
  const state = latestJob.value?.state
  if (!request.signal.aborted && remainingPolls > 0 && (state === 'queued' || state === 'running')) {
    pollTimer = window.setTimeout(pollJob, 2000)
  }
}

async function pollJob() {
  const job = latestJob.value
  if (!job || request.signal.aborted) return
  const version = jobRequestVersion
  remainingPolls -= 1
  try {
    const updated = await readJob<GenerationJob>(`${jobsPath}/${encodeURIComponent(job.id)}`)
    if (version !== jobRequestVersion || request.signal.aborted) return
    if (updated.id !== job.id || !belongsToManifest(updated)) {
      throw new ApiError(409, '返回的任务与所选清单不一致。')
    }
    latestJob.value = updated
    jobError.value = ''
  } catch (cause) {
    if (version !== jobRequestVersion || request.signal.aborted) return
    if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) remainingPolls = 0
    jobError.value = '暂时无法更新图片任务状态。'
  } finally {
    if (version === jobRequestVersion) scheduleJobPoll()
  }
}

async function loadLatestJob() {
  if (loadingJob.value || request.signal.aborted) return
  loadingJob.value = true
  clearTimeout(pollTimer)
  const version = ++jobRequestVersion
  const query = new URLSearchParams({ shotId: shot.id, manifestId: id, kind: 'image' })
  try {
    const jobs = await readJob<GenerationJob[]>(`${jobsPath}?${query}`)
    if (version !== jobRequestVersion || request.signal.aborted) return
    latestJob.value = jobs.find(belongsToManifest)
    jobError.value = ''
    remainingPolls = maxPolls
  } catch {
    if (version === jobRequestVersion && !request.signal.aborted) jobError.value = '暂时无法读取图片任务。'
  } finally {
    loadingJob.value = false
    if (version === jobRequestVersion) scheduleJobPoll()
  }
}

function pendingRequestId(key: string) {
  const inMemory = requestIds.get(key)
  if (inMemory) return inMemory
  let stored: string | null = null
  try { stored = sessionStorage.getItem(key) } catch { /* Storage may be disabled. */ }
  const requestId = stored && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(stored)
    ? stored : crypto.randomUUID()
  requestIds.set(key, requestId)
  try { sessionStorage.setItem(key, requestId) } catch { /* The in-memory request still supports retry. */ }
  return requestId
}

async function checkPlan() {
  if (props.archived || props.busy || checking.value || submitting.value) return
  checking.value = true
  error.value = ''
  plan.value = undefined
  submittedSinceCheck.value = false
  const query = new URLSearchParams({ manifestId: id })
  try {
    const result = await api<ShotImagePlan>(`${path}?${query}`, { signal: request.signal })
    if (result.manifestId !== id || result.manifestHash !== hash) throw new ApiError(409, '清单已变化，请重新选择后检查。')
    plan.value = result
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法检查图片生成条件。'
  } finally {
    checking.value = false
  }
}

async function confirmGeneration(model: ShotImagePlan['models'][number]) {
  const expectedUnits = model.estimatedUnits
  if (props.archived || props.busy || checking.value || submitting.value || submittedSinceCheck.value || !plan.value
    || model.incompatibilities.length || expectedUnits === null) return
  const { providerId, modelId } = model
  const key = `manju:image-confirmation:${JSON.stringify([projectId, id, providerId, modelId, expectedUnits])}`
  const requestId = pendingRequestId(key)
  submitting.value = true
  error.value = ''
  try {
    const job = await api<GenerationJob>(`${path}/confirm`, {
      ...json('POST', { manifestId: id, manifestHash: hash, providerId, modelId, expectedUnits, requestId }),
      signal: request.signal,
    })
    if (!belongsToManifest(job) || job.reservedUnits !== expectedUnits) {
      throw new ApiError(409, '任务回执与当前确认的镜头不一致，请重试同一请求。')
    }
    requestIds.delete(key)
    try { sessionStorage.removeItem(key) } catch { /* Storage may be disabled. */ }
    submittedSinceCheck.value = true
    jobRequestVersion += 1
    latestJob.value = job
    jobError.value = ''
    remainingPolls = maxPolls
    scheduleJobPoll()
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法确认生成任务，请重试。'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <section v-if="!archived || latestJob || jobError" class="image-plan" aria-label="图片生成" :aria-busy="checking || submitting">
    <button v-if="!archived" type="button" class="button secondary" :disabled="busy || checking || submitting" @click="checkPlan">
      <ImageIcon :size="15" aria-hidden="true" /> {{ checking ? '正在检查…' : '检查图片生成条件' }}
    </button>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <div v-if="plan && !archived" class="plan-result" aria-live="polite">
      <p>画幅 {{ plan.aspect }} · 锁定参考图 {{ plan.referenceCount }} 张<span v-if="plan.seed !== undefined"> · 种子 {{ plan.seed }}</span></p>
      <p v-if="!plan.models.length">图片生成服务待配置。</p>
      <ul v-else class="model-options">
        <li v-for="model in plan.models" :key="`${model.providerId}/${model.modelId}`">
          <strong>{{ model.providerName }} · {{ model.modelName }}</strong>
          <ul v-if="model.incompatibilities.length">
            <li v-for="detail in model.incompatibilities" :key="detail">{{ detail }}</li>
          </ul>
          <button v-else-if="model.estimatedUnits !== null" type="button" class="button secondary confirm-image"
            :disabled="busy || submitting || submittedSinceCheck" @click="confirmGeneration(model)">
            确认生成 · {{ model.estimatedUnits }} 单位
          </button>
          <p v-else>当前未提供用量估算。</p>
        </li>
      </ul>
      <p v-if="submitting" role="status">正在确认生成任务…</p>
    </div>
    <div v-if="latestJob || jobError" class="plan-result">
      <p v-if="latestJob" role="status">最新图片任务 · {{ jobStates[latestJob.state] }}</p>
      <p v-if="jobError" class="feedback error" role="alert">{{ jobError }}</p>
      <figure v-if="imageUrl" class="plan-image">
        <a :href="imageUrl" target="_blank" rel="noopener noreferrer">
          <img :src="imageUrl" :alt="imageLabel" loading="lazy">
        </a>
        <figcaption>{{ imageLabel }}</figcaption>
      </figure>
      <button type="button" class="button secondary" :disabled="loadingJob || submitting" @click="loadLatestJob">
        {{ loadingJob ? '正在读取…' : '刷新图片任务' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.image-plan, .plan-result, .model-options { display: grid; gap: 7px; }
.image-plan { min-width: 0; padding-top: 12px; border-top: 1px solid var(--line); }
.image-plan .button { justify-self: start; }
.plan-result { color: var(--muted); font-size: 12px; line-height: 1.5; }
.plan-result p, .model-options { margin: 0; }
.model-options { list-style: none; padding: 0; }
.model-options > li { padding: 8px; border: 1px solid var(--line); border-radius: 8px; }
.confirm-image { display: flex; margin-top: 7px; }
.plan-image { margin: 0; }
.plan-image a { display: block; }
.plan-image img { display: block; max-width: 100%; max-height: 240px; object-fit: contain; }
</style>
