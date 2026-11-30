<script setup lang="ts">
import { ArrowUpRight } from '@lucide/vue'
import { skillPresets } from './skill-presets'

defineProps<{ busy: boolean }>()
const emit = defineEmits<{ use: [seed: string] }>()
</script>

<template>
  <ul class="preset-list" aria-label="创作模板">
    <li v-for="preset in skillPresets" :key="preset.title" class="preset-card">
      <span class="preset-icon"><component :is="preset.icon" :size="21" :stroke-width="1.6" aria-hidden="true" /></span>
      <h2>{{ preset.title }}</h2>
      <p>{{ preset.seed }}</p>
      <button type="button" class="button secondary" :disabled="busy" :aria-label="`使用${preset.title}模板`" @click="emit('use', preset.seed)">
        使用模板 <ArrowUpRight :size="15" aria-hidden="true" />
      </button>
    </li>
  </ul>
</template>

<style scoped>
.preset-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; padding: 0; margin: 0; list-style: none; }
.preset-card {
  display: grid;
  grid-template-rows: auto auto 1fr auto;
  justify-items: start;
  gap: 10px;
  padding: 18px;
  border: 1px solid var(--line);
  border-top: 2px solid #5f507e;
  border-radius: 8px;
  background: var(--panel);
}
.preset-icon { color: var(--accent); }
.preset-card h2 { font-size: 19px; margin: 0; }
.preset-card p { margin: 0 0 4px; color: var(--muted); line-height: 1.65; }
</style>
