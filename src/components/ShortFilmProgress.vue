<script setup lang="ts">
import { Check, ChevronDown } from '@lucide/vue'
import { computed, useTemplateRef } from 'vue'
import type { ShortFilmStage } from '../shortFilmProgress'

const props = defineProps<{ stages: ShortFilmStage[]; activeKey: ShortFilmStage['key'] }>()
const emit = defineEmits<{ stage: [key: ShortFilmStage['key']] }>()
const directory = useTemplateRef<HTMLDetailsElement>('directory')
const current = computed(() => props.stages.find(stage => stage.key === props.activeKey)!)
const completeCount = computed(() => props.stages.filter(stage => stage.status === 'complete').length)

function jump(key: ShortFilmStage['key']) {
  if (directory.value) directory.value.open = false
  emit('stage', key)
}

function closeDirectory() {
  if (!directory.value?.open) return
  directory.value.open = false
  directory.value.querySelector('summary')?.focus()
}

const labels: Record<ShortFilmStage['status'], string> = {
  complete: '已确认', current: '待确认', pending: '待开始', optional: '可补做',
}
</script>

<template>
  <nav class="film-progress" aria-label="单集制作进度">
    <div class="film-progress-head">
      <button type="button" class="film-location" @click="jump(activeKey)">
        {{ current.status === 'complete' ? '已完成' : '当前步骤' }} · {{ current.label }}
      </button>
      <details ref="directory" class="film-directory" @keydown.esc="closeDirectory">
        <summary>步骤目录 <ChevronDown :size="15" aria-hidden="true" /></summary>
    <ol class="film-steps" role="list">
      <li v-for="(stage, index) in stages" :key="stage.key" :data-status="stage.status"
        :class="{ 'film-step-active': stage.key === activeKey }">
        <button type="button" :disabled="stage.status === 'pending'" :aria-current="stage.key === activeKey ? 'step' : undefined"
          @click="jump(stage.key)">
          <span class="step-icon" aria-hidden="true"><Check v-if="stage.status === 'complete'" :size="13" /><template v-else>{{ index + 1 }}</template></span>
          <span>{{ stage.label }}</span>
          <span class="step-status">{{ labels[stage.status] }}</span>
        </button>
      </li>
    </ol>
      </details>
    </div>
    <div class="film-progress-track" :aria-label="`已确认 ${completeCount} / ${stages.length} 步`" role="img">
      <span v-for="stage in stages" :key="stage.key" :data-status="stage.status" />
    </div>
  </nav>
</template>

<style scoped>
.film-progress { position: sticky; top: 0; z-index: 5; display: grid; align-content: center; height: var(--film-progress-height); padding: 8px 16px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
.film-progress-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.film-location, .film-directory summary { display: inline-flex; align-items: center; gap: 5px; padding: 4px 0; border: 0; background: transparent; color: var(--ink); font: inherit; cursor: pointer; }
.film-directory summary { list-style: none; font-size: 13px; color: var(--muted); }
.film-directory summary::-webkit-details-marker { display: none; }
.film-directory[open] summary svg { transform: rotate(180deg); }
.film-directory .film-steps { position: absolute; top: 100%; left: 0; right: 0; padding: 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); box-shadow: 0 10px 24px #0004; }
.film-progress-track { display: flex; gap: 4px; margin-top: 9px; }
.film-progress-track span { flex: 1; height: 3px; background: var(--line); border-radius: 2px; }
.film-progress-track [data-status='complete'] { background: #8acbb2; }
.film-progress-track [data-status='current'] { background: var(--accent); }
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
