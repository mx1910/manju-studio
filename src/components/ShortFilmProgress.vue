<script setup lang="ts">
import { Check } from '@lucide/vue'
import type { ShortFilmStage } from '../shortFilmProgress'

defineProps<{ stages: ShortFilmStage[]; activeKey: ShortFilmStage['key']; busy: boolean }>()
const emit = defineEmits<{ stage: [key: ShortFilmStage['key']] }>()

const labels: Record<ShortFilmStage['status'], string> = {
  complete: '已确认', current: '待确认', pending: '待开始', optional: '可补做',
}
</script>

<template>
  <nav class="film-progress" aria-label="单集制作进度">
    <ol class="film-steps" role="list">
      <li v-for="(stage, index) in stages" :key="stage.key" :data-status="stage.status"
        :class="{ 'film-step-active': stage.key === activeKey }">
        <button type="button" :disabled="busy || stage.status === 'pending'" :aria-current="stage.key === activeKey ? 'step' : undefined"
          @click="emit('stage', stage.key)">
          <span class="step-icon" aria-hidden="true"><Check v-if="stage.status === 'complete'" :size="13" /><template v-else>{{ index + 1 }}</template></span>
          <span>{{ stage.label }}</span>
          <span class="step-status">{{ labels[stage.status] }}</span>
        </button>
      </li>
    </ol>
  </nav>
</template>

<style scoped>
.film-steps { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 7px; margin: 0; padding: 0; list-style: none; }
.film-steps li { min-width: 0; }
.film-steps button { display: grid; grid-template-columns: 24px minmax(0,1fr); align-items: center; gap: 2px 7px; min-width: 0; width: 100%;
  height: 100%; padding: 8px; text-align: start; color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; font: inherit; font-size: 13px; cursor: pointer; }
.film-steps button:disabled { cursor: default; }
.film-step-active button { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 11%, var(--panel)); }
.step-icon { grid-row: span 2; display: grid; place-items: center; width: 23px; height: 23px; border: 1px solid var(--line);
  border-radius: 6px; color: var(--muted); font-size: 11px; }
[data-status='complete'] .step-icon { color: #abdfcf; border-color: #476760; }
.film-step-active .step-icon { background: var(--accent); color: var(--shell); border-color: var(--accent); }
.step-status { grid-column: 2; color: var(--muted); font-size: 11px; }
@media (max-width: 600px) { .film-steps { grid-template-columns: repeat(2,minmax(0,1fr)); } }
</style>
