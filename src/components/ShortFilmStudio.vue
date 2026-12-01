<script setup lang="ts">
import { ArrowRight } from '@lucide/vue'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import type { AssetVersionReference, FinalVideoPlan, Project, ShortFilmBriefInput, ShortFilmCheckpointStage } from '../../shared/domain'
import { deriveShortFilmProgress, type ShortFilmStage } from '../shortFilmProgress'
import type { FilmRevision, FilmRevisionTarget } from '../shortFilmRevision'
import { useCanvasProduction } from '../useCanvasProduction'
import FilmAssetsStage from './shortfilm/FilmAssetsStage.vue'
import FilmBriefStage from './shortfilm/FilmBriefStage.vue'
import FilmRevisionComposer from './shortfilm/FilmRevisionComposer.vue'
import FilmShotsStage from './shortfilm/FilmShotsStage.vue'
import ProjectFinalVideo from './ProjectFinalVideo.vue'
import ShortFilmProgress from './ShortFilmProgress.vue'
import ScriptDraftReview from './ScriptDraftReview.vue'

const props = defineProps<{
  project: Project
  busy: boolean
  textModel?: string
  modelSettings: boolean
  proposeBrief: (instruction?: string) => Promise<void>
  refreshProject: () => Promise<void>
}>()
const emit = defineEmits<{
  save: [input: ShortFilmBriefInput]
  resume: []
  prepareAssets: []
  createShots: []
  checkpoint: [stage: ShortFilmCheckpointStage]
  approve: [versionId: string]
  revise: [input: { baseVersionId: string; text: string }]
  applyRevision: [suggestion: FilmRevision, revision: number]
  uploadReference: [file: File]
  removeReference: []
  settings: []
  projectChange: [project: Project]
}>()
const { production, productionError, refreshProduction } = useCanvasProduction(() => props.project, true)
const viewed = shallowRef<ShortFilmStage['key']>()
const heading = useTemplateRef<HTMLHeadingElement>('stepHeading')
const finalVideoPlan = shallowRef<FinalVideoPlan>()
const exportedPlanHash = shallowRef<string>()
watch(() => JSON.stringify(props.project.shotRevisionIds), () => {
  finalVideoPlan.value = undefined
  exportedPlanHash.value = undefined
})
const assetTarget = shallowRef<AssetVersionReference | null>(null)
const shotTarget = shallowRef<string | null>(null)
const briefDirty = shallowRef(false)
const scriptEditing = shallowRef(false)
const panelBusy = shallowRef(false)
const revising = shallowRef(false)
const locked = computed(() => props.busy || revising.value || Boolean(props.project.archivedAt))
const changing = computed(() => locked.value || panelBusy.value || briefDirty.value || scriptEditing.value)
const brief = computed(() => props.project.shortFilm)
const progress = computed(() => deriveShortFilmProgress(props.project, {
  briefConfirmed: Boolean(brief.value?.confirmedAt), production: production.value,
  finalVideoPlan: finalVideoPlan.value, exportedPlanHash: exportedPlanHash.value,
}))
const current = computed(() => progress.value.current ?? progress.value.stages.at(-1)!)
const active = computed(() => progress.value.stages.find(stage => stage.key === viewed.value && stage.status !== 'pending') ?? current.value)
const activeIndex = computed(() => progress.value.stages.indexOf(active.value) + 1)
const checkpoint = computed<ShortFilmCheckpointStage | undefined>(() => {
  const key = active.value.key
  if (key !== 'brief' && key !== 'script' && key !== 'export') return key
})
const target = computed<FilmRevisionTarget | undefined>(() => {
  if (active.value.key === 'brief') return !brief.value?.confirmedAt ? { kind: 'brief', label: '当前需求' } : undefined
  if (active.value.key === 'script') {
    const version = props.project.versions.at(-1)
    if (version) return { kind: 'script', label: '当前剧本', versionId: version.id }
  }
  if ((active.value.key === 'asset-design' || active.value.key === 'asset-images') && assetTarget.value) {
    const selected = props.project.assets.find(asset => asset.id === assetTarget.value?.assetId && !asset.archivedAt)
    if (selected) return { kind: 'asset', label: selected.name, ...assetTarget.value }
  }
  if (active.value.key === 'storyboard' || active.value.key === 'keyframes' || active.value.key === 'videos') {
    const shot = props.project.shots.find(item => item.id === shotTarget.value && !item.archivedAt)
    if (shot) return { kind: 'shot', label: shot.title, shotId: shot.id }
  }
})
const noTarget = computed(() => {
  if (active.value.key === 'brief') return '已确认需求。可在上方直接编辑。'
  if (active.value.key === 'script') return '剧本就绪后可提交修改要求。'
  if (active.value.key === 'asset-design' || active.value.key === 'asset-images') return '选择要修改的角色、场景或道具。'
  return '选择要修改的镜头。'
})

watch(() => active.value.key, async () => {
  assetTarget.value = null
  shotTarget.value = null
  briefDirty.value = false
  scriptEditing.value = false
  panelBusy.value = false
  await nextTick()
  heading.value?.focus()
}, { flush: 'pre' })

