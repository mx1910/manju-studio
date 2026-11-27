<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { ShotCandidate, ShotCandidatePage } from '../../../shared/domain.js'
import { ApiError, api } from '../../api'

const props = defineProps<{ projectId: string; shotId: string; refreshVersion: number; archived?: boolean }>()
const emit = defineEmits<{ review: [candidate: ShotCandidate]; edit: [candidate: ShotCandidate] }>()

const kinds = [
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
] as const
const kind = shallowRef<ShotCandidate['kind']>('image')
const candidates = shallowRef<ShotCandidate[]>([])
const nextBefore = shallowRef<number | null>(null)
const first = shallowRef<ShotCandidate>()
const second = shallowRef<ShotCandidate>()
const loading = shallowRef(false)
const error = shallowRef('')
let pending: AbortController | undefined

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
const selected = computed(() => [first.value, second.value].filter((item): item is ShotCandidate => item !== undefined))
const choices = computed(() => {
  const byId = new Map(candidates.value.map(item => [item.id, item]))
  for (const item of selected.value) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  return [...byId.values()]
})
const optionLabels = computed(() => new Map(choices.value.map(candidate => {
  const marker = candidate.localPlaceholder ? ' · 本地占位' : ''
  const date = dateFormat.format(new Date(candidate.createdAt))
  return [candidate.id, `${date} · ${candidate.id.slice(0, 8)}${marker}`]
})))

function mediaUrl(candidate: ShotCandidate): string {
  const mediaRoute = candidate.kind === 'image' ? 'media' : 'videos'
  return `/api/projects/${encodeURIComponent(props.projectId)}/${mediaRoute}/${encodeURIComponent(candidate.mediaId)}`
}

function selectCandidate(event: Event, slot: 'first' | 'second') {
  const id = (event.target as HTMLSelectElement).value
  const candidate = choices.value.find(item => item.id === id)
  if (slot === 'first' && candidate && candidate.id !== second.value?.id) first.value = candidate
  if (slot === 'second' && candidate?.id !== first.value?.id) second.value = candidate
}

async function loadPage(before?: number) {
  pending?.abort()
  const request = new AbortController()
  pending = request
  loading.value = true
  error.value = ''

  const projectId = props.projectId
  const shotId = props.shotId
  const output = kind.value
  const query = new URLSearchParams({ kind: output })
  if (before !== undefined) query.set('before', String(before))

  try {
    const page = await api<ShotCandidatePage>(
      `/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotId)}/candidates?${query}`,
      { signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]) },
    )
    if (pending !== request) return
    if (page.shotId !== shotId || page.candidates.some(item => item.kind !== output)
      || (before !== undefined && page.nextBefore !== null && page.nextBefore >= before)) {
      throw new ApiError(409, '返回的候选与当前镜头或页码不一致。')
    }
    const byId = new Map((before === undefined ? [] : candidates.value).map(item => [item.id, item]))
    for (const item of page.candidates) byId.set(item.id, item)
    candidates.value = [...byId.values()]
    nextBefore.value = page.nextBefore
    if (!first.value) [first.value, second.value] = candidates.value.slice(0, 2)
  } catch (cause) {
    if (pending !== request || request.signal.aborted) return
    error.value = cause instanceof ApiError ? cause.message : '暂时无法读取候选。'
  } finally {
    if (pending === request) {
      pending = undefined
      loading.value = false
    }
  }
}

function loadMore() {
  if (!loading.value && nextBefore.value !== null) void loadPage(nextBefore.value)
}

watch([() => props.projectId, () => props.shotId, kind], () => {
  candidates.value = []
  first.value = undefined
  second.value = undefined
  nextBefore.value = null
  void loadPage()
}, { immediate: true })
watch(() => props.refreshVersion, () => { void loadPage() })
onBeforeUnmount(() => {
  pending?.abort()
  pending = undefined
})
</script>

