<script setup lang="ts">
import { computed } from 'vue'
import type { AssetType, CanvasProductionItem, Project } from '../../../shared/domain'
import { shortFilmRequiredAssetIds } from '../../../shared/short-film-assets'
import type { ShortFilmStage } from '../../shortFilmProgress'

const props = defineProps<{ project: Project; stage: ShortFilmStage; production?: CanvasProductionItem[] }>()
const typeLabels: Record<AssetType, string> = {
  character: '角色', look: '外观', location: '场景', prop: '道具', style: '画风',
}
const brief = computed(() => props.project.shortFilm)
const script = computed(() => props.project.versions.find(version => version.id === props.project.approvedScriptId))
const episodeAssets = computed(() => {
  const required = new Set(shortFilmRequiredAssetIds(props.project))
  const media = new Map(props.project.media.map(image => [image.id, image]))
  return props.project.assets.filter(asset => required.has(asset.id) && !asset.archivedAt).map(asset => {
    const approved = asset.versions.find(version => version.id === asset.approvedVersionId)
    const design = asset.versions.at(-1)
    const images = (approved?.mediaIds ?? []).flatMap(id => media.get(id) ?? [])
    return { asset, design, images }
  })
})
const timeline = computed(() => {
  const shots = props.project.shots.filter(shot => shot.scriptVersionId === props.project.approvedScriptId && !shot.archivedAt)
  let elapsed = 0
  return shots.map(shot => {
    const start = elapsed
    elapsed += shot.seconds
    return { shot, start, end: elapsed }
  })
})
const mediaShots = computed(() => {
  const kind = props.stage.key === 'keyframes' ? 'image' : 'video'
  const official = new Map((props.production ?? []).filter(item => item.kind === kind && item.official && item.mediaId)
    .map(item => [item.shotId, item.mediaId]))
  return timeline.value.flatMap(({ shot }) => {
    const id = official.get(shot.id)
    return id ? [{ shot, url: mediaUrl(id, kind) }] : []
  })
})

function mediaUrl(id: string, kind: 'image' | 'video' = 'image') {
  const resource = kind === 'image' ? 'media' : 'videos'
  return `/api/projects/${encodeURIComponent(props.project.id)}/${resource}/${encodeURIComponent(id)}`
}
</script>

<template>
  <div class="film-recap">
    <template v-if="stage.key === 'brief' && brief">
      <strong>{{ project.title }}</strong>
      <p>{{ brief.synopsis }}</p>
      <p class="muted">{{ brief.durationSeconds }} 秒 · {{ brief.aspect }} · {{ brief.visualStyle }} · {{ brief.shotMode === 'scene' ? '每场一镜' : '自动拆分' }}</p>
      <img v-if="brief.referenceMediaId" class="brief-image" :src="mediaUrl(brief.referenceMediaId)" loading="lazy" alt="创作需求参考图">
    </template>
    <template v-else-if="stage.key === 'script' && script">
      <details v-for="(scene, index) in script.scenes" :key="scene.id" :open="index === 0" class="recap-row">
        <summary>{{ scene.title }}</summary>
        <p>{{ scene.text || script.text.slice(scene.start, scene.end) }}</p>
      </details>
      <p v-if="!script.scenes.length">{{ script.text }}</p>
    </template>
    <template v-else-if="stage.key === 'asset-design' || stage.key === 'asset-images'">
      <p v-if="!episodeAssets.length" class="muted">本集没有必需资产。</p>
      <article v-for="{ asset, design, images } in episodeAssets" :key="asset.id" class="recap-row">
        <h3><small>{{ typeLabels[asset.type] }}</small> {{ asset.name }}</h3>
        <p v-if="stage.key === 'asset-design'">{{ design?.description }}</p>
        <div v-else class="recap-gallery">
          <a v-for="(image, index) in images" :key="image.id" :href="mediaUrl(image.id)" target="_blank" rel="noopener">
            <img :src="mediaUrl(image.id)" :alt="`${asset.name}参考图 ${index + 1}`" loading="lazy">
          </a>
        </div>
      </article>
    </template>
    <template v-else-if="stage.key === 'storyboard'">
      <details v-for="({ shot, start, end }, index) in timeline" :key="shot.id" :open="index === 0" class="recap-row">
        <summary>{{ shot.title }} <small>{{ start }}–{{ end }} 秒</small></summary>
        <p>{{ shot.description }}</p>
        <p v-if="shot.composition">{{ shot.composition }}</p>
      </details>
    </template>
    <template v-else-if="stage.key === 'keyframes' || stage.key === 'videos'">
      <p v-if="!production" class="muted">正在读取已确认的镜头结果…</p>
      <div v-else class="recap-gallery">
        <figure v-for="{ shot, url } in mediaShots" :key="shot.id">
          <a v-if="stage.key === 'keyframes'" :href="url" target="_blank" rel="noopener">
            <img :src="url" :alt="`${shot.title}关键帧`" loading="lazy">
          </a>
          <video v-else controls playsinline preload="none" :src="url" :aria-label="`${shot.title}分镜视频`" />
          <figcaption>{{ shot.title }} · {{ shot.seconds }} 秒</figcaption>
        </figure>
      </div>
    </template>
  </div>
</template>

<style scoped>
.film-recap { display: grid; gap: 10px; min-width: 0; overflow-wrap: anywhere; }
.film-recap p { margin: 0; white-space: pre-wrap; line-height: 1.65; }
.brief-image { max-width: min(180px, 100%); max-height: 140px; object-fit: contain; }
.recap-row { min-width: 0; padding-block: 8px; border-top: 1px solid var(--line); }
.recap-row:first-child { border-top: 0; }
.recap-row h3, .recap-row summary { margin: 0; font-size: .95rem; font-weight: 600; }
.recap-row summary { cursor: pointer; }
.recap-row p, .recap-gallery { margin-top: 7px; }
.recap-row small { color: var(--muted); font-weight: 400; }
.recap-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(170px, 100%), 1fr)); gap: 10px; }
.recap-gallery figure { min-width: 0; margin: 0; }
.recap-gallery img, .recap-gallery video { display: block; width: 100%; aspect-ratio: 16/10; object-fit: contain; background: var(--shell); border-radius: 6px; }
.recap-gallery figcaption { margin-top: 5px; font-size: .85rem; }
</style>
