<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { CanvasProductionItem, Project, Shot, ShotManifest } from '../../../shared/domain'
import { deriveSceneWorldState } from '../../../shared/world-state'
import { api, json } from '../../api'
import DirectorCandidateGallery from '../director/DirectorCandidateGallery.vue'
import DirectorGenerationPlan from '../director/DirectorGenerationPlan.vue'

const props = defineProps<{
  project: Project
  shot: Shot
  kind: 'image' | 'video'
  busy: boolean
  textModel?: string
  keyframe?: CanvasProductionItem
  official?: CanvasProductionItem
}>()
const emit = defineEmits<{
  projectChange: [project: Project]
  productionChange: []
  busyChange: [busy: boolean]
}>()

const videoSource = shallowRef<'keyframe' | 'script'>('keyframe')
const preparing = shallowRef(false)
const placingJob = shallowRef(false)
const choosingResult = shallowRef(false)
const mediaError = shallowRef('')
const refreshVersion = shallowRef(0)
const pending = new AbortController()
const useKeyframe = computed(() => props.kind === 'video' && videoSource.value === 'keyframe')
const locked = computed(() => props.busy || preparing.value || placingJob.value || choosingResult.value)
const archived = computed(() => Boolean(props.project.archivedAt || props.shot.archivedAt))
const label = computed(() => props.kind === 'image' ? '关键帧' : '视频')
const currentManifest = computed(() => findCurrentManifest(props.project))
const officialUrl = computed(() => {
  const resource = props.kind === 'image' ? 'media' : 'videos'
  return props.official?.mediaId
    ? `/api/projects/${encodeURIComponent(props.project.id)}/${resource}/${encodeURIComponent(props.official.mediaId)}`
    : ''
})

watch([preparing, placingJob, choosingResult], states => emit('busyChange', states.some(Boolean)))
watch(videoSource, () => { mediaError.value = '' })
onBeforeUnmount(() => {
  pending.abort()
  emit('busyChange', false)
})

function shotIdentity(shot: Shot) {
  return JSON.stringify([
    shot.id, shot.scriptVersionId, shot.sceneId, shot.sourceRange?.start, shot.sourceRange?.end,
    shot.title, shot.description, shot.composition, shot.seconds, shot.aspect,
    shot.bindings.map(binding => [binding.assetId, binding.versionId, binding.direction, binding.localChange ?? 'locked',
      Object.entries(binding.constraints ?? {}).sort(([left], [right]) => left.localeCompare(right))]),
  ])
}

function findCurrentManifest(project: Project): ShotManifest | undefined {
  if (useKeyframe.value && !props.keyframe?.mediaId) return
  const shot = project.shots.find(shot => shot.id === props.shot.id && !shot.archivedAt)
  const version = shot && project.versions.find(version => version.id === shot.scriptVersionId)
  if (!shot || !version || !version.scenes.some(scene => scene.id === shot.sceneId)) return
  const targetFrame = useKeyframe.value ? props.keyframe?.mediaId : undefined
  const explicitStyle = shot.bindings.some(binding => project.assets.some(asset => asset.id === binding.assetId && asset.type === 'style'))
  const style = explicitStyle ? undefined : project.defaultStyle
  const sequences = deriveSceneWorldState(version, shot.sceneId, project.storyEvents ?? []).appliedSequences
  const identity = shotIdentity(shot)
  return project.manifests.findLast(manifest => manifest.schemaVersion === 1 && manifest.shot.id === shot.id
    && (!project.shotRevisionIds || manifest.shotRevisionId === project.shotRevisionIds[shot.id])
    && manifest.generation?.kind === props.kind && manifest.generation.sourceImage?.mediaId === targetFrame
    && manifest.source.scriptVersionId === shot.scriptVersionId && manifest.source.sceneId === shot.sceneId
    && (!props.textModel || manifest.shotDirection)
    && JSON.stringify(manifest.creativeIntent) === JSON.stringify(project.shortFilm?.creativeIntent)
    && manifest.projectStyle?.assetId === style?.assetId && manifest.projectStyle?.versionId === style?.versionId
    && manifest.stateSnapshot?.appliedSequences.length === sequences.length
    && manifest.stateSnapshot.appliedSequences.every((value, index) => value === sequences[index])
    && shotIdentity(manifest.shot) === identity)
}

