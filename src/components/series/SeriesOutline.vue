<script setup lang="ts">
import { ArrowRight, Save } from '@lucide/vue'
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { DramaSeries, DramaSeriesDraftInput } from '../../../shared/domain'
import { scriptImportTextLimit, shortFilmSynopsisLimit } from '../../../shared/domain'

const props = defineProps<{ series: DramaSeries; busy: boolean }>()
const emit = defineEmits<{ save: [input: DramaSeriesDraftInput]; next: []; dirty: [changed: boolean] }>()
const editable = computed(() => !props.series.confirmedAt && !props.series.archivedAt)
function draftFrom(series: DramaSeries): DramaSeriesDraftInput {
  return {
    revision: series.revision, title: series.title, outline: { ...series.outline },
    episodes: series.episodes.map(({ ordinal, title, synopsis, sourceText }) => ({ ordinal, title, synopsis, sourceText })),
  }
}
const draft = shallowRef(draftFrom(props.series))
const changed = computed(() => editable.value && JSON.stringify(draft.value) !== JSON.stringify(draftFrom(props.series)))
const imported = computed(() => props.series.sourceMode === 'import')
const canSave = computed(() => editable.value && !props.busy && Boolean(draft.value.title.trim())
  && draft.value.episodes.every(episode => Boolean(episode.title.trim())))
const canConfirm = computed(() => canSave.value && Boolean(draft.value.outline.synopsis.trim())
  && draft.value.episodes.every(episode => Boolean((imported.value ? episode.sourceText : episode.synopsis).trim())))
const fields = [
  { key: 'genre', label: '故事类型', rows: 1, limit: 120 },
  { key: 'audience', label: '目标受众', rows: 1, limit: 160 },
  { key: 'synopsis', label: '剧情概要', rows: 4, limit: shortFilmSynopsisLimit },
  { key: 'world', label: '世界观设定', rows: 3, limit: 4000 },
  { key: 'characters', label: '角色设定', rows: 3, limit: 4000 },
] as const

watch(() => [props.series.id, props.series.revision, props.series.confirmedAt], () => { draft.value = draftFrom(props.series) })
watch(changed, value => emit('dirty', value), { flush: 'sync' })
onBeforeUnmount(() => emit('dirty', false))

function setOutline(key: keyof DramaSeriesDraftInput['outline'], event: Event) {
  const { value } = event.currentTarget as HTMLInputElement | HTMLTextAreaElement
  draft.value = { ...draft.value, outline: { ...draft.value.outline, [key]: value } }
}

function setEpisode(ordinal: number, key: 'title' | 'synopsis' | 'sourceText', event: Event) {
  const { value } = event.currentTarget as HTMLTextAreaElement | HTMLInputElement
  draft.value = { ...draft.value, episodes: draft.value.episodes.map(episode => episode.ordinal === ordinal ? { ...episode, [key]: value } : episode) }
}

function setTitle(event: Event) {
  draft.value = { ...draft.value, title: (event.currentTarget as HTMLInputElement).value }
}

function submit(confirm: boolean) {
  if (confirm ? canConfirm.value : canSave.value) emit('save', { ...draft.value, confirm })
}
</script>