<template>
  <section class="candidate-gallery" aria-label="镜头候选" :aria-busy="loading">
    <header class="candidate-header">
      <h2>镜头候选</h2>
      <div class="candidate-controls">
        <div role="group" aria-label="候选类型" class="candidate-controls">
          <button v-for="entry in kinds" :key="entry.value" type="button" class="button secondary"
            :aria-pressed="kind === entry.value" @click="kind = entry.value">
            {{ entry.label }}
          </button>
        </div>
        <button type="button" class="button secondary" :disabled="loading" @click="loadPage()">刷新</button>
      </div>
    </header>

    <p v-if="loading && !choices.length" class="candidate-message" role="status">正在读取候选…</p>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <p v-else-if="!loading && !choices.length" class="candidate-message">这个镜头还没有候选{{ kind === 'image' ? '图片' : '视频' }}。</p>

    <template v-if="choices.length">
      <div class="candidate-selects">
        <label>
          候选 A
          <select :value="first?.id" @change="selectCandidate($event, 'first')">
            <option v-for="item in choices" :key="item.id" :value="item.id" :disabled="item.id === second?.id">
              {{ optionLabels.get(item.id) }}
            </option>
          </select>
        </label>
        <label>
          候选 B
          <select :value="second?.id ?? ''" :disabled="choices.length < 2" @change="selectCandidate($event, 'second')">
            <option value="">选择另一个候选进行对照</option>
            <option v-for="item in choices" :key="item.id" :value="item.id" :disabled="item.id === first?.id">
              {{ optionLabels.get(item.id) }}
            </option>
          </select>
        </label>
      </div>
      <div class="candidate-comparison">
        <figure v-for="(item, index) in selected" :key="item.id" class="candidate-preview">
          <a v-if="item.kind === 'image'" :href="mediaUrl(item)" target="_blank" rel="noopener noreferrer">
            <img :src="mediaUrl(item)" :alt="index === 0 ? '候选图片 A' : '候选图片 B'" loading="lazy">
          </a>
          <video v-else :src="mediaUrl(item)" :aria-label="index === 0 ? '候选视频 A' : '候选视频 B'" controls playsinline preload="metadata" />
          <figcaption class="candidate-caption">
            <span>{{ optionLabels.get(item.id) }}</span>
            <div class="candidate-controls">
              <button type="button" class="button secondary" @click="emit('review', item)">复核该候选</button>
              <button v-if="!archived && item.kind === 'image' && item.localPlaceholder" type="button"
                class="button secondary" @click="emit('edit', item)">局部修改</button>
            </div>
          </figcaption>
        </figure>
      </div>
      <button v-if="nextBefore !== null" type="button" class="button secondary candidate-more" :disabled="loading" @click="loadMore">
        {{ loading ? '正在读取…' : '加载更早的候选' }}
      </button>
    </template>
  </section>
</template>

<style scoped>
.candidate-gallery { min-width: 0; display: grid; gap: 12px; padding: 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.candidate-header, .candidate-controls, .candidate-caption { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.candidate-header { justify-content: space-between; }
.candidate-header h2 { margin: 0; font-size: 15px; }
.candidate-controls [aria-pressed="true"] { border-color: var(--accent); }
.candidate-message { margin: 0; color: var(--muted); }
.candidate-selects, .candidate-comparison { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: 12px; }
.candidate-selects label { display: grid; gap: 5px; min-width: 0; }
.candidate-selects select { width: 100%; min-width: 0; }
.candidate-preview { display: grid; gap: 8px; align-content: start; min-width: 0; margin: 0; padding: 10px; border: 1px solid var(--line); border-radius: 10px; }
.candidate-preview img, .candidate-preview video { display: block; width: 100%; max-height: 300px; object-fit: contain; }
.candidate-caption { justify-content: space-between; color: var(--muted); font-size: 12px; }
.candidate-more { justify-self: start; }
</style>
