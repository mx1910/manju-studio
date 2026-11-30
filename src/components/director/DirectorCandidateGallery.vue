<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { ShotCandidate, ShotCandidatePage, ShotCandidateSelection } from '../../../shared/domain.js'
import { ApiError, api, json } from '../../api'

const props = defineProps<{
  projectId: string
  shotId: string
  refreshVersion: number
  archived?: boolean
  guidedKind?: ShotCandidate['kind']
  manifestId?: string
  busy?: boolean
}>()
const emit = defineEmits<{
  review: [candidate: ShotCandidate]
  edit: [candidate: ShotCandidate]
  selectionChanged: []
  busyChange: [busy: boolean]
}>()

const kinds = [
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
] as const
const kind = shallowRef<ShotCandidate['kind']>(props.guidedKind ?? 'image')
const candidates = shallowRef<ShotCandidate[]>([])
const nextBefore = shallowRef<number | null>(null)
const first = shallowRef<ShotCandidate>()
const second = shallowRef<ShotCandidate>()
const loading = shallowRef(false)
const error = shallowRef('')
const deciding = shallowRef(false)
const decisionError = shallowRef('')
const decisionNotice = shallowRef('')
const selection = shallowRef<ShotCandidateSelection | null>(null)
let pending: AbortController | undefined
let decisionRequest: AbortController | undefined
let pendingDecision: { key: string; id: string } | undefined

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
const kindLabel = computed(() => kind.value === 'image' ? props.guidedKind ? '关键帧' : '图片' : '视频')
const endpoint = computed(() => `/projects/${encodeURIComponent(props.projectId)}/shots/${encodeURIComponent(props.shotId)}/candidates`)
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
  return [candidate.id, props.guidedKind ? date : `${date} · ${candidate.id.slice(0, 8)}${marker}`]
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
  const manifestId = props.manifestId
  const output = kind.value
  const query = new URLSearchParams({ kind: output })
  if (before !== undefined) query.set('before', String(before))

  try {
    const page = await api<ShotCandidatePage>(
      `${endpoint.value}?${query}`,
      { signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]) },
    )
    if (pending !== request) return
    if (props.projectId !== projectId || props.manifestId !== manifestId || page.shotId !== shotId || kind.value !== output
      || page.candidates.some(item => item.kind !== output)
      || (page.selection && page.selection.kind !== output)
      || (before !== undefined && page.nextBefore !== null && page.nextBefore >= before)) {
      throw new ApiError(409, '返回的候选与当前镜头或页码不一致。')
    }
    const byId = new Map((before === undefined ? [] : candidates.value).map(item => [item.id, item]))
    for (const item of page.candidates) {
      if (props.guidedKind && (item.localPlaceholder || item.manifestId !== manifestId)) continue
      byId.set(item.id, item)
    }
    candidates.value = [...byId.values()]
    nextBefore.value = page.nextBefore
    selection.value = page.selection
    if (first.value) first.value = byId.get(first.value.id) ?? first.value
    if (second.value) second.value = byId.get(second.value.id) ?? second.value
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

function decisionId(key: string) {
  if (pendingDecision?.key === key) return pendingDecision.id
  let stored: string | null = null
  try { stored = sessionStorage.getItem(key) } catch { /* Storage may be disabled. */ }
  const id = stored && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(stored)
    ? stored : crypto.randomUUID()
  pendingDecision = { key, id }
  try { sessionStorage.setItem(key, id) } catch { /* The local request still supports retry. */ }
  return id
}

