<script setup lang="ts">
import { computed, reactive, shallowRef, watch } from 'vue'
import { Camera, GitBranch } from '@lucide/vue'
import type {
  Asset, AssetType, ScriptVersion, StoryEvent, StoryEventChange, StoryEventInput, StoryEventTarget,
  StorySnapshot, StorySnapshotInput,
} from '../../../shared/domain.js'
import { deriveSceneWorldState } from '../../../shared/world-state.js'
import { ApiError } from '../../api'

const props = defineProps<{
  version: ScriptVersion
  sceneId: string
  events: StoryEvent[]
  assets: Asset[]
  canRecord: boolean
  busy: boolean
  captureSnapshot: (input: StorySnapshotInput) => Promise<StorySnapshot>
}>()
const emit = defineEmits<{ record: [input: StoryEventInput] }>()

const eventLabels = { costume: '服装变化', prop_holder: '道具交接', position: '人物位置', environment: '环境变化', note: '自定义备注' }
const positionLabels = { left: '左侧', center: '中央', right: '右侧' }
const subjectTypes: Record<StoryEventChange['kind'], AssetType | undefined> = {
  costume: 'character', prop_holder: 'prop', position: 'character', environment: 'location', note: undefined,
}
const form = reactive({
  kind: 'costume' as StoryEventChange['kind'],
  subjectAssetId: '',
  lookKey: '',
  holderCharacterId: '',
  position: '' as '' | keyof typeof positionLabels,
  detail: '',
  description: '',
  text: '',
})
const requestId = shallowRef('')
const snapshot = shallowRef<StorySnapshot>()
const savingSnapshot = shallowRef(false)
const snapshotError = shallowRef('')

const scene = computed(() => props.version.scenes.find(item => item.id === props.sceneId))
const assetById = computed(() => new Map(props.assets.map(asset => [asset.id, asset])))
const activeAssets = computed(() => props.assets.filter(asset => !asset.archivedAt))
const subjects = computed(() => activeAssets.value.filter(asset => !subjectTypes[form.kind] || asset.type === subjectTypes[form.kind]))
const holders = computed(() => activeAssets.value.filter(asset => asset.type === 'character'))
const looks = computed(() => activeAssets.value
  .filter(asset => asset.type === 'look' && asset.characterId === form.subjectAssetId)
  .flatMap(asset => asset.versions.flatMap((version, index) => {
    if (!version.approvedAt && !version.approved && version.id !== asset.approvedVersionId) return []
    return [{ key: `${asset.id}:${version.id}`, lookAssetId: asset.id, lookVersionId: version.id, label: `${asset.name} · V${index + 1}` }]
  })))
const sceneEvents = computed(() => props.events.filter(event =>
  event.scriptVersionId === props.version.id && event.sceneId === props.sceneId,
).sort((a, b) => a.sequence - b.sequence))
const current = computed(() => deriveSceneWorldState(props.version, props.sceneId, props.events))
const stateGroups = computed(() => {
  const state = current.value.state
  return [
    { label: '服装', entries: Object.entries(state.costumes).map(([id, look]) => ({
      key: id, asset: assetName(id), value: lookName(look.lookAssetId, look.lookVersionId),
    })) },
    { label: '道具持有人', entries: Object.entries(state.propHolders).map(([id, holder]) => ({
      key: id, asset: assetName(id), value: holderName(holder),
    })) },
    { label: '人物位置', entries: Object.entries(state.positions).map(([id, position]) => ({
      key: id, asset: assetName(id), value: positionText(position),
    })) },
    { label: '环境', entries: Object.entries(state.environments).map(([id, value]) => ({ key: id, asset: assetName(id), value })) },
    { label: '备注', entries: state.notes.map(({ sequence, assetId, text }) => ({
      key: String(sequence), asset: assetName(assetId), value: text,
    })) },
  ].filter(group => group.entries.length)
})

const eventDraft = computed<(StoryEventTarget & StoryEventChange) | undefined>(() => {
  if (!props.canRecord || !scene.value || !subjects.value.some(asset => asset.id === form.subjectAssetId)) return
  const target = { scriptVersionId: props.version.id, sceneId: props.sceneId, subjectAssetId: form.subjectAssetId }
  switch (form.kind) {
    case 'costume': {
      const look = looks.value.find(option => option.key === form.lookKey)
      if (look) return { ...target, kind: 'costume', change: { lookAssetId: look.lookAssetId, lookVersionId: look.lookVersionId } }
      break
    }
    case 'prop_holder':
      if (!form.holderCharacterId || holders.value.some(asset => asset.id === form.holderCharacterId)) {
        return { ...target, kind: 'prop_holder', change: { holderCharacterId: form.holderCharacterId || null } }
      }
      break
    case 'position': {
      const detail = form.detail.trim()
      if (form.position && detail.length <= 1000) {
        return { ...target, kind: 'position', change: { position: form.position, ...(detail ? { detail } : {}) } }
      }
      break
    }
    case 'environment': {
      const description = form.description.trim()
      if (description && description.length <= 1000) return { ...target, kind: 'environment', change: { description } }
      break
    }
    case 'note': {
      const text = form.text.trim()
      if (text && text.length <= 1000) return { ...target, kind: 'note', change: { text } }
      break
    }
  }
})
const visibleSnapshot = computed(() => snapshot.value?.sceneId === props.sceneId && snapshot.value.scriptVersionId === props.version.id
  ? snapshot.value : undefined)
