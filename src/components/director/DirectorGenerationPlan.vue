<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { Image as ImageIcon, Video as VideoIcon } from '@lucide/vue'
import type { AssetReferenceView, AssetType, GenerationJob, ShotImagePlan, ShotManifest, ShotVideoPlan } from '../../../shared/domain.js'
import { ApiError, api, json } from '../../api'

const props = defineProps<{
  manifest: ShotManifest
  kind: GenerationJob['kind']
  busy: boolean
  archived: boolean
  autoCheck?: boolean
  guided?: boolean
}>()
const emit = defineEmits<{ resultReady: []; usageChanged: []; busyChange: [busy: boolean] }>()
const plan = shallowRef<ShotImagePlan | ShotVideoPlan>()
const checking = shallowRef(false)
const submitting = shallowRef(false)
const jobAction = shallowRef<'cancel' | 'recheck' | ''>('')
const submittedSinceCheck = shallowRef(false)
const retrySourceJobId = shallowRef<string>()
const error = shallowRef('')
const request = new AbortController()
const requestIds = new Map<string, string>()
const { id, hash, projectId, episodeId, shot } = props.manifest
const { kind } = props
const outputLabel = kind === 'image' ? '图片' : '视频'
const unitsFormat = new Intl.NumberFormat('zh-CN')
const outputIcon = kind === 'image' ? ImageIcon : VideoIcon
const projectPath = `/projects/${encodeURIComponent(projectId)}`
const path = `${projectPath}/shots/${encodeURIComponent(shot.id)}/${kind}-plan`
const jobsPath = `${projectPath}/generation/jobs`
const latestJob = shallowRef<GenerationJob>()
watch([() => latestJob.value?.id, () => latestJob.value?.state], ([id]) => {
  if (id) emit('usageChanged')
})
const availableUnits = computed(() => plan.value ? BigInt(plan.value.availableUnits) : null)
const models = computed(() => (plan.value?.models ?? []).filter(model => !props.guided || model.providerId !== 'local'))
const sourceImage = computed(() => plan.value && 'durationSeconds' in plan.value ? plan.value.sourceImage : undefined)
const latestResult = computed(() => jobResult(latestJob.value))
const loadingJob = shallowRef(false)
const jobError = shallowRef('')
const checkedExistingJob = shallowRef(false)
const requiresNewQuote = computed(() => props.guided && latestJob.value?.state === 'succeeded' && !latestResult.value?.localPlaceholder)
const guidedConfirmationLocked = computed(() => {
  if (!props.guided) return false
  const previous = latestJob.value
  return !checkedExistingJob.value || loadingJob.value || Boolean(previous && (isActiveJob(previous)
    || (requiresNewQuote.value && retrySourceJobId.value !== previous.id)))
})
watch([submitting, jobAction], ([placing, updating]) => emit('busyChange', placing || Boolean(updating)))
const jobStates: Record<GenerationJob['state'], string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '生成失败',
  uncertain: '等待核对',
  cancelled: '已取消',
}
const failureMessages: Record<NonNullable<GenerationJob['failureCode']>, string> = {
  invalid_plan: '生产清单无法读取。',
  execution_failed: '执行生成任务时出错。',
  recovery_limit: '任务已达到恢复次数上限。',
}
const failureMessage = computed(() => {
  const job = latestJob.value
  return job?.state === 'failed' && job.failureCode ? failureMessages[job.failureCode] : undefined
})
watch(() => latestResult.value?.mediaId, (mediaId) => {
  if (mediaId) emit('resultReady')
})
const resultUrl = computed(() => {
  const mediaId = latestResult.value?.mediaId
  const resource = kind === 'image' ? 'media' : 'videos'
  return mediaId && `/api${projectPath}/${resource}/${encodeURIComponent(mediaId)}`
})
const resultLabel = computed(() => {
  if (!latestResult.value?.localPlaceholder) return `镜头生成${outputLabel}`
  return kind === 'image' ? '本地占位图' : '本地占位视频'
})
const assetTypeLabels: Record<AssetType, string> = {
  character: '角色', look: '外观', location: '场景', prop: '道具', style: '画风',
}
const viewLabels: Record<AssetReferenceView['view'], string> = {
  front: '正面', side: '侧面', 'three-quarter': '四分之三侧面', back: '背面',
  overview: '全景', detail: '细节', other: '其他',
}
const jobTrackingMs = 35 * 60_000
let pollTimer: number | undefined
let pollingStartedAt = 0
let jobRequestVersion = 0

