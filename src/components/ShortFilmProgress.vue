<script setup lang="ts">
import { ArrowRight, Check } from '@lucide/vue'
import { computed, useId } from 'vue'
import type { CanvasProductionItem, FinalVideoPlan, Project } from '../../shared/domain'
import { deriveShortFilmProgress, type ShortFilmStage } from '../shortFilmProgress'

const props = defineProps<{
  project: Project
  busy: boolean
  production?: CanvasProductionItem[]
  finalVideoPlan?: FinalVideoPlan
  exportedPlanHash?: string
}>()
const emit = defineEmits<{ stage: [stage: ShortFilmStage] }>()
const id = useId()
const progress = computed(() => deriveShortFilmProgress(props.project, {
  briefConfirmed: Boolean(props.project.shortFilm?.confirmedAt),
  production: props.production,
  finalVideoPlan: props.finalVideoPlan,
  exportedPlanHash: props.exportedPlanHash,
}))
const statusLabels: Record<ShortFilmStage['status'], string> = {
  complete: '已完成', current: '当前步骤', pending: '待开始', optional: '可选',
}

function canRevisit(stage: ShortFilmStage) {
  return stage.status === 'complete' || stage.status === 'optional'
}
</script>

<template>
  <section class="film-progress" :aria-labelledby="`${id}-heading`">
    <h2 :id="`${id}-heading`">单集制作进度</h2>
    <ol class="film-steps" role="list">
      <li v-for="(stage, index) in progress.stages" :key="stage.key" class="film-step" :data-status="stage.status"
        :aria-current="stage.status === 'current' ? 'step' : undefined">
        <span class="step-number" aria-hidden="true">
          <Check v-if="stage.status === 'complete'" :size="14" />
          <template v-else>{{ index + 1 }}</template>
        </span>
        <div class="step-label">
          <button v-if="canRevisit(stage)" class="step-link" type="button" :disabled="busy || Boolean(project.archivedAt)"
            :aria-describedby="`${id}-${stage.key}-status`" @click="emit('stage', stage)">{{ stage.label }}</button>
          <strong v-else>{{ stage.label }}</strong>
          <span :id="`${id}-${stage.key}-status`" class="step-status">{{ statusLabels[stage.status] }}</span>
        </div>
      </li>
    </ol>
    <div v-if="progress.current" class="film-next">
      <p class="film-next-copy" role="status">{{ progress.current.description }}</p>
      <button type="button" class="button primary" :disabled="busy || Boolean(project.archivedAt)"
        @click="emit('stage', progress.current)">
        {{ progress.current.actionLabel }} <ArrowRight :size="16" aria-hidden="true" />
      </button>
    </div>
    <p v-else class="film-next-copy" role="status">当前版本的成片已导出。</p>
  </section>
</template>

<style scoped>
.film-progress { display: grid; gap: 14px; min-width: 0; padding: clamp(12px, 2vw, 20px); border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
.film-progress h2 { margin: 0; font-size: 18px; }
.film-steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 132px), 1fr)); gap: 7px; margin: 0; padding: 0; list-style: none; }
.film-step { position: relative; display: flex; align-items: center; min-height: 60px; min-width: 0; gap: 8px; padding: 8px; border: 1px solid var(--line); border-radius: 8px; }
.film-step[data-status='current'] { border-color: color-mix(in srgb, var(--accent) 66%, var(--line)); background: color-mix(in srgb, var(--accent) 9%, var(--panel)); }
.film-step[data-status='current'] .step-number { color: var(--shell); background: var(--accent); border-color: var(--accent); }
.film-step[data-status='current'] .step-status { color: var(--accent); }
.film-step[data-status='complete'] .step-number { color: #beefe1; border-color: #476760; }
.film-step:has(.step-link:hover:not(:disabled)), .film-step:has(.step-link:focus-visible) { border-color: var(--accent); }
.step-number { flex: none; display: grid; place-items: center; width: 23px; height: 23px; border-radius: 6px; border: 1px solid #444653; color: var(--muted); font-weight: 650; font-size: 11px; }
.step-label { display: grid; min-width: 0; gap: 3px; }
.step-label strong, .step-link { color: var(--ink); font-size: 13px; font-weight: 650; overflow-wrap: anywhere; }
.step-link { width: fit-content; padding: 0; border: 0; text-align: start; background: transparent; cursor: pointer; }
.step-link:not(:disabled)::after { position: absolute; inset: 0; content: ''; }
.step-status { color: var(--muted); font-size: 11px; }
.film-next { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 9px 16px; }
.film-next-copy { margin: 0; color: var(--muted); line-height: 1.55; }
.film-next .button { max-width: 100%; }
</style>
