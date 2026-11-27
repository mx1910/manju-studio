<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { CanvasProductionItem, Project } from '../../shared/domain.js'
import { ApiError, api } from '../api'
import ProjectFinalVideo from './ProjectFinalVideo.vue'

type Destination = 'script' | 'assets' | 'director' | 'tasks'
const props = defineProps<{ project: Project; busy: boolean }>()
const emit = defineEmits<{ navigate: [destination: Destination]; archive: [archived: boolean] }>()

const production = shallowRef<CanvasProductionItem[]>()
const productionError = shallowRef('')
let pending: AbortController | undefined
const approved = computed(() => props.project.versions.find(version => version.id === props.project.approvedScriptId))
const shotIds = computed(() => new Set(props.project.shots
  .filter(shot => !shot.archivedAt && shot.scriptVersionId === approved.value?.id)
  .map(shot => shot.id)))
const approvedAssets = computed(() => props.project.assets.filter(asset => !asset.archivedAt && asset.approvedVersionId).length)
const outputs = computed(() => {
  const rows = production.value?.filter(item => item.official && shotIds.value.has(item.shotId))
  if (!rows) return undefined
  return { images: rows.filter(item => item.kind === 'image').length, videos: rows.filter(item => item.kind === 'video').length }
})
const suggested = computed<{ destination: Destination; label: string }>(() => {
  if (!approved.value) return { destination: 'script', label: '整理并批准剧本' }
  if (!approvedAssets.value) return { destination: 'assets', label: '准备制作资产' }
  return { destination: 'director', label: shotIds.value.size ? '继续制作镜头' : '创建镜头' }
})
const exportUrl = computed(() => `/api/projects/${encodeURIComponent(props.project.id)}/export`)

async function refreshProduction() {
  pending?.abort()
  pending = undefined
  production.value = undefined
  productionError.value = ''
  const { id: projectId, approvedScriptId: versionId } = props.project
  if (!versionId) return
  const request = new AbortController()
  pending = request
  try {
    const result = await api<{ versionId: string; items: CanvasProductionItem[] }>(
      `/projects/${encodeURIComponent(projectId)}/canvas/${encodeURIComponent(versionId)}/production`,
      { signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]) },
    )
    if (pending !== request) return
    if (result.versionId !== versionId) throw new ApiError(409, '制作数据与当前剧本版本不一致。')
    production.value = result.items
  } catch (cause) {
    if (pending === request && !request.signal.aborted) {
      productionError.value = cause instanceof ApiError ? cause.message : '暂时无法读取正式结果。'
    }
  } finally {
    if (pending === request) pending = undefined
  }
}

watch([() => props.project.id, () => props.project.approvedScriptId], refreshProduction, { immediate: true })
onBeforeUnmount(() => pending?.abort())
</script>

<template>
  <section class="project-overview" aria-label="制作进度">
    <dl class="overview-counts">
      <div><dt>剧本版本</dt><dd>{{ project.versions.length }}</dd></div>
      <div><dt>正式剧本场次</dt><dd>{{ approved?.scenes.length ?? 0 }}</dd></div>
      <div><dt>已批准资产</dt><dd>{{ approvedAssets }}</dd></div>
      <div><dt>当前制作镜头</dt><dd>{{ shotIds.size }}</dd></div>
      <div v-if="outputs"><dt>正式图片</dt><dd>{{ outputs.images }}</dd></div>
      <div v-if="outputs"><dt>正式视频</dt><dd>{{ outputs.videos }}</dd></div>
    </dl>
    <p v-if="productionError" class="feedback error" role="alert">{{ productionError }}</p>
    <p v-if="project.archivedAt" class="archive-status" role="status">项目已归档，可查看和导出。恢复后可继续制作。</p>
    <div class="overview-actions">
      <button v-if="project.archivedAt" type="button" class="button primary" :disabled="busy" @click="emit('archive', false)">恢复项目</button>
      <template v-else>
        <button type="button" class="button primary" :disabled="busy" @click="emit('navigate', suggested.destination)">{{ suggested.label }}</button>
        <button type="button" class="button secondary" :disabled="busy" @click="emit('navigate', 'script')">剧本</button>
        <button type="button" class="button secondary" :disabled="busy" @click="emit('navigate', 'assets')">资产</button>
        <button type="button" class="button secondary" :disabled="busy" @click="emit('navigate', 'director')">导演台</button>
        <button type="button" class="button secondary" :disabled="busy" @click="emit('navigate', 'tasks')">生成任务</button>
        <button type="button" class="button secondary" :disabled="busy" @click="emit('archive', true)">归档项目</button>
      </template>
      <a class="button secondary" :href="exportUrl" download>导出项目数据</a>
    </div>
    <ProjectFinalVideo :project="project" :busy="busy" @open-director="emit('navigate', 'director')" />
  </section>
</template>

<style scoped>
.project-overview { display: grid; gap: 16px; }
.overview-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 135px), 1fr)); gap: 12px; margin: 0; }
.overview-counts div { border: 1px solid var(--line); border-radius: 10px; padding: 14px; min-width: 0; }
.overview-counts dt { color: var(--muted); font-size: 12px; }
.overview-counts dd { margin: 4px 0 0; font-size: 22px; }
.overview-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.archive-status { margin: 0; color: var(--muted); }
.overview-actions a { text-decoration: none; }
</style>