onMounted(loadLatestJob)
let autoCheckStarted = false
watch(() => props.busy, busy => {
  if (busy || props.archived || !props.autoCheck || autoCheckStarted) return
  autoCheckStarted = true
  void checkPlan()
}, { immediate: true })
onBeforeUnmount(() => {
  request.abort()
  clearTimeout(pollTimer)
  emit('busyChange', false)
})

function belongsToManifest(job: GenerationJob) {
  return job.projectId === projectId && job.shotId === shot.id && job.manifestId === id && job.kind === kind
    && (!episodeId || job.episodeId === episodeId)
}

function jobResult(job: GenerationJob | undefined) {
  return kind === 'image' ? job?.imageResult : job?.videoResult
}

function isActiveJob(job: GenerationJob) {
  return job.state === 'queued' || job.state === 'running' || job.state === 'uncertain'
}

async function requestJob<T>(url: string, options?: RequestInit) {
  const lookup = new AbortController()
  const cancel = () => lookup.abort()
  const timer = window.setTimeout(cancel, 10000)
  request.signal.addEventListener('abort', cancel, { once: true })
  try {
    return await api<T>(url, { ...options, signal: lookup.signal })
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', cancel)
  }
}

async function readExactJob(jobId: string) {
  const job = await requestJob<GenerationJob>(`${jobsPath}/${encodeURIComponent(jobId)}`)
  if (job.id !== jobId || !belongsToManifest(job)) {
    throw new ApiError(409, '返回的任务与所选清单不一致。')
  }
  return job
}

function scheduleJobPoll() {
  clearTimeout(pollTimer)
  const state = latestJob.value?.state
  const elapsed = Date.now() - pollingStartedAt
  if (!request.signal.aborted && !jobAction.value && pollingStartedAt && elapsed < jobTrackingMs
    && (state === 'queued' || state === 'running')) {
    pollTimer = window.setTimeout(pollJob, elapsed < 120_000 ? 2_000 : 8_000)
  }
}

async function pollJob() {
  const job = latestJob.value
  if (!job || request.signal.aborted) return
  const version = jobRequestVersion
  try {
    const updated = await readExactJob(job.id)
    if (version !== jobRequestVersion || request.signal.aborted) return
    latestJob.value = updated
    jobError.value = ''
  } catch (cause) {
    if (version !== jobRequestVersion || request.signal.aborted) return
    if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) pollingStartedAt = 0
    jobError.value = `暂时无法更新${outputLabel}任务状态。`
  } finally {
    if (version === jobRequestVersion) scheduleJobPoll()
  }
}

async function loadLatestJob() {
  if (loadingJob.value || submitting.value || jobAction.value || request.signal.aborted) return
  loadingJob.value = true
  checkedExistingJob.value = false
  clearTimeout(pollTimer)
  const version = ++jobRequestVersion
  const query = new URLSearchParams({ shotId: shot.id, manifestId: id, kind })
  try {
    const jobs = await requestJob<GenerationJob[]>(`${jobsPath}?${query}`)
    if (version !== jobRequestVersion || request.signal.aborted) return
    const matching = jobs.filter(belongsToManifest)
    latestJob.value = props.guided
      ? matching.find(isActiveJob) ?? matching.find(job => !jobResult(job)?.localPlaceholder) ?? matching[0]
      : matching[0]
    checkedExistingJob.value = true
    jobError.value = ''
    pollingStartedAt = Date.now()
  } catch {
    if (version === jobRequestVersion && !request.signal.aborted) jobError.value = `暂时无法读取${outputLabel}任务。`
  } finally {
    loadingJob.value = false
    if (version === jobRequestVersion) scheduleJobPoll()
  }
}

