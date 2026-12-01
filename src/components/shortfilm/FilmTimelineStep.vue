<script setup lang="ts">
import type { ShortFilmStage } from '../../shortFilmProgress'

defineProps<{
  stage: ShortFilmStage
  number: number
  editing: boolean
  current: boolean
  busy: boolean
  navigationLocked: boolean
}>()
const emit = defineEmits<{ open: []; resume: [] }>()
</script>

<template>
  <section class="film-step" :class="{ 'film-editing': editing }" :data-stage="stage.key"
    :aria-labelledby="`film-heading-${stage.key}`" :aria-busy="editing && busy">
    <header>
      <div>
        <span class="step-count">第 {{ number }} 步 · {{ stage.status === 'complete' ? '已确认' : stage.status === 'optional' ? '可补做' : '当前步骤' }}</span>
        <h2 :id="`film-heading-${stage.key}`" tabindex="-1">{{ stage.label }}</h2>
      </div>
      <button v-if="!editing" class="button secondary" type="button" :disabled="navigationLocked"
        @click="emit('open')">{{ current ? '继续此步骤' : '打开此步骤' }}</button>
      <button v-else-if="!current" class="button secondary" type="button" :disabled="navigationLocked"
        @click="emit('resume')">返回当前步骤</button>
    </header>
    <slot />
  </section>
</template>

<style scoped>
.film-step { display: grid; gap: 14px; min-width: 0; padding: clamp(14px, 2.4vw, 24px); border: 1px solid var(--line); border-radius: 12px; background: var(--panel); }
.film-editing { border-color: color-mix(in srgb, var(--accent) 56%, var(--line)); }
header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.step-count { color: var(--muted); font-size: 12px; }
h2 { margin: 4px 0 0; font-size: 1.35rem; scroll-margin-top: 104px; }
</style>
