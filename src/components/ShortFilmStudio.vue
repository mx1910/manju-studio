<script setup lang="ts">
import { ArrowRight, Check } from '@lucide/vue'
import { computed, reactive, shallowRef, useTemplateRef, watch } from 'vue'
import { shortFilmDuration, shortFilmStyleLimit, shortFilmSynopsisLimit } from '../../shared/domain'
import type { FinalVideoPlan, Project, ShortFilmBriefInput } from '../../shared/domain'
import type { ShortFilmStage } from '../shortFilmProgress'
import { useCanvasProduction } from '../useCanvasProduction'
import ProjectFinalVideo from './ProjectFinalVideo.vue'
import ShortFilmProgress from './ShortFilmProgress.vue'

const props = defineProps<{ project: Project; busy: boolean }>()
const emit = defineEmits<{
  save: [input: ShortFilmBriefInput]
  resume: []
  prepareAssets: []
  createShots: []
  navigate: [destination: 'script' | 'assets' | 'director']
}>()
const brief = computed(() => props.project.shortFilm)
const confirmed = computed(() => Boolean(brief.value?.confirmedAt))
const form = reactive({
  title: '',
  synopsis: '',
  durationSeconds: shortFilmDuration.default as number | '',
  aspect: '9:16' as ShortFilmBriefInput['aspect'],
  visualStyle: '',
})
const changed = computed(() => form.title.trim() !== props.project.title || form.synopsis.trim() !== brief.value?.synopsis
  || form.durationSeconds !== brief.value?.durationSeconds || form.aspect !== brief.value?.aspect
  || form.visualStyle.trim() !== brief.value?.visualStyle)
const valid = computed(() => Boolean(form.title.trim() && form.synopsis.trim() && form.visualStyle.trim()
  && Number.isInteger(form.durationSeconds) && Number(form.durationSeconds) >= shortFilmDuration.min
  && Number(form.durationSeconds) <= shortFilmDuration.max))
const formPanel = useTemplateRef('formPanel')
const exportPanel = useTemplateRef('exportPanel')
const { production, productionError, refreshProduction } = useCanvasProduction(() => props.project)
const finalVideoPlan = shallowRef<FinalVideoPlan>()
const exportedPlanHash = shallowRef<string>()

watch([brief, () => props.project.title], ([saved, title]) => {
  if (!saved) return
  Object.assign(form, {
    title, synopsis: saved.synopsis, durationSeconds: saved.durationSeconds, aspect: saved.aspect, visualStyle: saved.visualStyle,
  })
}, { immediate: true })

function save(confirm: boolean) {
  if (props.busy || !valid.value || typeof form.durationSeconds !== 'number') return
  emit('save', {
    revision: props.project.revision, title: form.title.trim(), synopsis: form.synopsis.trim(), durationSeconds: form.durationSeconds,
    aspect: form.aspect, visualStyle: form.visualStyle.trim(), confirm,
  })
}

function openStage(stage: ShortFilmStage) {
  if (stage.key === 'brief') {
    formPanel.value?.focus()
  } else if (stage.key === 'export') {
    exportPanel.value?.focus()
  } else if (stage.key === 'script' && !props.project.versions.length) {
    emit('resume')
  } else if (stage.key === 'asset-design' && stage.status === 'current') {
    emit('prepareAssets')
  } else if (stage.key === 'storyboard' && stage.status === 'current') {
    emit('createShots')
  } else if (stage.destination !== 'overview') {
    emit('navigate', stage.destination)
  }
}
</script>

<template>
  <div v-if="brief" class="film-workspace">
    <ShortFilmProgress :project="project" :busy="busy" :production="production" :final-video-plan="finalVideoPlan"
      :exported-plan-hash="exportedPlanHash" @stage="openStage" />
    <p v-if="productionError" class="feedback error" role="alert">{{ productionError }}
      <button class="button secondary" type="button" :disabled="busy" @click="refreshProduction">重试</button>
    </p>
    <section ref="formPanel" tabindex="-1" class="film-card" aria-labelledby="film-brief-heading">
      <header class="film-card-header">
        <h2 id="film-brief-heading">创作需求</h2>
        <span v-if="confirmed && !changed" class="film-confirmed"><Check :size="16" aria-hidden="true" /> 已确认</span>
      </header>
      <form class="film-form" @submit.prevent="save(true)">
        <label>短片标题<input v-model="form.title" required maxlength="120" :disabled="busy"></label>
        <label>故事梗概<textarea v-model="form.synopsis" required rows="4" :maxlength="shortFilmSynopsisLimit" :disabled="busy" /></label>
        <div class="film-format">
          <label>目标时长（秒）<input v-model.number="form.durationSeconds" required type="number"
            :min="shortFilmDuration.min" :max="shortFilmDuration.max" step="1" :disabled="busy"></label>
          <label>画幅
            <select v-model="form.aspect" :disabled="busy">
              <option value="9:16">9:16 竖屏</option>
              <option value="16:9">16:9 横屏</option>
              <option value="1:1">1:1 方形</option>
            </select>
          </label>
          <label>视觉风格<input v-model="form.visualStyle" required :maxlength="shortFilmStyleLimit" :disabled="busy"
            placeholder="例如，纸艺定格动画"></label>
        </div>
        <details class="film-source">
          <summary>{{ brief.sourceMode === 'import' ? '查看原始剧本' : '查看原始创意' }}</summary>
          <pre>{{ brief.sourceText }}</pre>
        </details>
        <div class="film-actions">
          <button v-if="changed" type="button" class="button secondary" :disabled="busy || !valid" @click="save(false)">保存需求</button>
          <button v-if="!confirmed || changed" class="button primary" type="submit" :disabled="busy || !valid">
            {{ project.versions.length ? '确认需求' : '确认并准备剧本' }} <ArrowRight :size="16" aria-hidden="true" />
          </button>
          <button v-else-if="!project.versions.length" class="button primary" type="button" :disabled="busy" @click="emit('resume')">
            {{ brief.sourceMode === 'import' ? '继续导入剧本' : '继续生成草稿' }} <ArrowRight :size="16" aria-hidden="true" />
          </button>
        </div>
      </form>
    </section>
    <div v-if="project.approvedScriptId" ref="exportPanel" tabindex="-1">
      <ProjectFinalVideo :project="project" :busy="busy" @open-director="emit('navigate', 'director')"
        @plan-change="finalVideoPlan = $event" @exported="exportedPlanHash = $event" />
    </div>
  </div>
</template>

<style scoped>
.film-workspace { display: grid; gap: 20px; }
.film-card { display: grid; gap: 14px; min-width: 0; padding: clamp(16px, 2.5vw, 25px); border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
.film-card-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.film-card-header h2 { margin: 0; font-size: 20px; }
.film-confirmed { display: flex; align-items: center; gap: 6px; color: #abdfcf; }
.film-form { display: grid; gap: 15px; }
.film-form textarea, .film-source pre { line-height: 1.65; }
.film-format { display: grid; grid-template-columns: minmax(118px, .65fr) minmax(148px, .75fr) minmax(0, 1.6fr); gap: 12px; }
.film-source summary { cursor: pointer; color: var(--muted); width: fit-content; }
.film-source pre { max-height: 180px; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; font: inherit; }
.film-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 9px; }
.film-actions:empty { display: none; }
@media (max-width: 700px) { .film-format { grid-template-columns: repeat(2, minmax(0, 1fr)); } .film-format > :last-child { grid-column: 1 / -1; } }
</style>
