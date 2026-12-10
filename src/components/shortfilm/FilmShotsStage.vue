<script setup lang="ts">
import { Check, Film, Image as ImageIcon } from '@lucide/vue'
import { computed, shallowRef, useId, watch } from 'vue'
import type { CanvasProductionItem, Project } from '../../../shared/domain'
import FilmShotMedia from './FilmShotMedia.vue'

const props = defineProps<{
  project: Project
  busy: boolean
  textModel?: string
  stage: 'storyboard' | 'keyframes' | 'videos'
  production?: CanvasProductionItem[]
}>()
const emit = defineEmits<{
  selectShot: [shotId: string | null]
  projectChange: [project: Project]
  productionChange: []
  busyChange: [busy: boolean]
}>()

const headingId = useId()
const selectedId = shallowRef('')
const thumbBusy = shallowRef(false)
const stageLabel = computed(() => ({ storyboard: '分镜脚本', keyframes: '分镜关键帧', videos: '分镜视频' })[props.stage])
const mediaKind = computed(() => props.stage === 'keyframes' ? 'image' : props.stage === 'videos' ? 'video' : undefined)
const version = computed(() => props.project.versions.find(item => item.id === props.project.approvedScriptId))
const scenes = computed(() => new Map(version.value?.scenes.map(scene => [scene.id, scene])))
const assets = computed(() => new Map(props.project.assets.map(asset => [asset.id, asset])))
const shots = computed(() => props.project.shots.filter(shot => shot.scriptVersionId === props.project.approvedScriptId && !shot.archivedAt))
const production = computed(() => {
  const formal = new Map<string, CanvasProductionItem>()
  const latest = new Map<string, CanvasProductionItem>()
  for (const item of props.production ?? []) {
    const key = `${item.shotId}/${item.kind}`
    if (item.official && item.mediaId) {
      formal.set(key, item)
    } else if (!latest.has(key)) {
      latest.set(key, item)
    }
  }
  return { formal, latest }
})
const timeline = computed(() => {
  let elapsed = 0
  return shots.value.map((shot, index) => {
    const start = elapsed
    elapsed += shot.seconds
    const keyframe = production.value.formal.get(`${shot.id}/image`)
    const output = mediaKind.value ? production.value.formal.get(`${shot.id}/${mediaKind.value}`) : undefined
    const latest = mediaKind.value ? production.value.latest.get(`${shot.id}/${mediaKind.value}`) : undefined
    return { shot, number: index + 1, start, end: elapsed, keyframe, output, latest }
  })
})
const selected = computed(() => timeline.value.find(item => item.shot.id === selectedId.value)
  ?? (mediaKind.value ? timeline.value.find(item => !item.output) : undefined) ?? timeline.value[0])
const selectedScene = computed(() => selected.value && scenes.value.get(selected.value.shot.sceneId))
const sourceText = computed(() => {
  const range = selected.value?.shot.sourceRange
  return range ? version.value?.text.slice(range.start, range.end) : selectedScene.value?.text
})
const totalSeconds = computed(() => timeline.value.at(-1)?.end ?? 0)
const finishedCount = computed(() => timeline.value.filter(item => item.output).length)
const bindingLabels = computed(() => selected.value?.shot.bindings.map(binding => ({
  id: binding.assetId,
  name: assets.value.get(binding.assetId)?.name ?? '资产',
})) ?? [])
const stateLabel: Record<CanvasProductionItem['state'], string> = {
  queued: '等待生成', running: '生成中', succeeded: '待确认', failed: '生成失败', uncertain: '待核对', cancelled: '已取消',
}

watch([() => props.stage, () => props.project.approvedScriptId], () => {
  selectedId.value = ''
  thumbBusy.value = false
})
watch(() => selected.value?.shot.id, id => emit('selectShot', id ?? null), { immediate: true })

function changeBusy(value: boolean) {
  thumbBusy.value = value
  emit('busyChange', value)
}

function mediaUrl(id: string, kind: 'image' | 'video') {
  const resource = kind === 'image' ? 'media' : 'videos'
  return `/api/projects/${encodeURIComponent(props.project.id)}/${resource}/${encodeURIComponent(id)}`
}
</script>