const snapshotIsCurrent = computed(() => {
  const sequences = visibleSnapshot.value?.appliedSequences
  return sequences?.length === current.value.appliedSequences.length
    && sequences.every((sequence, index) => sequence === current.value.appliedSequences[index])
})

watch(() => JSON.stringify(eventDraft.value), () => { requestId.value = '' })
watch(() => form.kind, resetFields)
watch(() => form.subjectAssetId, () => { form.lookKey = '' })
watch(() => props.sceneId, () => {
  resetFields()
  snapshotError.value = ''
})

function resetFields() {
  Object.assign(form, { subjectAssetId: '', lookKey: '', holderCharacterId: '', position: '', detail: '', description: '', text: '' })
}

function assetName(assetId: string) {
  return assetById.value.get(assetId)?.name ?? '未找到的资产'
}

function lookName(lookAssetId: string, lookVersionId: string) {
  const asset = assetById.value.get(lookAssetId)
  const number = (asset?.versions.findIndex(version => version.id === lookVersionId) ?? -1) + 1
  return number && asset ? `${asset.name} · V${number}` : assetName(lookAssetId)
}

function holderName(holderCharacterId: string | null) {
  return holderCharacterId ? assetName(holderCharacterId) : '无人持有'
}

function positionText(value: { position: keyof typeof positionLabels; detail?: string }) {
  const position = positionLabels[value.position]
  return value.detail ? `${position} · ${value.detail}` : position
}

function eventText(event: StoryEvent) {
  switch (event.kind) {
    case 'costume': return lookName(event.change.lookAssetId, event.change.lookVersionId)
    case 'prop_holder': return holderName(event.change.holderCharacterId)
    case 'position': return positionText(event.change)
    case 'environment': return event.change.description
    case 'note': return event.change.text
  }
}

function confirmEvent() {
  if (props.busy || savingSnapshot.value || !eventDraft.value) return
  requestId.value ||= crypto.randomUUID()
  emit('record', { ...eventDraft.value, requestId: requestId.value })
}

async function capture() {
  if (props.busy || savingSnapshot.value || !scene.value) return
  const input = { versionId: props.version.id, sceneId: props.sceneId }
  savingSnapshot.value = true
  snapshotError.value = ''
  try {
    snapshot.value = await props.captureSnapshot(input)
  } catch (cause) {
    if (props.sceneId === input.sceneId && props.version.id === input.versionId) {
      snapshotError.value = cause instanceof ApiError ? cause.message : '暂时无法保存状态快照，请重试。'
    }
  } finally {
    savingSnapshot.value = false
  }
}
</script>

