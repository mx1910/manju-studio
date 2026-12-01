<script setup lang="ts">
import { ImagePlus, RefreshCw } from '@lucide/vue'
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { AssetImageJob, AssetImageJobsView, AssetImageQuote } from '../../shared/domain.js'
import { ApiError, api, json } from '../api'

const props = defineProps<{ projectId: string; assetId: string; versionId: string; busy: boolean; disableGeneration?: boolean }>()
const emit = defineEmits<{ result: [versionId: string]; jobsChange: [] }>()

interface Submission {
  versionId: string
  planHash: string
  expectedUnits: number
  requestId: string
}

const states: Record<AssetImageJob['state'], string> = {
  queued: '排队中', running: '生成中', succeeded: '已生成新草稿', failed: '生成失败',
  uncertain: '等待核对', cancelled: '已取消',
}
const failures: Record<NonNullable<AssetImageJob['failureCode']>, string> = {
  invalid_plan: '无法读取这次生成的制作方案。',
  execution_failed: '图片生成未完成。',
  recovery_limit: '任务达到恢复次数上限。',
}
const units = new Intl.NumberFormat('zh-CN')
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const endpoint = computed(() =>
  `/projects/${encodeURIComponent(props.projectId)}/assets/${encodeURIComponent(props.assetId)}/reference-images`,
)
const storageKey = computed(() => `manju:asset-image:${endpoint.value}:${props.versionId}`)
const view = shallowRef<AssetImageJobsView>()
const pending = shallowRef<Submission>()
const consent = shallowRef('')
const loading = shallowRef(false)
const submission = shallowRef(false)
const cancellation = shallowRef('')
const loadError = shallowRef('')
const actionError = shallowRef('')
const startedJobs = new Set<string>()
const reportedJobs = new Set<string>()
let readRequest: AbortController | undefined
let actionRequest: AbortController | undefined
let pollTimer: number | undefined

const quote = computed(() => view.value?.quote)
const jobs = computed(() => view.value?.jobs ?? [])
const locked = computed(() => props.busy || submission.value || Boolean(cancellation.value))
const active = (job: AssetImageJob) => job.state === 'queued' || job.state === 'running'
const quoteIdentity = (option: AssetImageQuote) =>
  JSON.stringify([option.versionId, option.planHash, option.modelId, option.estimatedUnits])

function readPending(): Submission | undefined {
  try {
    const data: Partial<Submission> | null = JSON.parse(sessionStorage.getItem(storageKey.value) ?? 'null')
    if (data && data.versionId === props.versionId
      && typeof data.planHash === 'string' && /^[a-f0-9]{64}$/u.test(data.planHash)
      && typeof data.expectedUnits === 'number' && Number.isSafeInteger(data.expectedUnits) && data.expectedUnits > 0
      && typeof data.requestId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(data.requestId)) {
      return data as Submission
    }
  } catch { /* The current session can still use its pending request. */ }
}

function rememberPending(value?: Submission) {
  pending.value = value
  try {
    if (value) sessionStorage.setItem(storageKey.value, JSON.stringify(value))
    else sessionStorage.removeItem(storageKey.value)
  } catch { /* The in-memory request still supports retry. */ }
}

function belongsToAsset(job: AssetImageJob) {
  return job.projectId === props.projectId && job.assetId === props.assetId
}

function stopReads() {
  clearTimeout(pollTimer)
  readRequest?.abort()
  readRequest = undefined
  loading.value = false
}

function scheduleRefresh() {
  clearTimeout(pollTimer)
  if (!actionRequest && jobs.value.some(active)) {
    pollTimer = window.setTimeout(() => void refresh(false), loadError.value ? 8_000 : 3_000)
  }
}

