<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { GenerationJob, Project, User } from '../../shared/domain.js'
import { ApiError, api, json } from '../api'
import DirectorGenerationUsage from './director/DirectorGenerationUsage.vue'

const props = defineProps<{ project: Project; user: User; busy: boolean }>()
const emit = defineEmits<{ openShot: [shotId: string]; updateProfile: [displayName: string] }>()

const pageSize = 30
const jobTrackingMs = 35 * 60_000
const kindLabels: Record<GenerationJob['kind'], string> = { image: '图片', video: '视频' }
const stateLabels: Record<GenerationJob['state'], string> = {
  queued: '排队中', running: '生成中', succeeded: '已完成', failed: '生成失败', uncertain: '等待核对', cancelled: '已取消',
}
const failureLabels: Record<NonNullable<GenerationJob['failureCode']>, string> = {
  invalid_plan: '生产清单无法读取。',
  execution_failed: '执行生成任务时出错。',
  recovery_limit: '任务已达到恢复次数上限。',
}
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const numberFormat = new Intl.NumberFormat('zh-CN')
const jobs = shallowRef<GenerationJob[]>([])
const kind = shallowRef<GenerationJob['kind'] | ''>('')
const state = shallowRef<GenerationJob['state'] | ''>('')
const loading = shallowRef(false)
const updatingJobId = shallowRef('')
const hasMore = shallowRef(false)
const nextJobId = shallowRef<string>()
const usageRefresh = shallowRef(0)
const listError = shallowRef('')
const actionError = shallowRef('')
const actionNotice = shallowRef('')
const displayName = shallowRef(props.user.displayName)
let listRequest: AbortController | undefined
let actionRequest: AbortController | undefined
let statusRequest: AbortController | undefined
let statusTimer: number | undefined
let statusTrackingStartedAt = 0

const endpoint = computed(() => `/projects/${encodeURIComponent(props.project.id)}/generation/jobs`)
const shotTitles = computed(() => new Map(props.project.shots.map(shot => [shot.id, shot.title])))
const filterBusy = computed(() => props.busy || Boolean(updatingJobId.value))
const cleanName = computed(() => displayName.value.trim())
const canUpdateProfile = computed(() => !props.busy && cleanName.value.length > 0 && cleanName.value.length <= 50
  && cleanName.value !== props.user.displayName)

function units(job: GenerationJob): string {
  if (job.actualUnits !== null) return `实际 ${numberFormat.format(job.actualUnits)} 单位`
  if (job.state === 'queued' || job.state === 'running' || job.state === 'uncertain') {
    return `预留 ${numberFormat.format(job.reservedUnits)} 单位`
  }
  return '—'
}

const activeJob = (job: GenerationJob) => job.state === 'queued' || job.state === 'running'

function stopStatusChecks() {
  clearTimeout(statusTimer)
  statusRequest?.abort()
  statusRequest = undefined
}

function scheduleStatusCheck() {
  clearTimeout(statusTimer)
  const elapsed = Date.now() - statusTrackingStartedAt
  if (!loading.value && !updatingJobId.value && statusTrackingStartedAt && elapsed < jobTrackingMs && jobs.value.some(activeJob)) {
    statusTimer = window.setTimeout(refreshStatuses, elapsed < 120_000 ? 3_500 : 10_000)
  }
}

async function refreshStatuses() {
  const request = new AbortController()
  statusRequest = request
  const projectId = props.project.id
  const active = jobs.value.filter(activeJob)
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
  const results = await Promise.allSettled(active.map(job =>
    api<GenerationJob>(`${endpoint.value}/${encodeURIComponent(job.id)}`, { signal }),
  ))
  if (statusRequest !== request || request.signal.aborted || projectId !== props.project.id) return
  const updates = new Map<string, GenerationJob>()
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled' && result.value.id === active[index].id && result.value.projectId === projectId
      && result.value.kind === active[index].kind && result.value.shotId === active[index].shotId) {
      updates.set(result.value.id, result.value)
    }
  }
  if (updates.size) {
    if (active.some(job => updates.has(job.id) && updates.get(job.id)?.state !== job.state)) usageRefresh.value += 1
    jobs.value = jobs.value.flatMap(item => {
      const updated = updates.get(item.id) ?? item
      return state.value && updated.state !== state.value ? [] : [updated]
    })
  }
  statusRequest = undefined
  scheduleStatusCheck()
}

