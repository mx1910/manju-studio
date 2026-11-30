<script setup lang="ts">
import { ArrowRight, Clapperboard, RotateCcw } from '@lucide/vue'
import { computed } from 'vue'
import type { Project } from '../../shared/domain'
import ScriptDraftReview from './ScriptDraftReview.vue'

const props = defineProps<{ project: Project; busy: boolean; textModel?: string; modelSettings: boolean }>()
const emit = defineEmits<{
  resume: []
  approve: [versionId: string]
  revise: [input: { baseVersionId: string; text: string }]
  rewrite: []
  director: []
  produceFilm: []
  settings: []
}>()

const draft = computed(() => props.project.versions.at(-1))
const ready = computed(() => Boolean(draft.value && props.project.approvedScriptId === draft.value.id))
const hasShots = computed(() => props.project.shots.some(shot => shot.scriptVersionId === draft.value?.id))
</script>

<template>
  <div class="agent-work" :aria-busy="busy">
    <section v-if="!draft" class="agent-status" aria-labelledby="agent-status-title">
      <h2 id="agent-status-title">{{ busy ? '正在准备剧本' : '继续准备剧本' }}</h2>
      <p>{{ textModel ? `当前配置：${textModel}` : '当前未启用外部文本模型。' }}</p>
      <p v-if="busy" class="muted" role="status">正在根据已保存的创作指令写剧本。</p>
      <template v-else>
        <p class="muted">创作指令已保存，可以从这里重试。</p>
        <div class="agent-actions">
          <button class="button primary" type="button" @click="emit('resume')">
            <RotateCcw :size="16" aria-hidden="true" /> 继续生成草稿
          </button>
          <button v-if="modelSettings" class="button secondary" type="button" @click="emit('settings')">模型设置</button>
        </div>
      </template>
    </section>
    <ScriptDraftReview v-else :project="project" :busy="busy" :can-rewrite="Boolean(textModel)"
      @approve="emit('approve', $event)" @revise="emit('revise', $event)" @rewrite="emit('rewrite')" />
    <div v-if="ready" class="agent-actions">
      <button class="button" :class="project.shots.length ? 'primary' : 'secondary'" type="button" :disabled="busy" @click="emit('director')">
        {{ hasShots ? '继续制作分镜' : '生成并打开分镜' }}
      </button>
      <button v-if="!project.shots.length" class="button primary" type="button" :disabled="busy" @click="emit('produceFilm')">
        <Clapperboard :size="16" aria-hidden="true" /> 继续制作成片 <ArrowRight :size="16" aria-hidden="true" />
      </button>
    </div>
    <details v-if="project.source" class="agent-request" :open="!draft || undefined">
      <summary>查看原始创作指令</summary>
      <pre>{{ project.source.text }}</pre>
    </details>
  </div>
</template>

<style scoped>
.agent-work { display: grid; gap: 12px; }
.agent-status, .agent-request { padding: clamp(12px, 2vw, 20px); border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
.agent-status h2, .agent-status p { margin: 0 0 8px; }
.agent-status h2 { font-size: 19px; }
.agent-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.agent-request summary { width: fit-content; cursor: pointer; color: var(--muted); }
.agent-request pre { margin: 8px 0 0; max-height: 210px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.65; }
</style>