<template>
  <section class="outline-area" aria-labelledby="series-outline-title">
    <div class="section-head">
      <div>
        <h2 id="series-outline-title">剧本大纲</h2>
        <p class="muted">{{ editable ? '先核对整部短剧的设定，再确认每一集的内容。' : '以下是已保存的短剧设定和分集内容。' }}</p>
      </div>
    </div>
    <fieldset class="outline-fields" :disabled="busy">
      <label class="wide">短剧名称<input :value="draft.title" :readonly="!editable" maxlength="120" @input="setTitle"></label>
      <label v-for="field in fields" :key="field.key" :class="{ wide: field.rows > 1 }">
        {{ field.label }}
        <input v-if="field.rows === 1" :value="draft.outline[field.key]" :readonly="!editable" :maxlength="field.limit" @input="setOutline(field.key, $event)">
        <textarea v-else :value="draft.outline[field.key]" :readonly="!editable" :rows="field.rows" :maxlength="field.limit"
          @input="setOutline(field.key, $event)" />
      </label>
    </fieldset>

    <details class="original">
      <summary>{{ imported ? '查看原始剧本' : '查看原始创意' }}</summary>
      <pre>{{ series.sourceText }}</pre>
    </details>

    <h3>分集内容</h3>
    <p v-if="imported && editable" class="muted">核对每集原文。若没有按「第 1 集」等标题拆开，请从原稿复制各集，按原顺序填入。保存和确认时会核对台词与顺序。</p>
    <div class="episode-drafts">
      <details v-for="episode in draft.episodes" :key="episode.ordinal" :open="episode.ordinal === 1 || undefined">
        <summary><span>第 {{ episode.ordinal }} 集</span> {{ episode.title }}</summary>
        <fieldset class="episode-fields" :disabled="busy">
          <label>分集标题<input :value="episode.title" :readonly="!editable" maxlength="120" @input="setEpisode(episode.ordinal, 'title', $event)"></label>
          <label>分集概要<textarea :value="episode.synopsis" :readonly="!editable" rows="3" :maxlength="shortFilmSynopsisLimit"
            @input="setEpisode(episode.ordinal, 'synopsis', $event)" /></label>
          <label v-if="imported">本集剧本原文<textarea :value="episode.sourceText" :readonly="!editable" rows="6" :maxlength="scriptImportTextLimit"
            @input="setEpisode(episode.ordinal, 'sourceText', $event)" /></label>
        </fieldset>
      </details>
    </div>
    <div class="outline-actions">
      <template v-if="editable">
        <button class="button secondary" type="button" :disabled="!canSave || !changed" @click="submit(false)">
          <Save :size="16" aria-hidden="true" /> 保存大纲
        </button>
        <button class="button primary" type="button" :disabled="!canConfirm" @click="submit(true)">
          确认大纲并进入资产库 <ArrowRight :size="16" aria-hidden="true" />
        </button>
        <p v-if="!canConfirm && !busy" class="muted">请填写短剧名称、剧情概要，以及每集标题和{{ imported ? '原文' : '概要' }}。</p>
      </template>
      <button v-else-if="series.confirmedAt && !series.archivedAt" class="button primary" type="button" :disabled="busy" @click="emit('next')">
        进入资产库 <ArrowRight :size="16" aria-hidden="true" />
      </button>
    </div>
  </section>
</template>

<style scoped>
.outline-area { display: grid; gap: 15px; }
.outline-area h2, .outline-area h3, .outline-area p { margin: 0; }
.outline-area p { margin-top: 6px; line-height: 1.6; }
.outline-fields, .episode-fields { min-width: 0; margin: 0; border: 0; display: grid; gap: 12px; }
.outline-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); background: var(--panel); border: 1px solid var(--line); border-radius: 9px; padding: clamp(12px, 2vw, 20px); }
.outline-fields .wide { grid-column: 1 / -1; }
.episode-fields { padding: 12px 14px; }
.outline-area :is(input, textarea):read-only { color: var(--muted); }
.outline-area textarea { line-height: 1.6; }
.episode-drafts { display: grid; gap: 7px; }
.episode-drafts details, .original { min-width: 0; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
.outline-area summary { padding: 11px 14px; cursor: pointer; overflow-wrap: anywhere; }
.episode-drafts summary span { margin-inline: 5px; font-size: 12px; color: var(--accent); font-weight: 650; }
.original pre { margin: 0 14px 12px; max-height: 280px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; color: var(--muted); line-height: 1.6; }
.outline-actions { position: sticky; bottom: 0; z-index: 2; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 8px; padding: 10px 0; background: var(--shell); border-top: 1px solid var(--line); }
.outline-actions p { width: 100%; text-align: end; }
@media (max-width: 560px) { .outline-fields { grid-template-columns: minmax(0, 1fr); } }
</style>
