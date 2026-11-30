<script setup lang="ts">
import { ArrowLeft, Clapperboard, Layers3, NotebookPen } from '@lucide/vue'
import type { DramaSeries } from '../../../shared/domain'
import type { SeriesPage } from '../../useWorkspace'

defineProps<{ series: DramaSeries; current: SeriesPage; busy: boolean }>()
const emit = defineEmits<{ go: [page: SeriesPage]; back: [] }>()
const stages = [
  { id: 'series-outline', label: '剧本大纲', icon: NotebookPen },
  { id: 'series-assets', label: '资产库', icon: Layers3 },
  { id: 'series-episodes', label: '分集视频', icon: Clapperboard },
] as const
</script>

<template>
  <header class="series-header">
    <button class="breadcrumb" type="button" :disabled="busy" @click="emit('back')">
      <ArrowLeft :size="16" aria-hidden="true" /> 返回短剧
    </button>
    <div class="series-title">
      <h1>{{ series.title }}</h1>
      <p>{{ series.episodeCount }} 集 · {{ series.aspect }} · {{ series.visualStyle }}<span v-if="series.archivedAt"> · 已归档</span></p>
    </div>
    <nav class="series-stages" aria-label="短剧制作流程">
      <button v-for="stage in stages" :key="stage.id" type="button"
        :aria-current="current === stage.id ? 'step' : undefined"
        :disabled="busy || (stage.id !== 'series-outline' && (!series.confirmedAt || Boolean(series.archivedAt)))" @click="emit('go', stage.id)">
        <component :is="stage.icon" :size="18" aria-hidden="true" /> {{ stage.label }}
      </button>
    </nav>
  </header>
</template>

<style scoped>
.series-header { display: grid; gap: 12px; margin-bottom: 20px; }
.series-header .breadcrumb { justify-self: start; }
.series-title { min-width: 0; }
.series-title h1 { margin: 0; font-family: 'Noto Serif CJK SC', 'Songti SC', SimSun, serif; font-size: clamp(28px, 4.8vw, 47px); overflow-wrap: anywhere; }
.series-title p { margin: 7px 0 0; color: var(--muted); line-height: 1.5; }
.series-stages { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1px; overflow: hidden; border: 1px solid #3e324e; border-radius: 9px; background: #3e324e; }
.series-stages button { display: flex; align-items: center; justify-content: center; gap: 7px; min-height: 48px; padding: 7px; border: 0; background: #1c1926; color: var(--muted); cursor: pointer; }
.series-stages button:hover:not(:disabled) { color: var(--ink); background: #2b223a; }
.series-stages button[aria-current] { box-shadow: inset 0 -2px #bca2ed; color: #f2e9ff; background: #352845; }
.series-stages button:focus-visible { outline-offset: -4px; }
.series-stages svg { flex: none; }
</style>