async function updateLatestJob(action: 'cancel' | 'recheck') {
  const job = latestJob.value
  const recheck = action === 'recheck'
  if (!job || !(recheck ? job.canRecheck : job.canCancel) || props.archived || props.busy || loadingJob.value
    || submitting.value || jobAction.value || request.signal.aborted) return
  const expectedState = recheck ? 'running' : 'cancelled'
  jobAction.value = action
  jobError.value = ''
  clearTimeout(pollTimer)
  const version = ++jobRequestVersion
  try {
    const updated = await requestJob<GenerationJob>(`${jobsPath}/${encodeURIComponent(job.id)}/${action}`, json('POST', {}))
    if (updated.id !== job.id || !belongsToManifest(updated) || updated.state !== expectedState) {
      throw new ApiError(409, '回执与当前任务不一致。')
    }
    if (!request.signal.aborted && version === jobRequestVersion) {
      latestJob.value = updated
      if (recheck) pollingStartedAt = Date.now()
    }
  } catch (cause) {
    if (request.signal.aborted || version !== jobRequestVersion) return
    const current = await readExactJob(job.id).catch(() => undefined)
    if (request.signal.aborted || version !== jobRequestVersion) return
    if (current) {
      latestJob.value = current
      if (recheck && current.state === 'running') pollingStartedAt = Date.now()
    }
    if (current?.state !== expectedState && !(recheck && current?.state === 'succeeded')) {
      jobError.value = cause instanceof ApiError ? cause.message
        : recheck ? '暂时无法确认取回请求，请刷新任务状态。' : '暂时无法确认任务是否已取消。'
    }
  } finally {
    jobAction.value = ''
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

async function checkPlan(retryJobId?: string) {
  if (props.archived || props.busy || checking.value || submitting.value || jobAction.value) return
  checking.value = true
  error.value = ''
  plan.value = undefined
  submittedSinceCheck.value = false
  retrySourceJobId.value = retryJobId
  const query = new URLSearchParams({ manifestId: id })
  try {
    const result = await api<ShotImagePlan | ShotVideoPlan>(`${path}?${query}`, { signal: request.signal })
    if (result.manifestId !== id || result.manifestHash !== hash) throw new ApiError(409, '清单已变化，请重新选择后检查。')
    plan.value = result
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : `暂时无法检查${outputLabel}生成条件。`
  } finally {
    checking.value = false
  }
}

function checkRetryPlan() {
  const job = latestJob.value
  if (job && (job.state === 'failed' || job.state === 'cancelled')) void checkPlan(job.id)
}

function checkCurrentPlan() {
  const previous = latestJob.value
  void checkPlan(props.guided && previous && !isActiveJob(previous) ? previous.id : undefined)
}

async function confirmGeneration(model: ShotImagePlan['models'][number]) {
  const expectedUnits = model.estimatedUnits
  if (props.archived || props.busy || checking.value || submitting.value || jobAction.value || submittedSinceCheck.value || guidedConfirmationLocked.value || !plan.value
    || model.incompatibilities.length || expectedUnits === null || availableUnits.value === null
    || BigInt(expectedUnits) > availableUnits.value) return
  const { providerId, modelId } = model
  const identity = [projectId, id, providerId, modelId, expectedUnits]
  const key = retrySourceJobId.value
    ? `manju:${kind}-retry:${JSON.stringify([...identity, retrySourceJobId.value])}`
    : `manju:${kind}-confirmation:${JSON.stringify(identity)}`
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
    pollingStartedAt = Date.now()
    scheduleJobPoll()
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法确认生成任务，请重试。'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <section v-if="!archived || latestJob || jobError" class="generation-plan"
    :aria-label="`${outputLabel}生成`" :aria-busy="checking || submitting || Boolean(jobAction)">
    <button v-if="!archived" type="button" class="button secondary" :disabled="busy || checking || submitting || Boolean(jobAction)" @click="checkCurrentPlan">
      <component :is="outputIcon" :size="15" aria-hidden="true" />
      {{ checking ? '正在检查…' : requiresNewQuote ? `检查再次生成${outputLabel}的条件` : `检查${outputLabel}生成条件` }}
    </button>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <div v-if="plan && !archived" class="plan-result" aria-live="polite">
      <p>
        画幅 {{ plan.aspect }} · 锁定参考图 {{ plan.referenceCount }} 张<span v-if="'durationSeconds' in plan"> · 时长 {{ plan.durationSeconds }} 秒</span><span v-if="plan.seed !== undefined"> · 种子 {{ plan.seed }}</span>
      </p>
      <p v-if="availableUnits !== null">账户可用 {{ unitsFormat.format(availableUnits) }} 单位</p>
      <p v-if="sourceImage">
        视频首帧
        <a :href="`/api${projectPath}/media/${encodeURIComponent(sourceImage.mediaId)}`" target="_blank" rel="noopener noreferrer">
          查看锁定图片
        </a>
      </p>
      <details v-if="plan.references?.length" class="reference-details">
        <summary>查看参考图用途</summary>
        <ol class="reference-files">
          <li v-for="reference in plan.references" :key="reference.mediaId">
            <a :href="`/api${projectPath}/media/${encodeURIComponent(reference.mediaId)}`" target="_blank" rel="noopener noreferrer">
              {{ reference.filename || '参考图' }}
            </a>
            <ul class="reference-uses">
              <li v-for="use in reference.uses" :key="`${use.assetId}/${use.assetVersionId}/${use.view ?? ''}`">
                {{ assetTypeLabels[use.assetType] }} · {{ use.assetName }}<span v-if="use.view"> · {{ viewLabels[use.view] }}</span>
              </li>
            </ul>
          </li>
        </ol>
      </details>
      <p v-if="!models.length">{{ outputLabel }}生成服务待配置。</p>
      <ul v-else class="model-options">
        <li v-for="model in models" :key="`${model.providerId}/${model.modelId}`">
          <strong>{{ model.providerName }} · {{ model.modelName }}</strong>
          <ul v-if="model.incompatibilities.length">
            <li v-for="detail in model.incompatibilities" :key="detail">{{ detail }}</li>
          </ul>
          <p v-else-if="model.estimatedUnits !== null && availableUnits !== null && BigInt(model.estimatedUnits) > availableUnits">
            预计用量 {{ unitsFormat.format(model.estimatedUnits) }} 单位，账户可用额度不足。
          </p>
          <button v-else-if="model.estimatedUnits !== null" type="button" class="button secondary confirm-generation"
            :disabled="busy || submitting || Boolean(jobAction) || submittedSinceCheck || guidedConfirmationLocked" @click="confirmGeneration(model)">
            确认生成 · {{ model.estimatedUnits }} 单位
          </button>
          <p v-else>当前未提供用量估算。</p>
        </li>
      </ul>
      <p v-if="submitting" role="status">正在确认生成任务…</p>
    </div>
    <div v-if="latestJob || jobError" class="plan-result">
      <p v-if="latestJob" role="status">最新{{ outputLabel }}任务 · {{ jobStates[latestJob.state] }}</p>
      <p v-if="guided && latestResult?.localPlaceholder">已有本地占位结果，可确认用量后生成{{ outputLabel }}。</p>
      <p v-if="failureMessage">{{ failureMessage }}</p>
      <p v-if="jobError" class="feedback error" role="alert">{{ jobError }}</p>
      <figure v-if="resultUrl && !guided" class="plan-output">
        <a v-if="kind === 'image'" :href="resultUrl" target="_blank" rel="noopener noreferrer">
          <img :src="resultUrl" :alt="resultLabel" loading="lazy">
        </a>
        <video v-else :src="resultUrl" controls preload="metadata" playsinline :aria-label="resultLabel"></video>
        <figcaption>{{ resultLabel }}</figcaption>
        <a v-if="autoCheck" class="result-download" :href="resultUrl" download>下载{{ outputLabel }}</a>
      </figure>
      <button v-if="!archived && latestJob?.canCancel" type="button" class="button secondary"
        :disabled="busy || loadingJob || submitting || Boolean(jobAction)" @click="updateLatestJob('cancel')">
        {{ jobAction === 'cancel' ? '正在取消…' : '取消任务' }}
      </button>
      <button v-if="!archived && latestJob?.canRecheck" type="button" class="button secondary"
        :disabled="busy || loadingJob || submitting || Boolean(jobAction)" @click="updateLatestJob('recheck')">
        {{ jobAction === 'recheck' ? '正在恢复查询…' : '重新取回视频' }}
      </button>
      <button v-if="!archived && (latestJob?.state === 'failed' || latestJob?.state === 'cancelled')"
        type="button" class="button secondary" :disabled="busy || checking || submitting || Boolean(jobAction)" @click="checkRetryPlan">
        重新检查生成条件
      </button>
      <button type="button" class="button secondary" :disabled="loadingJob || submitting || Boolean(jobAction)" @click="loadLatestJob">
        {{ loadingJob ? '正在读取…' : `刷新${outputLabel}任务` }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.generation-plan, .plan-result, .model-options { display: grid; gap: 7px; }
.generation-plan { min-width: 0; padding-top: 12px; border-top: 1px solid var(--line); }
.generation-plan .button { justify-self: start; }
.plan-result { color: var(--muted); font-size: 12px; line-height: 1.5; }
.plan-result p, .model-options { margin: 0; }
.reference-details { min-width: 0; overflow-wrap: anywhere; }
.reference-details summary { cursor: pointer; }
.reference-files { display: grid; gap: 5px; margin: 4px 0 0; padding-inline-start: 20px; }
.reference-uses { list-style: none; margin: 0; padding: 0; }
.model-options { list-style: none; padding: 0; }
.model-options > li { padding: 8px; border: 1px solid var(--line); border-radius: 8px; }
.confirm-generation { display: flex; margin-top: 7px; }
.plan-output { margin: 0; }
.plan-output a { display: block; }
.plan-output .result-download { width: fit-content; margin-top: 5px; }
.plan-output :is(img, video) { display: block; max-width: 100%; max-height: 240px; object-fit: contain; }
</style>