<template>
  <section class="film-shots" :aria-labelledby="headingId">
    <header class="film-shot-heading">
      <h3 :id="headingId">{{ stageLabel }}</h3>
      <p v-if="timeline.length" class="muted">
        <template v-if="mediaKind">{{ finishedCount }} / {{ timeline.length }} 个镜头已确认</template>
        <template v-else>{{ timeline.length }} 个镜头 · 共 {{ totalSeconds }} 秒</template>
      </p>
    </header>
    <p v-if="!selected" class="muted">当前剧本还没有分镜。</p>
    <template v-else>
      <ul class="film-shot-list" aria-label="镜头顺序">
        <li v-for="item in timeline" :key="item.shot.id">
          <button type="button" class="film-shot-choice" :aria-pressed="selected.shot.id === item.shot.id"
            :disabled="busy || thumbBusy" @click="selectedId = item.shot.id">
            <img v-if="item.output?.mediaId && item.output.kind === 'image'"
              :src="mediaUrl(item.output.mediaId, 'image')" alt="" loading="lazy">
            <span class="film-shot-number">{{ item.number }}</span>
            <span class="film-shot-choice-text">
              <strong>{{ item.shot.title }}</strong>
              <span>{{ item.start }}–{{ item.end }} 秒</span>
            </span>
            <span v-if="mediaKind" class="film-shot-state">
              <Check v-if="item.output" :size="16" aria-hidden="true" />
              <component v-else :is="mediaKind === 'image' ? ImageIcon : Film" :size="16" aria-hidden="true" />
              {{ item.output ? '已确认' : item.latest ? stateLabel[item.latest.state] : '待生成' }}
            </span>
          </button>
        </li>
      </ul>
      <article v-if="!mediaKind" class="film-shot-detail" :aria-label="`镜头 ${selected.number} 的分镜内容`">
        <header class="film-shot-heading">
          <h4>镜头 {{ selected.number }} · {{ selected.shot.title }}</h4>
          <p class="muted">{{ selected.shot.seconds }} 秒 · {{ selected.shot.aspect }}</p>
        </header>
        <dl class="shot-breakdown">
          <div v-if="selectedScene"><dt>场景</dt><dd>{{ selectedScene.title }}</dd></div>
          <div><dt>画面与动作</dt><dd>{{ selected.shot.description }}</dd></div>
          <div v-if="selected.shot.composition"><dt>构图、运镜与声音</dt><dd>{{ selected.shot.composition }}</dd></div>
          <div v-if="bindingLabels.length">
            <dt>已绑定素材</dt>
            <dd><ul class="film-shot-assets"><li v-for="binding in bindingLabels" :key="binding.id">{{ binding.name }}</li></ul></dd>
          </div>
        </dl>
        <details v-if="sourceText" class="film-shot-source">
          <summary>对应剧本原文</summary>
          <p>{{ sourceText }}</p>
        </details>
      </article>
      <FilmShotMedia v-else :key="`${selected.shot.id}/${mediaKind}`" :project="project" :shot="selected.shot"
        :kind="mediaKind" :busy="busy" :keyframe="selected.keyframe" :official="selected.output" :text-model="textModel"
        @project-change="emit('projectChange', $event)" @production-change="emit('productionChange')"
        @busy-change="changeBusy" />
    </template>
  </section>
</template>

<style scoped>
.film-shots { display: grid; gap: 14px; min-width: 0; }
.film-shot-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 12px; }
.film-shot-heading h3, .film-shot-heading h4, .film-shot-heading p { margin: 0; }
.film-shot-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: 6px; list-style: none; padding: 0; margin: 0; }
.film-shot-choice { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 54px; padding: 7px 10px; color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; text-align: start; }
.film-shot-choice[aria-pressed="true"] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 11%, var(--panel)); }
.film-shot-choice:not([aria-pressed="true"]):hover:not(:disabled) { border-color: var(--muted); }
.film-shot-number { display: grid; place-items: center; flex: none; min-width: 25px; height: 25px; color: var(--accent); border: 1px solid var(--line); border-radius: 6px; font-variant-numeric: tabular-nums; }
.film-shot-choice img { width: 36px; height: 36px; object-fit: cover; border-radius: 4px; }
.film-shot-choice-text { display: grid; flex: 1; min-width: 0; gap: 2px; overflow-wrap: anywhere; }
.film-shot-choice-text > span, .film-shot-state { color: var(--muted); font-size: .8em; }
.film-shot-state { display: inline-flex; flex-shrink: 0; align-items: center; gap: 4px; }
.film-shot-detail { display: grid; gap: 12px; padding: 12px; border: 1px solid var(--line); border-radius: 9px; }
.shot-breakdown { display: grid; gap: 8px; margin: 0; }
.shot-breakdown > div { display: grid; grid-template-columns: minmax(0, 112px) minmax(0, 1fr); gap: 8px; min-width: 0; }
.shot-breakdown dt, .film-shot-source summary { color: var(--muted); }
.shot-breakdown dd, .film-shot-source p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; }
.film-shot-source summary { cursor: pointer; }
.film-shot-source p { padding-top: 8px; }
.film-shot-assets { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 0; margin: 0; list-style: none; }
.film-shot-assets li { padding: 2px 6px; border: 1px solid var(--line); border-radius: 5px; }
@media (max-width: 540px) { .shot-breakdown > div { grid-template-columns: 1fr; gap: 3px; } }
</style>
