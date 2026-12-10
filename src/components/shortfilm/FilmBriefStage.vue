<script setup lang="ts">
import { ArrowRight } from '@lucide/vue'
import { computed, reactive, watch } from 'vue'
import { shortFilmDuration, shortFilmStyleLimit, shortFilmSynopsisLimit } from '../../../shared/domain'
import type { Project, ShortFilmBriefInput } from '../../../shared/domain'
import FilmReferenceInput from '../FilmReferenceInput.vue'

const props = defineProps<{ project: Project; busy: boolean }>()
const emit = defineEmits<{
  save: [input: ShortFilmBriefInput]
  dirty: [value: boolean]
  uploadReference: [file: File]
  removeReference: []
}>()
const brief = computed(() => props.project.shortFilm)
const reference = computed(() => props.project.media.find(image => image.id === brief.value?.referenceMediaId))
const form = reactive({
  title: '',
  synopsis: '',
  durationSeconds: shortFilmDuration.default as number | '',
  aspect: '9:16' as ShortFilmBriefInput['aspect'],
  visualStyle: '',
  shotMode: 'auto' as NonNullable<ShortFilmBriefInput['shotMode']>,
})
const changed = computed(() => form.title.trim() !== props.project.title || form.synopsis.trim() !== brief.value?.synopsis
  || form.durationSeconds !== brief.value?.durationSeconds || form.aspect !== brief.value?.aspect
  || form.visualStyle.trim() !== brief.value?.visualStyle || form.shotMode !== (brief.value?.shotMode ?? 'auto'))
const valid = computed(() => Boolean(form.title.trim() && form.synopsis.trim() && form.visualStyle.trim()
  && typeof form.durationSeconds === 'number' && Number.isInteger(form.durationSeconds)
  && form.durationSeconds >= shortFilmDuration.min && form.durationSeconds <= shortFilmDuration.max))

watch([
  () => props.project.title, () => brief.value?.synopsis, () => brief.value?.durationSeconds,
  () => brief.value?.aspect, () => brief.value?.visualStyle, () => brief.value?.shotMode,
], () => {
  const saved = brief.value
  if (saved) Object.assign(form, {
    title: props.project.title, synopsis: saved.synopsis, durationSeconds: saved.durationSeconds,
    aspect: saved.aspect, visualStyle: saved.visualStyle, shotMode: saved.shotMode ?? 'auto',
  })
}, { immediate: true })
watch(changed, value => emit('dirty', value), { immediate: true })

function save(confirm: boolean) {
  if (props.busy || !valid.value || typeof form.durationSeconds !== 'number') return
  emit('save', {
    revision: props.project.revision, title: form.title.trim(), synopsis: form.synopsis.trim(),
    durationSeconds: form.durationSeconds, aspect: form.aspect, visualStyle: form.visualStyle.trim(),
    shotMode: form.shotMode, confirm,
  })
}
</script>

<template>
  <form v-if="brief" class="brief-form" @submit.prevent="save(true)">
    <section v-if="brief.creativeIntent && form.synopsis.trim() === brief.synopsis && form.title.trim() === project.title" class="intent">
      <h3>对创作意图的理解</h3>
      <p>{{ brief.creativeIntent.goal }}</p>
      <dl>
        <dt>实际动作</dt><dd>{{ brief.creativeIntent.intendedAction }}</dd>
        <dt>开始时</dt><dd>{{ brief.creativeIntent.openingState }}</dd>
        <dt>结束时</dt><dd>{{ brief.creativeIntent.closingState }}</dd>
        <template v-if="brief.creativeIntent.sceneFixtures.length">
          <dt>场景内已有</dt><dd>{{ brief.creativeIntent.sceneFixtures.join('、') }}</dd>
        </template>
        <dt>独立道具</dt><dd>{{ brief.creativeIntent.props.join('、') || '本次意图没有指定' }}</dd>
      </dl>
    </section>
    <label>短片标题<input v-model="form.title" required maxlength="120" :disabled="busy"></label>
    <label>故事梗概<textarea v-model="form.synopsis" required rows="4" :maxlength="shortFilmSynopsisLimit" :disabled="busy" /></label>
    <div class="brief-format">
      <label>目标时长（秒）<input v-model.number="form.durationSeconds" required type="number"
        :min="shortFilmDuration.min" :max="shortFilmDuration.max" step="1" :disabled="busy"></label>
      <label>画幅
        <select v-model="form.aspect" :disabled="busy">
          <option value="9:16">9:16 竖屏</option>
          <option value="16:9">16:9 横屏</option>
          <option value="1:1">1:1 方形</option>
        </select>
      </label>
      <label>视觉风格<input v-model="form.visualStyle" required :maxlength="shortFilmStyleLimit" :disabled="busy"></label>
      <label>分镜拆分方式
        <select v-model="form.shotMode" :disabled="busy">
          <option value="auto">自动拆分</option>
          <option value="scene">每场一镜</option>
        </select>
      </label>
    </div>
    <p v-if="form.shotMode === 'scene'" class="muted brief-hint">按剧本场次生成镜头，每镜 4 至 12 秒。</p>
    <div v-if="reference || !brief.confirmedAt" class="brief-reference">
      <img v-if="reference" :src="`/api/projects/${project.id}/media/${reference.id}`" alt="短片参考图">
      <FilmReferenceInput v-if="!brief.confirmedAt" :disabled="busy" :filename="reference?.filename"
        @select="emit('uploadReference', $event)" @remove="emit('removeReference')" />
      <span v-else class="muted">{{ reference?.filename }}</span>
    </div>
    <details class="brief-source">
      <summary>{{ brief.sourceMode === 'import' ? '查看原始剧本' : '查看原始创意' }}</summary>
      <pre>{{ brief.sourceText }}</pre>
    </details>
    <div class="brief-actions">
      <span v-if="brief.proposal" class="muted">
        {{ brief.proposal.model }}{{ brief.proposal.totalTokens === undefined ? '' : ` · ${brief.proposal.totalTokens} tokens` }}
      </span>
      <button v-if="changed && !brief.confirmedAt" type="button" class="button secondary" :disabled="busy || !valid"
        @click="save(false)">保存手动修改</button>
      <button class="button primary" type="submit" :disabled="busy || !valid">
        确认并继续 <ArrowRight :size="16" aria-hidden="true" />
      </button>
    </div>
  </form>
</template>

<style scoped>
.brief-form { display: grid; gap: 15px; }
.intent { border-inline-start: 3px solid var(--line); padding-inline-start: 14px; }
.intent h3, .intent p { margin: 0 0 6px; }
.intent dl { display: grid; grid-template-columns: max-content minmax(0,1fr); gap: 4px 14px; margin: 0; }
.intent dt { color: var(--muted); }
.intent dd { margin: 0; overflow-wrap: anywhere; }
.brief-format { display: grid; grid-template-columns: minmax(100px,.7fr) minmax(110px,.8fr) minmax(0,1.3fr) minmax(130px,1fr); gap: 12px; }
.brief-hint { margin: 0; font-size: .875rem; }
.brief-reference { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
.brief-reference img { width: 100px; height: 70px; object-fit: cover; border: 1px solid var(--line); border-radius: 7px; }
.brief-source summary { cursor: pointer; color: var(--muted); width: fit-content; }
.brief-source pre { max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.brief-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 9px; }
.brief-actions span { margin-inline-end: auto; font-size: 13px; }
@media (max-width: 850px) { .brief-format { grid-template-columns: repeat(2,minmax(0,1fr)); } }
</style>