async function prepare() {
  if (locked.value || archived.value || (useKeyframe.value && !props.keyframe?.mediaId)) return
  preparing.value = true
  mediaError.value = ''
  const { id: projectId } = props.project
  const { id: shotId } = props.shot
  const useApprovedImage = useKeyframe.value
  try {
    const project = await api<Project>(`/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotId)}/manifests`, {
      ...json('POST', { kind: props.kind, ...(useApprovedImage ? { useApprovedImage: true } : {}) }),
      signal: pending.signal,
    })
    if (pending.signal.aborted) return
    if (project.id !== projectId) throw new Error('返回的生成清单与当前项目不一致。')
    emit('projectChange', project)
    if (!findCurrentManifest(project)) {
      throw new Error('镜头或首帧已更新，请刷新制作结果后重试。')
    }
  } catch (cause) {
    if (!pending.signal.aborted) mediaError.value = cause instanceof Error ? cause.message : '无法准备当前镜头的生成。'
  } finally {
    preparing.value = false
  }
}

function generated() {
  refreshVersion.value += 1
  emit('productionChange')
}
</script>

<template>
  <article class="film-shot-media" :aria-label="`${shot.title}的${label}`">
    <figure v-if="officialUrl && !currentManifest" class="film-official">
      <img v-if="kind === 'image'" :src="officialUrl" :alt="`${shot.title}正式关键帧`" loading="lazy">
      <video v-else :src="officialUrl" controls playsinline preload="metadata" :aria-label="`${shot.title}正式视频`" />
      <figcaption>已确认的{{ label }}</figcaption>
    </figure>
    <fieldset v-if="kind === 'video' && !archived" class="film-video-source" :disabled="locked">
      <legend>视频首帧</legend>
      <label><input v-model="videoSource" type="radio" value="keyframe"> 使用已确认关键帧</label>
      <label><input v-model="videoSource" type="radio" value="script"> 仅使用镜头文案和适用的参考素材</label>
      <p v-if="useKeyframe && !keyframe?.mediaId" class="muted">请先在关键帧步骤确认这个镜头的图片。</p>
    </fieldset>
    <p v-if="mediaError" class="feedback error" role="alert">
      {{ mediaError }}
      <button type="button" class="button secondary" :disabled="locked" @click="emit('productionChange')">刷新制作结果</button>
    </p>
    <button v-if="!currentManifest && !archived && (!useKeyframe || keyframe?.mediaId)" type="button" class="button secondary"
      :disabled="locked" @click="prepare">{{ preparing ? '准备中…' : `准备生成${label}` }}</button>
    <template v-if="currentManifest">
      <DirectorGenerationPlan :key="currentManifest.id" :manifest="currentManifest" :kind="kind" :busy="busy || choosingResult"
        :archived="archived" guided auto-check @busy-change="placingJob = $event"
        @result-ready="generated" />
      <DirectorCandidateGallery :key="`candidate/${currentManifest.id}`" :project-id="project.id" :shot-id="shot.id"
        :manifest-id="currentManifest.id" :guided-kind="kind" :refresh-version="refreshVersion" :archived="archived"
        :busy="busy || placingJob" @busy-change="choosingResult = $event" @selection-changed="emit('productionChange')" />
    </template>
  </article>
</template>

<style scoped>
.film-shot-media { display: grid; gap: 12px; min-width: 0; padding: 12px; border: 1px solid var(--line); border-radius: 9px; }
.film-shot-media > .button { justify-self: start; }
.film-shot-media > p { margin: 0; }
.film-video-source { display: flex; align-items: start; flex-wrap: wrap; gap: 6px 12px; margin: 0; padding: 9px 12px; min-width: 0; border: 1px solid var(--line); border-radius: 7px; }
.film-video-source > label { display: inline-flex; align-items: center; gap: 6px; }
.film-video-source > label input { width: auto; }
.film-video-source > p { flex-basis: 100%; margin: 0; }
.film-official { display: grid; gap: 6px; margin: 0; color: var(--muted); }
.film-official img, .film-official video { display: block; max-width: 100%; max-height: 240px; object-fit: contain; }
</style>
