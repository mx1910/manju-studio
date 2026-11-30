<script setup lang="ts">
import { Download, Play } from '@lucide/vue'
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { FinalVideoPlan, Project } from '../../shared/domain.js'
import { ApiError, api, json } from '../api'

const props = defineProps<{
  project: Pick<Project, 'id' | 'title' | 'revision' | 'approvedScriptId' | 'archivedAt'>
  busy: boolean
  allowPreview?: boolean
}>()
const emit = defineEmits<{ openDirector: []; planChange: [plan: FinalVideoPlan | undefined]; exported: [planHash: string] }>()

const plan = shallowRef<FinalVideoPlan>()
const loading = shallowRef(false)
const exporting = shallowRef(false)
const planError = shallowRef('')
const exportError = shallowRef('')
const previewUrl = shallowRef('')
let planRequest: AbortController | undefined
let exportRequest: AbortController | undefined

const path = computed(() => `/projects/${encodeURIComponent(props.project.id)}/final-video`)
const approvedCount = computed(() => plan.value?.shots.filter(shot => shot.approved).length ?? 0)
const missingCount = computed(() => (plan.value?.shots.length ?? 0) - approvedCount.value)
const canExport = computed(() => Boolean(plan.value?.shots.length && !missingCount.value && !plan.value.blockingMessage
  && !props.project.archivedAt && !props.busy && !loading.value && !exporting.value))

