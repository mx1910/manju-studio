<script setup lang="ts">
import { Box, Clapperboard, Compass, Folder, LayoutTemplate, PanelsTopLeft, Puzzle, Video } from '@lucide/vue'
import type { StudioPage, WorkspacePage } from '../useWorkspace'

defineProps<{ page: StudioPage; busy: boolean }>()
const emit = defineEmits<{ navigate: [destination: WorkspacePage] }>()
const entries = [
  { id: 'home', label: '灵感', icon: Compass },
  { id: 'skills', label: 'Skill', icon: Puzzle },
  { id: 'dramas', label: '短剧', icon: Video },
  { id: 'canvases', label: '画布', icon: LayoutTemplate },
  { id: 'works', label: '作品', icon: PanelsTopLeft },
  { id: 'asset-library', label: '资产', icon: Folder },
  { id: 'previsualization', label: '3D-BOX', icon: Box },
] as const
</script>

<template>
  <aside class="workspace-rail">
    <button class="rail-brand" type="button" aria-label="片场首页" :disabled="busy" @click="emit('navigate', 'home')">
      <span class="rail-mark"><Clapperboard :size="18" aria-hidden="true" /></span>
      <strong>片场</strong>
    </button>
    <nav class="rail-nav" aria-label="工作台导航">
      <button v-for="entry in entries" :key="entry.id" class="rail-entry" type="button"
        :aria-current="page === entry.id ? 'page' : undefined" :disabled="busy" @click="emit('navigate', entry.id)">
        <component :is="entry.icon" :size="18" aria-hidden="true" />
        <span>{{ entry.label }}</span>
      </button>
    </nav>
    <slot />
  </aside>
</template>

<style scoped>
.workspace-rail { position: sticky; top: 0; height: 100dvh; display: flex; flex-direction: column; gap: 23px; padding: 18px 10px 12px; background: #181624; border-right: 1px solid #322b45; }
.rail-brand { min-height: 45px; display: flex; align-items: center; justify-content: center; gap: 9px; padding: 4px; border: 1px solid transparent; border-radius: 9px; background: none; color: var(--ink); cursor: pointer; }
.rail-mark { display: grid; width: 31px; height: 31px; place-items: center; border-radius: 7px; background: #b9a5fc; color: #211938; }
.rail-brand strong { font-size: 16px; letter-spacing: .09em; }
.rail-brand:hover:not(:disabled) { background: #242036; }
.rail-nav { display: grid; align-content: start; gap: 5px; overflow: auto; padding-block: 2px; }
.rail-entry { position: relative; min-height: 43px; display: flex; align-items: center; gap: 9px; width: 100%; padding: 8px 10px; border: 1px solid transparent; border-radius: 7px; background: none; text-align: start; white-space: nowrap; color: #c4bbd3; cursor: pointer; }
.rail-entry svg { flex: none; color: #a69bbd; }
.rail-entry:hover:not(:disabled) { background: #241f35; color: var(--ink); }
.rail-entry[aria-current] { border-color: #594979; background: #302744; color: #f4eeff; font-weight: 700; }
.rail-entry[aria-current] svg { color: #d7c5ff; }
.rail-entry[aria-current]::before { position: absolute; inset-block: 10px; inset-inline-start: 0; width: 2px; border-radius: 2px; background: #c9b2ff; content: ''; }
.rail-entry:focus-visible { outline-offset: -3px; }
@media (max-width: 820px) {
  .workspace-rail { position: static; height: auto; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; padding: 8px 14px; border-right: 0; border-bottom: 1px solid #322b45; }
  .rail-brand { justify-content: start; min-height: 40px; }
  .rail-nav { grid-column: 1 / -1; grid-row: 2; grid-auto-flow: column; grid-auto-columns: minmax(max-content, 1fr); overflow-x: auto; }
  .rail-entry { justify-content: center; min-height: 41px; padding-inline: 9px; }
}
</style>