async function refresh(showLoading = true) {
  if (readRequest || actionRequest) return
  clearTimeout(pollTimer)
  const request = new AbortController()
  const selectedScope = storageKey.value
  readRequest = request
  loading.value = showLoading
  const query = new URLSearchParams({ versionId: props.versionId })
  let keepPolling = true
  try {
    const result = await api<AssetImageJobsView>(`${endpoint.value}?${query}`, {
      cache: 'no-store',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (readRequest !== request || request.signal.aborted || selectedScope !== storageKey.value) return
    if (result.quote && result.quote.versionId !== props.versionId) {
      throw new ApiError(409, '返回的用量与当前资产版本不一致，请刷新。')
    }
    const assetJobs = result.jobs.filter(belongsToAsset)
    if (!result.quote || consent.value !== quoteIdentity(result.quote)) consent.value = ''
    loadError.value = ''
    view.value = { ...result, jobs: assetJobs }
  } catch (cause) {
    if (readRequest !== request || request.signal.aborted || selectedScope !== storageKey.value) return
    consent.value = ''
    loadError.value = cause instanceof ApiError ? cause.message : '暂时无法读取参考图任务，请刷新。'
    keepPolling = !(cause instanceof ApiError && [401, 403, 404].includes(cause.status))
  } finally {
    if (readRequest === request) {
      readRequest = undefined
      loading.value = false
      if (keepPolling) scheduleRefresh()
    }
  }
}

function updateJob(result: AssetImageJob) {
  const current = view.value
  const existing = current?.jobs ?? []
  view.value = { quote: current?.quote ?? null, jobs: [result, ...existing.filter(job => job.id !== result.id)] }
}

async function submit() {
  const current = quote.value
  if (locked.value || loading.value || (!pending.value && props.disableGeneration)) return
  let payload = pending.value
  if (!payload) {
    if (loadError.value || !current || current.versionId !== props.versionId
      || consent.value !== quoteIdentity(current)) return
    payload = {
      versionId: current.versionId, planHash: current.planHash, expectedUnits: current.estimatedUnits,
      requestId: crypto.randomUUID(),
    }
    rememberPending(payload)
  }
  stopReads()
  const request = new AbortController()
  const selectedScope = storageKey.value
  actionRequest = request
  submission.value = true
  consent.value = ''
  actionError.value = ''
  try {
    const job = await api<AssetImageJob>(endpoint.value, {
      ...json('POST', payload), signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    })
    if (actionRequest !== request || request.signal.aborted || selectedScope !== storageKey.value) return
    if (!belongsToAsset(job) || job.baseVersionId !== payload.versionId || job.reservedUnits !== payload.expectedUnits) {
      actionError.value = '回执与本次确认不一致，请重试同一请求以核对。'
      return
    }
    startedJobs.add(job.id)
    rememberPending()
    updateJob(job)
    emit('jobsChange')
  } catch (cause) {
    if (actionRequest !== request || request.signal.aborted || selectedScope !== storageKey.value) return
    if (cause instanceof ApiError && cause.status < 500 && cause.status !== 429) {
      rememberPending()
      actionError.value = cause.message
    } else {
      actionError.value = '未收到生成回执。再次确认时会核对同一笔请求。'
    }
  } finally {
    if (actionRequest === request) {
      actionRequest = undefined
      submission.value = false
      void refresh(false)
    }
  }
}

async function cancel(job: AssetImageJob) {
  if (locked.value || !belongsToAsset(job) || job.state !== 'queued' || !job.canCancel) return
  stopReads()
  const request = new AbortController()
  const selectedScope = storageKey.value
  actionRequest = request
  cancellation.value = job.id
  actionError.value = ''
  try {
    const result = await api<AssetImageJob>(`${endpoint.value}/${encodeURIComponent(job.id)}/cancel`, {
      ...json('POST', {}), signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (actionRequest !== request || request.signal.aborted || selectedScope !== storageKey.value) return
    if (!belongsToAsset(result) || result.id !== job.id || result.baseVersionId !== job.baseVersionId
      || result.state !== 'cancelled') {
      throw new ApiError(409, '任务状态已变化，请查看最新进度。')
    }
    updateJob(result)
    emit('jobsChange')
  } catch (cause) {
    if (actionRequest !== request || request.signal.aborted || selectedScope !== storageKey.value) return
    actionError.value = cause instanceof ApiError ? cause.message : '未收到取消回执，请查看最新进度。'
  } finally {
    if (actionRequest === request) {
      actionRequest = undefined
      cancellation.value = ''
      void refresh(false)
    }
  }
}

function stopRequests() {
  stopReads()
  actionRequest?.abort()
  actionRequest = undefined
}

watch([endpoint, () => props.versionId], () => {
  stopRequests()
  submission.value = false
  cancellation.value = ''
  view.value = undefined
  consent.value = ''
  loadError.value = ''
  actionError.value = ''
  pending.value = readPending()
  void refresh()
}, { immediate: true })

watch([jobs, () => props.busy], () => {
  if (props.busy) return
  const ready = jobs.value.find(job =>
    job.state === 'succeeded' && job.resultVersionId && job.baseVersionId === props.versionId
      && startedJobs.has(job.id) && !reportedJobs.has(job.id),
  )
  if (ready?.resultVersionId) {
    reportedJobs.add(ready.id)
    emit('result', ready.resultVersionId)
  }
})

onBeforeUnmount(stopRequests)
</script>

<template>
  <section class="asset-image-generation" aria-label="生成资产参考图"
    :aria-busy="loading || submission || Boolean(cancellation)">
    <div class="asset-image-header">
      <h3>生成参考图</h3>
      <button type="button" class="button secondary" :disabled="loading || locked" @click="refresh()">
        <RefreshCw :size="14" aria-hidden="true" /> 刷新
      </button>
    </div>
    <p v-if="loadError" class="feedback error" role="alert">{{ loadError }}</p>
    <p v-if="actionError" class="feedback error" role="alert">{{ actionError }}</p>
    <p v-if="loading && !view" class="muted" role="status">正在检查图片模型…</p>
    <p v-else-if="submission" class="muted" role="status">正在确认参考图任务…</p>
    <div v-else-if="pending" class="asset-image-confirm">
      <p class="muted">上次提交尚未核对。再次确认会沿用原请求，预计 {{ units.format(pending.expectedUnits) }} 单位。</p>
      <button type="button" class="button secondary" :disabled="locked || loading" @click="submit">
        再次确认同一请求
      </button>
    </div>
    <p v-else-if="disableGeneration" class="muted" role="status">这项资产已有生成任务，可在上方查看进度。</p>
    <div v-else-if="quote" class="asset-image-confirm">
      <p class="muted">{{ quote.modelName }} · 预计 {{ units.format(quote.estimatedUnits) }} 单位</p>
      <label class="asset-image-consent">
        <input type="checkbox" :checked="consent === quoteIdentity(quote)" :disabled="locked || Boolean(loadError)"
          @change="consent = ($event.target as HTMLInputElement).checked ? quoteIdentity(quote) : ''" />
        将当前资产描述发送给已配置的图片服务，结果保存为待审核版本。
      </label>
      <button type="button" class="button secondary"
        :disabled="locked || loading || Boolean(loadError) || consent !== quoteIdentity(quote)" @click="submit">
        <ImagePlus :size="15" aria-hidden="true" /> 确认生成
      </button>
    </div>
    <p v-else-if="view && !loadError" class="muted">
      当前版本无法生成参考图。请检查资产描述、参考图数量和图片模型设置，也可以上传已有参考图。
    </p>

    <ul v-if="jobs.length" class="asset-image-jobs" aria-label="参考图生成记录" aria-live="polite">
      <li v-for="job in jobs" :key="job.id" class="asset-image-job">
        <div class="asset-image-job-status">
          <strong>{{ states[job.state] }}</strong>
          <span class="muted">
            {{ date.format(new Date(job.createdAt)) }}<span v-if="job.actualUnits !== null">
              · 实际 {{ units.format(job.actualUnits) }} 单位</span><span v-else-if="active(job) || job.state === 'uncertain'">
              · 预留 {{ units.format(job.reservedUnits) }} 单位</span>
          </span>
          <span v-if="job.failureCode" class="muted">{{ failures[job.failureCode] }}</span>
        </div>
        <button v-if="job.state === 'queued' && job.canCancel" type="button" class="button secondary"
          :disabled="locked" @click="cancel(job)">
          {{ cancellation === job.id ? '正在取消…' : '取消排队' }}
        </button>
        <button v-else-if="job.state === 'succeeded' && job.resultVersionId && job.resultVersionId !== versionId"
          type="button" class="button secondary" :disabled="locked" @click="emit('result', job.resultVersionId)">
          查看生成版本
        </button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.asset-image-generation { display: grid; gap: 10px; padding: 12px; border: 1px solid var(--line); border-radius: 10px; }
.asset-image-header, .asset-image-job { display: flex; align-items: center; gap: 10px; justify-content: space-between; flex-wrap: wrap; }
.asset-image-generation p, .asset-image-header h3 { margin: 0; }
.asset-image-header h3 { font-size: 14px; }
.asset-image-confirm, .asset-image-job-status { display: grid; gap: 6px; justify-items: start; }
.asset-image-consent { display: flex; align-items: flex-start; gap: 8px; }
.asset-image-consent input { width: auto; margin: 3px 0 0; }
.asset-image-jobs { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.asset-image-job { border-top: 1px solid var(--line); padding-top: 8px; }
</style>