async function refreshPlan() {
  planRequest?.abort()
  const request = new AbortController()
  planRequest = request
  plan.value = undefined
  planError.value = ''
  loading.value = true
  try {
    const result = await api<FinalVideoPlan>(path.value, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (planRequest === request) plan.value = result
  } catch (cause) {
    if (planRequest !== request || request.signal.aborted) return
    planError.value = cause instanceof ApiError ? cause.message : '暂时无法读取成片准备情况。'
  } finally {
    if (planRequest === request) {
      planRequest = undefined
      loading.value = false
    }
  }
}

function clearPreview() {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = ''
}

function saveDownload(url: string, projectTitle: string) {
  const name = projectTitle.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '-').trim().replace(/[. ]+$/u, '')
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${name || '成片'}.mp4`
  anchor.click()
}

async function makeVideo(downloadRequested: boolean) {
  const current = plan.value
  if (!canExport.value || !current) return
  const title = props.project.title
  if (previewUrl.value) {
    if (downloadRequested) saveDownload(previewUrl.value, title)
    return
  }
  const request = new AbortController()
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(260_000)])
  exportRequest = request
  exporting.value = true
  exportError.value = ''
  clearPreview()
  try {
    const response = await fetch(`/api${path.value}`, { ...json('POST', { planHash: current.hash }), signal })
    if (!response.ok) {
      const result: { error?: unknown } | null = await response.json().catch(() => null)
      const message = typeof result?.error === 'string' ? result.error : '暂时无法导出成片。'
      throw new ApiError(response.status, message)
    }
    if (response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'video/mp4') {
      throw new Error('The response was not an MP4 video.')
    }
    const file = await response.blob()
    if (exportRequest !== request) return
    if (!file.size) throw new Error('The returned MP4 was empty.')
    previewUrl.value = URL.createObjectURL(file)
    if (downloadRequested) saveDownload(previewUrl.value, title)
    emit('exported', current.hash)
  } catch (cause) {
    if (exportRequest !== request || request.signal.aborted) return
    if (cause instanceof ApiError) {
      exportError.value = cause.message
      if (cause.status === 409) void refreshPlan()
    } else {
      exportError.value = signal.aborted ? '合成等待超时，请重试。' : '成片下载失败，请重试。'
    }
  } finally {
    if (exportRequest === request) {
      exportRequest = undefined
      exporting.value = false
    }
  }
}

function reload() {
  exportError.value = ''
  clearPreview()
  void refreshPlan()
}

watch([() => props.project.id, () => props.project.revision, () => props.project.approvedScriptId, () => props.project.archivedAt], () => {
  exportRequest?.abort()
  exportRequest = undefined
  exporting.value = false
  reload()
}, { immediate: true })
watch(plan, (value) => emit('planChange', value))

onBeforeUnmount(() => {
  planRequest?.abort()
  planRequest = undefined
  exportRequest?.abort()
  exportRequest = undefined
  clearPreview()
})
</script>

<template>
  <section class="final-video" aria-labelledby="final-video-title" :aria-busy="loading || exporting">
    <div class="final-video-header">
      <div>
        <h2 id="final-video-title" class="final-video-title">成片导出</h2>
        <p v-if="plan && plan.shots.length" class="final-video-progress" role="status">
          {{ approvedCount }} / {{ plan.shots.length }} 个镜头已批准视频
          <span v-if="plan.aspect"> · {{ plan.aspect }} · 计划 {{ plan.durationSeconds }} 秒</span>
        </p>
        <p v-else-if="loading" class="muted final-video-progress" role="status">正在检查镜头…</p>
      </div>
      <div class="final-video-actions">
        <button type="button" class="button secondary" :disabled="busy || loading || exporting" @click="reload">刷新镜头</button>
        <button v-if="allowPreview && !previewUrl" type="button" class="button secondary" :disabled="!canExport" @click="makeVideo(false)">
          <Play :size="16" aria-hidden="true" /> 生成预览
        </button>
        <button type="button" class="button primary" :disabled="!canExport" @click="makeVideo(true)">
          <Download :size="16" aria-hidden="true" /> {{ exporting ? '正在合成…' : '导出 MP4' }}
        </button>
      </div>
    </div>
    <p v-if="planError" class="feedback error" role="alert">{{ planError }}</p>
    <p v-if="exportError" class="feedback error" role="alert">{{ exportError }}</p>
    <template v-if="previewUrl">
      <p class="feedback success" role="status">{{ allowPreview ? '成片已就绪，可以播放或下载。' : '成片已生成，浏览器开始下载。' }}</p>
      <video class="final-video-preview" :src="previewUrl" controls playsinline aria-label="成片预览" />
    </template>
    <p v-if="plan?.blockingMessage" class="muted final-video-progress">{{ plan.blockingMessage }}</p>

    <details v-if="plan && plan.shots.length" class="final-video-details" :open="missingCount > 0">
      <summary>镜头顺序<span v-if="missingCount"> · {{ missingCount }} 个待批准</span></summary>
      <ol class="final-video-shots">
        <li v-for="shot in plan.shots" :key="shot.shotId" class="final-video-shot">
          <div class="final-video-shot-content">
            <span class="final-video-shot-title">{{ shot.title }}</span>
            <span class="final-video-shot-state" :class="{ 'final-video-shot-approved': shot.approved }">
              {{ shot.seconds }} 秒 · {{ shot.approved ? '已批准' : '缺少正式视频' }}
            </span>
          </div>
        </li>
      </ol>
    </details>
    <div v-if="missingCount && !project.archivedAt" class="final-video-actions">
      <button type="button" class="button secondary" :disabled="busy || exporting" @click="emit('openDirector')">去导演台批准视频</button>
    </div>
  </section>
</template>

<style scoped>
.final-video { display: grid; gap: 12px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; }
.final-video-header, .final-video-actions, .final-video-shot-content { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.final-video-header, .final-video-shot-content { justify-content: space-between; }
.final-video-title { font-size: 18px; margin: 0; }
.final-video-progress { margin: 4px 0 0; font-variant-numeric: tabular-nums; }
.final-video-preview { width: min(100%, 720px); max-height: 56vh; border-radius: 8px; background: #101117; }
.final-video-details { border-top: 1px solid var(--line); padding-top: 10px; }
.final-video-details summary { color: var(--muted); cursor: pointer; width: fit-content; }
.final-video-shots { padding-left: 26px; margin: 8px 0 0; }
.final-video-shot { padding: 6px 0 6px 4px; border-bottom: 1px solid var(--line); }
.final-video-shot:last-child { border-bottom: 0; }
.final-video-shot-title { overflow-wrap: anywhere; }
.final-video-shot-state { color: #f1c99c; white-space: nowrap; }
.final-video-shot-approved { color: #beefe1; }
</style>