function viewStage(key: ShortFilmStage['key']) {
  if (!changing.value) viewed.value = key === current.value.key ? undefined : key
}

function saveBrief(input: ShortFilmBriefInput) {
  if (input.confirm) viewed.value = undefined
  emit('save', input)
}

function approve(versionId: string) {
  viewed.value = undefined
  emit('approve', versionId)
}

function advance() {
  if (!checkpoint.value || changing.value || !active.value.ready || active.value.status !== 'current') return
  viewed.value = undefined
  emit('checkpoint', checkpoint.value)
}
</script>

<template>
  <div v-if="brief" class="film-workspace">
    <ShortFilmProgress :stages="progress.stages" :active-key="active.key" :busy="changing" @stage="viewStage" />
    <p v-if="productionError" class="feedback error" role="alert">{{ productionError }}
      <button class="button secondary" type="button" :disabled="locked" @click="refreshProduction">重试</button>
    </p>
    <section class="film-step" aria-labelledby="current-film-step" :aria-busy="locked || panelBusy">
      <header class="film-step-header">
        <div>
          <span class="step-count">第 {{ activeIndex }} / {{ progress.stages.length }} 步</span>
          <h2 id="current-film-step" ref="stepHeading" tabindex="-1">{{ active.label }}</h2>
        </div>
        <button v-if="active.key !== current.key" class="button secondary" type="button"
          :disabled="changing" @click="viewStage(current.key)">返回当前步骤</button>
      </header>
      <p v-if="active.key !== 'brief'" class="film-step-description muted">{{ active.description }}</p>

      <FilmBriefStage v-if="active.key === 'brief'" :project="project" :busy="locked"
        @save="saveBrief" @dirty="briefDirty = $event" @upload-reference="emit('uploadReference', $event)" @remove-reference="emit('removeReference')" />

      <template v-else-if="active.key === 'script'">
        <ScriptDraftReview v-if="project.versions.length" :project="project" :busy="locked" confirm-label="确认并继续"
          @approve="approve" @revise="emit('revise', $event)" @editing="scriptEditing = $event" />
        <button v-else class="button primary film-step-action" type="button" :disabled="locked" @click="emit('resume')">
          {{ busy ? '正在准备…' : brief.sourceMode === 'import' ? '继续导入剧本' : '生成剧本草案' }}
        </button>
      </template>

      <template v-else-if="active.key === 'asset-design' || active.key === 'asset-images'">
        <button v-if="active.key === 'asset-design' && !active.ready" class="button primary film-step-action" type="button"
          :disabled="locked" @click="emit('prepareAssets')">{{ busy ? '正在准备…' : '一键准备全部资产草案' }}</button>
        <FilmAssetsStage v-else :key="active.key" :project="project" :busy="locked" :stage="active.key" :refresh-project="refreshProject"
          @select-asset="assetTarget = $event" @busy-change="panelBusy = $event" @project-change="emit('projectChange', $event)" />
      </template>

      <template v-else-if="active.key === 'storyboard' || active.key === 'keyframes' || active.key === 'videos'">
        <button v-if="active.key === 'storyboard' && !active.ready" class="button primary film-step-action" type="button"
          :disabled="locked" @click="emit('createShots')">{{ busy ? '正在准备…' : '生成分镜草案' }}</button>
        <FilmShotsStage v-else :key="active.key" :project="project" :busy="locked" :stage="active.key" :production="production"
          @select-shot="shotTarget = $event" @busy-change="panelBusy = $event" @project-change="emit('projectChange', $event)"
          @production-change="refreshProduction" />
      </template>

      <ProjectFinalVideo v-else :project="project" :busy="locked" allow-preview
        @open-director="viewStage('videos')" @plan-change="finalVideoPlan = $event" @exported="exportedPlanHash = $event" />

      <div v-if="checkpoint && active.status === 'current' && active.ready" class="film-step-actions">
        <button type="button" class="button primary" :disabled="changing" @click="advance">
          确认并继续 <ArrowRight :size="16" aria-hidden="true" />
        </button>
      </div>
    </section>

    <FilmRevisionComposer v-if="active.key !== 'export'" :project-id="project.id" :revision="project.revision"
      :target="target" :unavailable="noTarget" :text-model="textModel" :model-settings="modelSettings"
      :busy="props.busy || panelBusy || briefDirty || scriptEditing || Boolean(project.archivedAt)" :propose-brief="proposeBrief"
      @apply="(suggestion, revision) => emit('applyRevision', suggestion, revision)" @settings="emit('settings')" @pending="revising = $event" />
  </div>
</template>

<style scoped>
.film-workspace { display: grid; align-content: start; gap: 15px; min-width: 0; max-width: 1160px; width: 100%; margin-inline: auto; }
.film-step { display: grid; gap: 14px; min-width: 0; padding: clamp(14px, 2.4vw, 24px); border: 1px solid var(--line); border-radius: 12px; background: var(--panel); }
.film-step-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.step-count { color: var(--muted); font-size: 12px; }
.film-step-header h2 { margin: 4px 0 0; font-size: 1.35rem; }
.film-step-description { margin: 0; }
.film-step-actions { display: flex; justify-content: flex-end; }
.film-step-action { justify-self: start; }
</style>
