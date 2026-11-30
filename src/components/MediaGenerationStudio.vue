<script setup lang="ts">
import { computed } from 'vue'
import type { Project } from '../../shared/domain'
import DirectorGenerationPlan from './director/DirectorGenerationPlan.vue'

const props = defineProps<{ project: Project; busy: boolean }>()
const emit = defineEmits<{ prepare: [shotId: string, kind: 'image' | 'video']; create: [] }>()
const kind = computed(() => props.project.mode === 'video' ? 'video' : 'image')
const shot = computed(() => props.project.shots.find(shot => shot.id === props.project.starterShotId))
const manifest = computed(() => props.project.manifests.findLast(entry =>
  entry.shot.id === shot.value?.id && entry.generation?.kind === kind.value,
))
</script>

<template>
  <section class="media-studio" aria-label="生成工作区">
    <aside class="media-prompt" aria-labelledby="media-prompt-title">
      <h2 id="media-prompt-title">创作指令</h2>
      <p>{{ project.source?.text }}</p>
      <button class="button secondary" type="button" :disabled="busy" @click="emit('create')">再写一条</button>
    </aside>
    <section class="media-output" aria-labelledby="media-output-title">
      <h2 id="media-output-title">模型和结果</h2>
      <DirectorGenerationPlan v-if="manifest && shot && !shot.archivedAt" :key="manifest.id"
        :manifest="manifest" :kind="kind" :busy="busy" :archived="Boolean(project.archivedAt)" auto-check />
      <p v-else-if="busy" class="muted" role="status">正在准备生成…</p>
      <button v-else-if="shot && !shot.archivedAt" class="button primary" type="button" @click="emit('prepare', shot.id, kind)">
        继续准备生成
      </button>
      <p v-else class="muted">原镜头已归档，可在导演工作室恢复。</p>
    </section>
  </section>
</template>

<style scoped>
.media-studio { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 8fr); align-items: start; gap: 16px; }
.media-prompt, .media-output { min-width: 0; display: grid; gap: 11px; padding: clamp(14px, 2.6vw, 24px); border: 1px solid var(--line); border-radius: 11px; background: var(--panel); }
.media-prompt { border-inline-start: 3px solid var(--accent); }
.media-studio h2 { margin: 0; font-size: 17px; }
.media-prompt p { margin: 0; max-height: 230px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.65; }
.media-studio .button { justify-self: start; }
@media (max-width: 820px) { .media-studio { grid-template-columns: minmax(0, 1fr); } }
</style>