<template>
  <section v-if="scene" class="story-panel" aria-labelledby="director-story-heading">
    <div class="story-header">
      <div>
        <h2 id="director-story-heading"><GitBranch :size="17" aria-hidden="true" /> 剧情状态</h2>
        <p class="muted">{{ scene.title }} · 已应用 {{ current.appliedSequences.length }} 条事件</p>
      </div>
      <button type="button" class="button secondary" :disabled="busy || savingSnapshot" @click="capture">
        <Camera :size="16" aria-hidden="true" /> {{ savingSnapshot ? '正在保存快照' : '保存状态快照' }}
      </button>
    </div>
    <p v-if="snapshotError" class="feedback error" role="alert">{{ snapshotError }}</p>
    <div v-if="visibleSnapshot" class="snapshot-caption muted" role="status">
      <span>{{ snapshotIsCurrent ? '当前快照' : '历史快照' }} · {{ visibleSnapshot.appliedSequences.length }} 条事件</span>
      <code :title="visibleSnapshot.sha256">{{ visibleSnapshot.sha256.slice(0, 16) }}</code>
    </div>
    <details v-if="stateGroups.length || sceneEvents.length" class="story-details">
      <summary>查看继承状态与本场事件</summary>
      <div class="story-state">
        <div v-for="group in stateGroups" :key="group.label">
          <h3>{{ group.label }}</h3>
          <dl class="state-values">
            <div v-for="entry in group.entries" :key="entry.key">
              <dt>{{ entry.asset }}</dt><dd>{{ entry.value }}</dd>
            </div>
          </dl>
        </div>
        <div v-if="sceneEvents.length">
          <h3>本场已确认事件</h3>
          <ol class="scene-events">
            <li v-for="event in sceneEvents" :key="event.sequence">
              <strong>{{ eventLabels[event.kind] }} · {{ assetName(event.subjectAssetId) }}</strong>
              <span>{{ eventText(event) }}</span>
            </li>
          </ol>
        </div>
      </div>
    </details>
    <p v-else class="muted">此场次暂无剧情状态。</p>
    <details v-if="canRecord" class="story-details">
      <summary>记录剧情事件</summary>
      <form class="story-form" @submit.prevent="confirmEvent">
        <fieldset :disabled="busy || savingSnapshot">
          <p class="muted">已确认事件从本场开始影响后续场次。</p>
          <div class="story-inputs">
            <label>事件类型
              <select v-model="form.kind">
                <option v-for="(label, kind) in eventLabels" :key="kind" :value="kind">{{ label }}</option>
              </select>
            </label>
            <label>关联资产
              <select v-model="form.subjectAssetId" required>
                <option value="">请选择资产</option>
                <option v-for="asset in subjects" :key="asset.id" :value="asset.id">{{ asset.name }}</option>
              </select>
            </label>
            <label v-if="form.kind === 'costume'" class="story-wide">获批外观
              <select v-model="form.lookKey" required>
                <option value="">请选择版本</option>
                <option v-for="look in looks" :key="look.key" :value="look.key">{{ look.label }}</option>
              </select>
            </label>
            <label v-if="form.kind === 'prop_holder'" class="story-wide">持有角色
              <select v-model="form.holderCharacterId">
                <option value="">无人持有</option>
                <option v-for="character in holders" :key="character.id" :value="character.id">{{ character.name }}</option>
              </select>
            </label>
            <template v-if="form.kind === 'position'">
              <label>位置
                <select v-model="form.position" required>
                  <option value="">请选择位置</option>
                  <option v-for="(label, position) in positionLabels" :key="position" :value="position">{{ label }}</option>
                </select>
              </label>
              <label>补充位置说明<input v-model="form.detail" maxlength="1000" /></label>
            </template>
            <label v-if="form.kind === 'environment'" class="story-wide">环境变化
              <textarea v-model="form.description" rows="2" maxlength="1000" required />
            </label>
            <label v-if="form.kind === 'note'" class="story-wide">备注内容
              <textarea v-model="form.text" rows="2" maxlength="1000" required />
            </label>
          </div>
          <p v-if="!subjects.length" class="muted">当前项目还没有适用的可用资产。</p>
          <p v-else-if="form.kind === 'costume' && form.subjectAssetId && !looks.length" class="muted">请先批准此角色的外观版本。</p>
          <button type="submit" class="button primary" :disabled="!eventDraft">确认事件</button>
        </fieldset>
      </form>
    </details>
  </section>
</template>

<style scoped>
.story-panel { display: grid; gap: 10px; min-width: 0; padding: 16px 18px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.story-panel p, .story-header h2, .story-state h3 { margin: 0; }
.story-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.story-header h2 { display: flex; align-items: center; gap: 8px; font-size: 15px; }
.story-header svg { color: var(--accent); }
.story-header p { margin-top: 5px; }
.story-panel .muted { font-size: .85rem; overflow-wrap: anywhere; }
.snapshot-caption { display: flex; flex-wrap: wrap; gap: 8px; }
.story-details { border-top: 1px solid var(--line); padding-top: 8px; }
.story-details summary { cursor: pointer; }
.story-state, .story-form fieldset { display: grid; gap: 10px; margin: 10px 0 0; }
.story-state h3 { font-size: .93rem; }
.state-values, .scene-events { display: grid; gap: 4px; margin: 6px 0 0; padding: 0; }
.state-values > div, .scene-events li { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 8px; overflow-wrap: anywhere; }
.state-values dt, .scene-events strong { color: var(--muted); }
.state-values dd, .scene-events span { margin: 0; white-space: pre-wrap; }
.story-form fieldset { padding: 0; border: 0; min-width: 0; }
.story-form button { justify-self: start; }
.story-inputs { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 9px; }
.story-inputs label { min-width: 0; }
.story-wide { grid-column: 1 / -1; }
@media (max-width: 540px) {
  .story-inputs { grid-template-columns: minmax(0, 1fr); }
}
</style>