async function decide(candidate: ShotCandidate) {
  if (props.archived || props.busy || loading.value || deciding.value || candidate.kind !== kind.value || selection.value?.candidateId === candidate.id) return
  const expectedSelectionId = selection.value?.id ?? null
  const action = candidate.wasSelected ? 'rollback' : 'approve'
  const path = `${endpoint.value}/${encodeURIComponent(candidate.id)}/select`
  const key = `manju:candidate-decision:${JSON.stringify([path, expectedSelectionId, action])}`
  const requestId = decisionId(key)
  const request = new AbortController()
  decisionRequest = request
  deciding.value = true
  decisionError.value = ''
  decisionNotice.value = ''
  try {
    const decided = await api<ShotCandidateSelection>(path, {
      ...json('POST', { requestId, expectedSelectionId, action }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    })
    if (decisionRequest !== request) return
    if (decided.id !== requestId || decided.kind !== candidate.kind || decided.candidateId !== candidate.id
      || (decided.previousSelectionId ?? null) !== expectedSelectionId || decided.action !== action) {
      throw new ApiError(409, '返回的批准记录与所选候选不一致。')
    }
    pendingDecision = undefined
    try { sessionStorage.removeItem(key) } catch { /* Storage may be disabled. */ }
    selection.value = decided
    if (first.value?.id === candidate.id) first.value = { ...first.value, wasSelected: true }
    if (second.value?.id === candidate.id) second.value = { ...second.value, wasSelected: true }
    decisionNotice.value = action === 'rollback' ? '已保存回退记录。' : '已保存批准记录。'
    emit('selectionChanged')
    await loadPage()
  } catch (cause) {
    if (decisionRequest !== request || request.signal.aborted) return
    decisionError.value = cause instanceof ApiError ? cause.message : '未收到候选决定回执，可重试同一次操作。'
    if (cause instanceof ApiError && cause.status === 409) await loadPage()
  } finally {
    if (decisionRequest === request) {
      decisionRequest = undefined
      deciding.value = false
    }
  }
}

watch([() => props.projectId, () => props.shotId, () => props.manifestId, kind], () => {
  decisionRequest?.abort()
  decisionRequest = undefined
  deciding.value = false
  decisionError.value = ''
  decisionNotice.value = ''
  selection.value = null
  candidates.value = []
  first.value = undefined
  second.value = undefined
  nextBefore.value = null
  void loadPage()
}, { immediate: true })
watch(() => props.refreshVersion, () => { void loadPage() })
watch(deciding, value => emit('busyChange', value))
onBeforeUnmount(() => {
  pending?.abort()
  pending = undefined
  decisionRequest?.abort()
  decisionRequest = undefined
  emit('busyChange', false)
})
</script>

<template>
  <section class="candidate-gallery" :aria-label="guidedKind ? `候选${kindLabel}` : '镜头候选'" :aria-busy="loading || deciding">
    <header class="candidate-header">
      <h2>{{ guidedKind ? `候选${kindLabel}` : '镜头候选' }}</h2>
      <div class="candidate-controls">
        <div v-if="!guidedKind" role="group" aria-label="候选类型" class="candidate-controls">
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
    <p v-else-if="!loading && !choices.length" class="candidate-message">
      {{ guidedKind && nextBefore !== null ? '本页没有适用的候选，可继续加载更早的结果。' : `这个镜头还没有候选${kindLabel}。` }}
    </p>
    <p v-if="decisionError" class="feedback error" role="alert">{{ decisionError }}</p>
    <p v-if="decisionNotice" class="candidate-message" role="status">{{ decisionNotice }}</p>
    <p v-if="selection && !guidedKind" class="candidate-message">正式{{ kindLabel }} · {{ selection.candidateId.slice(0, 8) }}</p>

    <template v-if="choices.length">
      <div v-if="!guidedKind || choices.length > 1" class="candidate-selects">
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
            <span v-if="item.sourceCandidateId && !guidedKind" :title="item.sourceCandidateId">源候选 {{ item.sourceCandidateId.slice(0, 8) }}</span>
            <strong v-if="selection?.candidateId === item.id">正式{{ kindLabel }}</strong>
            <span v-else-if="item.wasSelected">曾批准</span>
            <div class="candidate-controls">
              <button v-if="!guidedKind" type="button" class="button secondary" @click="emit('review', item)">复核该候选</button>
              <button v-if="!guidedKind && !archived && item.kind === 'image' && item.localPlaceholder" type="button"
                class="button secondary" @click="emit('edit', item)">局部修改</button>
              <button v-if="!archived && selection?.candidateId !== item.id" type="button" class="button secondary"
                :disabled="busy || loading || deciding" @click="decide(item)">
                {{ item.wasSelected ? '回退到此版本' : `批准为正式${kindLabel}` }}
              </button>
            </div>
          </figcaption>
        </figure>
      </div>
    </template>
    <button v-if="nextBefore !== null" type="button" class="button secondary candidate-more" :disabled="loading || deciding" @click="loadMore">
      {{ loading ? '正在读取…' : '加载更早的候选' }}
    </button>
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