async function loadJobs(before?: string) {
  stopStatusChecks()
  listRequest?.abort()
  const request = new AbortController()
  listRequest = request
  loading.value = true
  listError.value = ''
  const projectId = props.project.id
  const kindFilter = kind.value
  const stateFilter = state.value
  const query = new URLSearchParams({ limit: String(pageSize) })
  if (kindFilter) query.set('kind', kindFilter)
  if (stateFilter) query.set('state', stateFilter)
  if (before) query.set('before', before)

  try {
    const items = await api<GenerationJob[]>(`${endpoint.value}?${query}`, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (listRequest !== request || request.signal.aborted || projectId !== props.project.id) return
    if (items.length > pageSize || items.some(job => job.projectId !== projectId || (kindFilter && job.kind !== kindFilter)
      || (stateFilter && job.state !== stateFilter))) throw new ApiError(409, '返回的任务与当前项目或筛选条件不一致。')
    const combined = new Map((before ? jobs.value : []).map(job => [job.id, job]))
    for (const job of items) combined.set(job.id, job)
    jobs.value = [...combined.values()]
    hasMore.value = items.length === pageSize && items.at(-1)?.id !== before
    nextJobId.value = hasMore.value ? items.at(-1)?.id : undefined
    statusTrackingStartedAt = Date.now()
  } catch (cause) {
    if (listRequest === request && !request.signal.aborted) {
      listError.value = cause instanceof ApiError ? cause.message : '暂时无法读取生成任务。'
    }
  } finally {
    if (listRequest === request) {
      listRequest = undefined
      loading.value = false
      scheduleStatusCheck()
    }
  }
}

function refreshJobs() {
  if (filterBusy.value || loading.value) return
  actionError.value = ''
  actionNotice.value = ''
  usageRefresh.value += 1
  void loadJobs()
}

function loadMore() {
  const cursor = nextJobId.value
  if (!filterBusy.value && !loading.value && hasMore.value && cursor) void loadJobs(cursor)
}

async function updateJob(job: GenerationJob, action: 'cancel' | 'recheck') {
  const recheck = action === 'recheck'
  if (filterBusy.value || loading.value || !(recheck ? job.canRecheck : job.canCancel) || job.projectId !== props.project.id) return
  stopStatusChecks()
  const request = new AbortController()
  actionRequest = request
  updatingJobId.value = job.id
  actionError.value = ''
  actionNotice.value = ''
  try {
    const updated = await api<GenerationJob>(`${endpoint.value}/${encodeURIComponent(job.id)}/${action}`, {
      ...json('POST', {}), signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (actionRequest !== request || request.signal.aborted || props.project.id !== job.projectId) return
    if (updated.id !== job.id || updated.projectId !== job.projectId || updated.kind !== job.kind
      || updated.shotId !== job.shotId || updated.state !== (recheck ? 'running' : 'cancelled')) {
      throw new ApiError(409, '返回的记录与所选任务不一致。')
    }
    jobs.value = jobs.value.flatMap(item => item.id !== job.id ? [item]
      : !state.value || state.value === updated.state ? [updated] : [])
    if (recheck) {
      statusTrackingStartedAt = Date.now()
      actionNotice.value = state.value && state.value !== updated.state
        ? '已恢复查询。选择「生成中」查看进度。' : '已恢复查询供应商的视频结果。'
    }
    usageRefresh.value += 1
  } catch (cause) {
    if (actionRequest !== request || request.signal.aborted) return
    actionError.value = cause instanceof ApiError ? cause.message
      : recheck ? '暂时无法确认取回请求，请刷新确认任务状态。' : '未收到取消回执，请刷新确认任务状态。'
    if (cause instanceof ApiError && cause.status === 409) {
      usageRefresh.value += 1
      await loadJobs()
    }
  } finally {
    if (actionRequest === request) {
      actionRequest = undefined
      updatingJobId.value = ''
      scheduleStatusCheck()
    }
  }
}

function saveProfile() {
  if (canUpdateProfile.value) emit('updateProfile', cleanName.value)
}

watch([() => props.user.id, () => props.user.displayName], () => { displayName.value = props.user.displayName })
watch([() => props.project.id, () => props.user.id, kind, state], () => {
  actionRequest?.abort()
  actionRequest = undefined
  updatingJobId.value = ''
  actionError.value = ''
  actionNotice.value = ''
  jobs.value = []
  hasMore.value = false
  nextJobId.value = undefined
  void loadJobs()
}, { immediate: true })
onBeforeUnmount(() => {
  stopStatusChecks()
  listRequest?.abort()
  listRequest = undefined
  actionRequest?.abort()
  actionRequest = undefined
})
</script>

<template>
  <div class="task-center">
    <section class="task-panel" aria-label="生成任务" :aria-busy="loading || Boolean(updatingJobId)">
      <h2>生成任务</h2>
      <div class="task-filters">
        <label>类型
          <select v-model="kind" :disabled="filterBusy">
            <option value="">全部类型</option>
            <option v-for="(label, value) in kindLabels" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <label>状态
          <select v-model="state" :disabled="filterBusy">
            <option value="">全部状态</option>
            <option v-for="(label, value) in stateLabels" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <button class="button secondary" type="button" :disabled="filterBusy || loading" @click="refreshJobs">刷新任务</button>
      </div>
      <p v-if="listError" class="feedback error" role="alert">{{ listError }}</p>
      <p v-if="actionError" class="feedback error" role="alert">{{ actionError }}</p>
      <p v-if="actionNotice" class="muted" role="status">{{ actionNotice }}</p>
      <p v-if="loading && !jobs.length" class="muted" role="status">正在读取生成任务…</p>
      <p v-else-if="!jobs.length && !listError" class="muted">当前筛选下没有生成任务。</p>
      <div v-if="jobs.length" class="task-table">
        <table>
          <thead>
            <tr><th scope="col">镜头</th><th scope="col">类型</th><th scope="col">状态</th><th scope="col">用量</th><th scope="col">创建时间</th><th scope="col">操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="job in jobs" :key="job.id">
              <th scope="row">{{ shotTitles.get(job.shotId) ?? '镜头不可用' }}</th>
              <td>{{ kindLabels[job.kind] }}</td>
              <td>
                {{ stateLabels[job.state] }}
                <small v-if="job.failureCode" class="muted">{{ failureLabels[job.failureCode] }}</small>
              </td>
              <td>{{ units(job) }}</td>
              <td><time :datetime="job.createdAt">{{ dateFormat.format(new Date(job.createdAt)) }}</time></td>
              <td>
                <div class="task-actions">
                  <button v-if="shotTitles.has(job.shotId)" class="button secondary" type="button"
                    :disabled="filterBusy" @click="emit('openShot', job.shotId)">打开镜头</button>
                  <button v-if="job.canCancel" class="button secondary" type="button" :disabled="filterBusy || loading"
                    @click="updateJob(job, 'cancel')">{{ updatingJobId === job.id ? '正在取消…' : '取消任务' }}</button>
                  <button v-if="job.canRecheck" class="button secondary" type="button" :disabled="filterBusy || loading"
                    @click="updateJob(job, 'recheck')">{{ updatingJobId === job.id ? '正在恢复查询…' : '重新取回视频' }}</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <button v-if="hasMore" type="button" class="button secondary load-more" :disabled="filterBusy || loading" @click="loadMore">
        {{ loading ? '正在读取…' : '加载更多' }}
      </button>
    </section>

    <DirectorGenerationUsage :key="project.id" :project-id="project.id" :refresh-version="usageRefresh" />

    <section class="task-panel" aria-label="账户信息">
      <h2>账户信息</h2>
      <p class="muted">登录邮箱 {{ user.email }}</p>
      <form class="profile-form" @submit.prevent="saveProfile">
        <label>显示名称
          <input v-model="displayName" type="text" autocomplete="nickname" maxlength="50" :disabled="busy" required>
        </label>
        <button class="button secondary" type="submit" :disabled="!canUpdateProfile">保存名称</button>
      </form>
    </section>
  </div>
</template>

<style scoped>
.task-center, .task-panel { display: grid; min-width: 0; gap: 12px; }
.task-panel { padding: 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; }
.task-panel h2, .task-panel p { margin: 0; }
.task-panel h2 { font-size: 16px; }
.task-filters, .profile-form, .task-actions { display: flex; align-items: end; flex-wrap: wrap; gap: 8px; }
.task-filters label, .profile-form label { display: grid; gap: 5px; }
.task-table { overflow-x: auto; }
.task-table table { width: 100%; border-collapse: collapse; }
.task-table th, .task-table td { padding: 8px; vertical-align: middle; text-align: left; border-bottom: 1px solid var(--line); }
.task-table small { display: block; margin-top: 4px; }
.task-table time { white-space: nowrap; }
.load-more { justify-self: start; }
</style>
