<script setup lang="ts">
import { Handle, Position } from '@vue-flow/core'
import { Clapperboard, Layers3, StickyNote } from '@lucide/vue'
import type { DirectorCanvasNode } from '../../../shared/domain.js'

const props = defineProps<{
  node: DirectorCanvasNode
  title: string
  description?: string
  selected: boolean
  archived?: boolean
}>()
const emit = defineEmits<{ openShot: [shotId: string] }>()
const labels = { shot: '镜头', asset: '资产版本', note: '便签' }
const icons = { shot: Clapperboard, asset: Layers3, note: StickyNote }

function openShot() {
  if (props.node.kind === 'shot') emit('openShot', props.node.shotId)
}
</script>

<template>
  <article class="canvas-node" :class="[`is-${node.kind}`, { 'is-selected': selected }]" :aria-label="title">
    <Handle type="target" :position="Position.Left" />
    <div class="canvas-node-grip">
      <component :is="icons[node.kind]" :size="15" aria-hidden="true" />
      <span>{{ archived ? '已归档' : labels[node.kind] }}</span>
    </div>
    <strong>{{ title }}</strong>
    <p v-if="description">{{ description }}</p>
    <button v-if="node.kind === 'shot'" type="button" class="nodrag canvas-open-shot" @click.stop="openShot">打开镜头</button>
    <Handle type="source" :position="Position.Right" />
  </article>
</template>

<style scoped>
.canvas-node {
  display: grid;
  width: 216px;
  gap: 7px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  color: var(--ink);
  overflow-wrap: anywhere;
}
.canvas-node.is-selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.canvas-node-grip { display: flex; align-items: center; gap: 6px; color: var(--accent); cursor: grab; font-size: 12px; }
.is-note .canvas-node-grip { color: #e7b765; }
.is-asset .canvas-node-grip { color: #a4c597; }
.canvas-node strong { font-size: 14px; }
.canvas-node p {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: 12px;
  white-space: pre-wrap;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}
.canvas-open-shot {
  justify-self: start;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}
.canvas-open-shot:hover, .canvas-open-shot:focus-visible { text-decoration: underline; }
</style>
