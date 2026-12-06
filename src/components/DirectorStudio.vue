<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, reactive, shallowRef, useTemplateRef, watch } from 'vue'
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Clapperboard, FileText, Layers3, Network, Plus, Save, X } from '@lucide/vue'
import type {
  Asset, AssetType, AssetVersionReference, CreateShotInput, ManifestCompileInput, Project, ShotAssetBinding, ShotBindingConstraints,
  ShotCandidate, ShotOrderInput, ShotPreview, StoryEventInput, StorySnapshot, StorySnapshotInput, UpdateShotInput,
} from '../../shared/domain.js'
import { deriveSceneWorldState } from '../../shared/world-state.js'
import DirectorBindingConstraints from './director/DirectorBindingConstraints.vue'
import DirectorCandidateGallery from './director/DirectorCandidateGallery.vue'
import DirectorContinuityReview from './director/DirectorContinuityReview.vue'
import DirectorGenerationUsage from './director/DirectorGenerationUsage.vue'
import DirectorImageRegionEditor from './director/DirectorImageRegionEditor.vue'
import DirectorManifest from './director/DirectorManifest.vue'
import DirectorPreview from './director/DirectorPreview.vue'
import DirectorShotStrip from './director/DirectorShotStrip.vue'
import DirectorShotRevisionSuggestion from './director/DirectorShotRevisionSuggestion.vue'
import DirectorStoryState from './director/DirectorStoryState.vue'

const DirectorCanvas = defineAsyncComponent(() => import('./director/DirectorCanvas.vue'))

const props = defineProps<{
  project: Project
  busy: boolean
  focusShotId?: string
  startInCanvas?: boolean
  textModel?: string
  captureStorySnapshot: (input: StorySnapshotInput) => Promise<StorySnapshot>
}>()
const emit = defineEmits<{
  createShots: []
  openScript: []
  createShot: [input: CreateShotInput]
  reorderShots: [input: ShotOrderInput]
  setShotArchived: [input: { shotId: string; archived: boolean }]
  setDefaultStyle: [binding: AssetVersionReference | null]
  updateShot: [payload: { shotId: string; input: UpdateShotInput }]
  compileManifest: [payload: { shotId: string; input: ManifestCompileInput }]
  createPreview: [shotId: string]
  recordStoryEvent: [input: StoryEventInput]
  canvasUnsaved: [value: boolean]
}>()

const assetLabels: Record<AssetType, string> = {
  character: '角色', look: '角色造型', location: '场景', prop: '道具', style: '画风',
}
const selectedShotId = shallowRef('')
const selectedScriptVersionId = shallowRef('')
const selectedSceneId = shallowRef('')
const mode = shallowRef<'editor' | 'canvas'>('editor')
const canvasOpened = shallowRef(false)
const editorOpened = shallowRef(!props.startInCanvas)
const canvasUnsaved = shallowRef(false)
const canvasVersions = reactive(new Set<string>())
const showArchived = shallowRef(false)
const creatingShot = shallowRef(false)
const manualForm = reactive({ sceneId: '', title: '' })
const assetToBind = shallowRef('')
const formError = shallowRef('')
const candidateRefresh = shallowRef(0)
const usageRefresh = shallowRef(0)
const reviewCandidate = shallowRef<ShotCandidate>()
const editCandidate = shallowRef<ShotCandidate>()
const drafts = reactive(new Map<string, UpdateShotInput>())
const shotEditor = useTemplateRef<HTMLFormElement>('shotEditor')
const directorHeading = useTemplateRef<HTMLHeadingElement>('directorHeading')

const approvedVersion = computed(() =>
  props.project.versions.find((version) => version.id === props.project.approvedScriptId),
)
const browsableVersions = computed(() => {
  const versionIds = new Set(props.project.shots.map((shot) => shot.scriptVersionId))
  for (const event of props.project.storyEvents ?? []) versionIds.add(event.scriptVersionId)
  for (const versionId of canvasVersions) versionIds.add(versionId)
  if (approvedVersion.value) versionIds.add(approvedVersion.value.id)
  return props.project.versions.flatMap((version, index) =>
    versionIds.has(version.id) ? [{ id: version.id, number: index + 1 }] : [],
  )
})
const activeScriptVersionId = computed(() =>
  browsableVersions.value.find(({ id }) => id === selectedScriptVersionId.value)?.id
  ?? approvedVersion.value?.id
  ?? browsableVersions.value.at(-1)?.id,
)
const activeScriptVersion = computed(() => props.project.versions.find(version => version.id === activeScriptVersionId.value))
const manualVersion = computed(() => activeScriptVersionId.value === approvedVersion.value?.id ? approvedVersion.value : undefined)
const versionShots = computed(() =>
  props.project.shots.filter(({ scriptVersionId }) => scriptVersionId === activeScriptVersionId.value),
)
const activeVersionShots = computed(() => versionShots.value.filter(shot => !shot.archivedAt))
const shotNumbers = computed(() => new Map(activeVersionShots.value.map((shot, index) => [shot.id, index + 1])))
const archivedShotCount = computed(() => versionShots.value.length - activeVersionShots.value.length)
const visibleShots = computed(() => versionShots.value.filter(shot =>
  (showArchived.value || !shot.archivedAt) && (!selectedSceneId.value || shot.sceneId === selectedSceneId.value),
))
const selectedShot = computed(() =>
  visibleShots.value.find((shot) => shot.id === selectedShotId.value) ?? visibleShots.value[0],
)
const storySceneId = computed(() => {
  const scenes = activeScriptVersion.value?.scenes
  if (!scenes?.length) return ''
  const sceneId = selectedSceneId.value || selectedShot.value?.sceneId
  return scenes.find(scene => scene.id === sceneId)?.id ?? scenes[0].id
})
const orderNeighbors = computed(() => {
  const visibleActive = visibleShots.value.filter(shot => !shot.archivedAt)
  const index = visibleActive.findIndex(shot => shot.id === selectedShot.value?.id)
  return index < 0 ? {} : { before: visibleActive[index - 1]?.id, after: visibleActive[index + 1]?.id }
})
const draft = computed(() => selectedShot.value && drafts.get(selectedShot.value.id))
const canCreate = computed(() => {
  const version = approvedVersion.value
  return Boolean(version?.scenes.length && version.scenes.some((scene) =>
    !props.project.shots.some((shot) => shot.scriptVersionId === version.id && shot.sceneId === scene.id && shot.origin !== 'manual'),
  ))
})
const shotSource = computed(() => {
  const shot = selectedShot.value
  if (!shot) return
  const versionNumber = props.project.versions.findIndex((version) => version.id === shot.scriptVersionId) + 1
  const version = props.project.versions[versionNumber - 1]
  const scene = version?.scenes.find((entry) => entry.id === shot.sceneId)
  if (!version || !scene) return
  const range = shot.sourceRange
  return {
    title: scene.title,
    location: scene.location,
    label: range ? '来源片段' : '来源场次',
    text: range ? version.text.slice(range.start, range.end) : scene.text,
    versionNumber,
    isCurrent: version.id === approvedVersion.value?.id,
  }
})

const assetById = computed(() => new Map(props.project.assets.map((asset) => [asset.id, asset])))
const styleOptions = computed(() => props.project.assets.filter(asset => asset.type === 'style' && !asset.archivedAt)
  .flatMap(asset => approvedAssetVersions(asset).map(({ version, number }) => {
    const binding = { assetId: asset.id, versionId: version.id }
    return {
      binding,
      key: referenceKey(binding),
      label: `${asset.name} · V${number}${version.id === asset.approvedVersionId ? ' · 当前正式' : ' · 历史获批'}`,
    }
  })))
const defaultStyleKey = computed(() => referenceKey(props.project.defaultStyle))
const defaultStyleLabel = computed(() => {
  const binding = props.project.defaultStyle
  if (!binding) return ''
  const asset = assetById.value.get(binding.assetId)
  const number = (asset?.versions.findIndex(version => version.id === binding.versionId) ?? -1) + 1
  return number && asset ? `${asset.name} · V${number}` : asset?.name ?? '已设置的画风'
})
const boundAssets = computed(() => draft.value?.bindings.flatMap((binding) => {
  const asset = assetById.value.get(binding.assetId)
  if (!asset) return []
  const version = asset.versions.find((entry) => entry.id === binding.versionId)
  return [{ binding, asset, referenceCount: version?.mediaIds?.length ?? 0 }]
}) ?? [])
const boundAssetIds = computed(() => new Set(draft.value?.bindings.map((binding) => binding.assetId)))
const boundCharacters = computed(() => boundAssets.value.flatMap(({ asset }) =>
  asset.type === 'character' ? [{ id: asset.id, name: asset.name }] : [],
))
const boundLookCharacterIds = computed(() => new Set(boundAssets.value.flatMap(({ asset }) =>
  asset.type === 'look' && asset.characterId ? [asset.characterId] : [],
)))
const boundPropHolderIds = computed(() => new Set(draft.value?.bindings.flatMap(({ constraints }) =>
  constraints?.kind === 'prop' && constraints.holderCharacterId ? [constraints.holderCharacterId] : [],
)))
const hasExplicitStyle = computed(() => boundAssets.value.some(({ asset }) => asset.type === 'style'))
const inheritedStyleLabel = computed(() =>
  selectedShot.value && !selectedShot.value.archivedAt && !hasExplicitStyle.value ? defaultStyleLabel.value : '',
)
const availableAssets = computed(() => {
  const hasLocation = boundAssets.value.some(({ asset }) => asset.type === 'location')
  return props.project.assets.filter((asset) => {
    if (asset.archivedAt || boundAssetIds.value.has(asset.id) || !approvedAssetVersions(asset).length) return false
    if (asset.type === 'location') return !hasLocation
    if (asset.type !== 'look') return true
    return Boolean(asset.characterId && boundAssetIds.value.has(asset.characterId) &&
      !boundLookCharacterIds.value.has(asset.characterId))
  })
})

const currentStateManifestIds = computed(() => {
  const versions = new Map(props.project.versions.map(version => [version.id, version]))
  const sequencesByScene = new Map<string, number[]>()
  const events = props.project.storyEvents ?? []
  return new Set(props.project.manifests.flatMap(({ id, source, stateSnapshot }) => {
    if (!stateSnapshot || stateSnapshot.scriptVersionId !== source.scriptVersionId || stateSnapshot.sceneId !== source.sceneId) return []
    const version = versions.get(source.scriptVersionId)
    if (!version?.scenes.some(scene => scene.id === source.sceneId)) return []
    const key = `${version.id}/${source.sceneId}`
    let sequences = sequencesByScene.get(key)
    if (!sequences) {
      sequences = deriveSceneWorldState(version, source.sceneId, events).appliedSequences
      sequencesByScene.set(key, sequences)
    }
    return sequences.length === stateSnapshot.appliedSequences.length
      && sequences.every((sequence, index) => sequence === stateSnapshot.appliedSequences[index]) ? [id] : []
  }))
})
const compiledShotIds = computed(() => {
  const saved = new Map(props.project.shots.map((shot) => {
    const inherits = !shot.bindings.some(binding => assetById.value.get(binding.assetId)?.type === 'style')
    return [shot.id, { input: shot, style: inherits ? defaultStyleKey.value : '' }]
  }))
  return new Set(props.project.manifests.flatMap(({ id, shot, projectStyle }) => {
    const current = saved.get(shot.id)
    return current && currentStateManifestIds.value.has(id)
      && current.style === referenceKey(projectStyle) && sameShotInput(current.input, shot) ? [shot.id] : []
  }))
})
const manifests = computed(() => props.project.manifests.filter((entry) =>
  entry.shot.id === selectedShot.value?.id,
).reverse().sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
const candidateReviewManifest = computed(() => manifests.value.find((entry) => entry.id === reviewCandidate.value?.manifestId))
const candidateEditManifest = computed(() => manifests.value.find((entry) => entry.id === editCandidate.value?.manifestId))
const dirtyShotIds = computed(() => new Set(props.project.shots.filter((shot) => {
  if (shot.archivedAt) return false
  const entry = drafts.get(shot.id)
  return entry && !sameShotInput(entry, shot)
}).map((shot) => shot.id)))
const dirty = computed(() => Boolean(selectedShot.value && dirtyShotIds.value.has(selectedShot.value.id)))
const previewsByShot = computed(() => {
  const groups = new Map<string, ShotPreview[]>()
  for (const preview of props.project.shotPreviews) {
    const group = groups.get(preview.shotId) ?? []
    group.push(preview)
    groups.set(preview.shotId, group)
  }
  for (const group of groups.values()) group.sort((a, b) => b.revision - a.revision)
  return groups
})
const previews = computed(() => previewsByShot.value.get(selectedShot.value?.id ?? '') ?? [])

function copyConstraints(constraints?: ShotBindingConstraints): ShotBindingConstraints | undefined {
  if (!constraints) return
  if (constraints.kind === 'character') {
    const { position, depth, facing, size } = constraints
    const action = constraints.action?.trim() || undefined
    if (position || depth || facing || size || action) return { kind: 'character', position, depth, facing, size, action }
  } else {
    const { holderCharacterId, position } = constraints
    const state = constraints.state?.trim() || undefined
    if (holderCharacterId || position || state) return { kind: 'prop', holderCharacterId, position, state }
  }
}

function copyShotInput(shot: UpdateShotInput): UpdateShotInput {
  return {
    title: shot.title,
    description: shot.description,
    composition: shot.composition,
    seconds: shot.seconds,
    aspect: shot.aspect,
    bindings: shot.bindings.map(({ assetId, versionId, direction, localChange, constraints }) => {
      const copy = copyConstraints(constraints)
      return { assetId, versionId, direction, ...(localChange ? { localChange } : {}), ...(copy ? { constraints: copy } : {}) }
    }),
  }
}

function sameShotInput(a: UpdateShotInput, b: UpdateShotInput) {
  const withoutDefaultLocks = (input: UpdateShotInput) => JSON.stringify(copyShotInput(input),
    (key, value: unknown) => key === 'localChange' && value === 'locked' ? undefined : value)
  return withoutDefaultLocks(a) === withoutDefaultLocks(b)
}

function referenceKey(binding: AssetVersionReference | undefined) {
  return binding ? `${binding.assetId}:${binding.versionId}` : ''
}

function approvedAssetVersions(asset: Asset) {
  return asset.versions.flatMap((version, index) =>
    version.approvedAt || version.approved || version.id === asset.approvedVersionId ? [{ version, number: index + 1 }] : [],
  )
}

watch(() => props.project.id, () => {
  drafts.clear()
  canvasVersions.clear()
  mode.value = 'editor'
  canvasOpened.value = false
  editorOpened.value = !props.startInCanvas
  canvasUnsaved.value = false
  selectedShotId.value = ''
  selectedScriptVersionId.value = ''
  selectedSceneId.value = ''
  showArchived.value = false
  creatingShot.value = false
  assetToBind.value = ''
})

watch(activeScriptVersionId, () => {
  selectedSceneId.value = ''
  selectedShotId.value = ''
  creatingShot.value = false
  canvasUnsaved.value = false
})

watch(canvasUnsaved, value => emit('canvasUnsaved', value), { flush: 'sync' })

watch(() => props.project.shots, (shots, previousShots) => {
  if (!creatingShot.value || !manualVersion.value) return
  const previousIds = new Set(previousShots.map(shot => shot.id))
  const added = shots.find(shot => !previousIds.has(shot.id) && shot.origin === 'manual'
    && shot.scriptVersionId === manualVersion.value?.id && shot.sceneId === manualForm.sceneId
    && shot.title === manualForm.title.trim())
  if (!added) return
  if (selectedSceneId.value) selectedSceneId.value = added.sceneId
  selectedShotId.value = added.id
  creatingShot.value = false
})

watch(selectedShot, (shot, previous) => {
  if (shot?.id !== previous?.id) {
    reviewCandidate.value = undefined
    editCandidate.value = undefined
  }
  if (!shot) return
  if (shot.id !== previous?.id) {
    assetToBind.value = ''
    formError.value = ''
  }
  const currentDraft = drafts.get(shot.id)
  if (shot.archivedAt || !currentDraft || (previous?.id === shot.id && sameShotInput(currentDraft, previous))) {
    drafts.set(shot.id, copyShotInput(shot))
  }
}, { immediate: true })

function addBinding() {
  const input = draft.value
  const asset = availableAssets.value.find((entry) => entry.id === assetToBind.value)
  if (!input || !asset || props.busy || selectedShot.value?.archivedAt || input.bindings.length >= 30) return
  const versions = approvedAssetVersions(asset)
  const version = versions.find((entry) => entry.version.id === asset.approvedVersionId) ?? versions.at(-1)
  if (!version) return
  input.bindings.push({ assetId: asset.id, versionId: version.version.id, direction: '' })
  assetToBind.value = ''
}

function bindingRemovalReason(assetId: string) {
  if (boundLookCharacterIds.value.has(assetId)) return '先移除该角色绑定的造型'
  if (boundPropHolderIds.value.has(assetId)) return '先清除或更换道具的持有角色'
  return ''
}

function removeBinding(assetId: string) {
  if (!draft.value || props.busy || selectedShot.value?.archivedAt || bindingRemovalReason(assetId)) return
  draft.value.bindings = draft.value.bindings.filter((binding) => binding.assetId !== assetId)
}

function changeLocalPermission(binding: ShotAssetBinding, event: Event) {
  if (props.busy || selectedShot.value?.archivedAt || assetById.value.get(binding.assetId)?.archivedAt) return
  const value = (event.currentTarget as HTMLSelectElement).value
  if (value === 'allowed') binding.localChange = 'allowed'
  if (value === 'locked') delete binding.localChange
}

function chooseDefaultStyle(event: Event) {
  if (props.busy) return
  const select = event.currentTarget as HTMLSelectElement
  const choice = select.value
  if (choice === defaultStyleKey.value) return
  select.value = defaultStyleKey.value
  const binding = styleOptions.value.find(option => option.key === choice)?.binding
  if (binding || !choice) emit('setDefaultStyle', binding ?? null)
}

function saveShot() {
  const shot = selectedShot.value
  const input = draft.value
  if (!shot || shot.archivedAt || !input || !dirty.value || props.busy) return
  if (!input.title.trim() || !input.description.trim()) {
    formError.value = '请填写镜头标题和镜头内容。'
    return
  }
  input.title = input.title.trim()
  if (dirty.value) emit('updateShot', { shotId: shot.id, input: copyShotInput(input) })
}

function applyShotSuggestion(suggestion: Pick<UpdateShotInput, 'description' | 'composition'>) {
  if (!draft.value || dirty.value || props.busy || selectedShot.value?.archivedAt) return
  draft.value.description = suggestion.description
  draft.value.composition = suggestion.composition
}

function compileManifest(input: ManifestCompileInput) {
  const shot = selectedShot.value
  if (shot && !shot.archivedAt && !dirty.value && !props.busy) emit('compileManifest', { shotId: shot.id, input })
}

function createShots() {
  if (!switchVersion(approvedVersion.value?.id ?? '')) return
  emit('createShots')
}

function chooseScriptVersion(event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  if (!switchVersion(select.value)) select.value = activeScriptVersionId.value ?? ''
}

function switchVersion(versionId: string) {
  if (versionId !== activeScriptVersionId.value && canvasUnsaved.value
    && !window.confirm('切换剧本版本会放弃当前画布的未保存改动。是否切换？')) return false
  selectedScriptVersionId.value = versionId
  return true
}

function openCanvas() {
  const versionId = activeScriptVersionId.value
  if (!versionId || props.busy) return
  canvasVersions.add(versionId)
  selectedScriptVersionId.value = versionId
  canvasOpened.value = true
  mode.value = 'canvas'
}

async function returnToCanvas() {
  openCanvas()
  await nextTick()
  directorHeading.value?.focus({ preventScroll: true })
  directorHeading.value?.scrollIntoView({ block: 'nearest' })
}

watch([() => props.startInCanvas, () => props.busy], ([startInCanvas, busy]) => {
  if (startInCanvas && !busy && !canvasOpened.value) openCanvas()
}, { immediate: true })
watch(mode, value => {
  if (value === 'editor') editorOpened.value = true
}, { flush: 'sync' })

async function openCanvasShot(shotId: string) {
  const shot = versionShots.value.find(entry => entry.id === shotId)
  if (!shot) return
  const fromCanvas = mode.value === 'canvas'
  if (selectedSceneId.value) selectedSceneId.value = shot.sceneId
  if (shot.archivedAt) showArchived.value = true
  selectedShotId.value = shot.id
  mode.value = 'editor'
  if (fromCanvas) {
    await nextTick()
    shotEditor.value?.focus({ preventScroll: true })
    shotEditor.value?.scrollIntoView({ block: 'start' })
  }
}

watch(() => props.focusShotId, async shotId => {
  const shot = props.project.shots.find(item => item.id === shotId)
  if (!shot) return
  selectedScriptVersionId.value = shot.scriptVersionId
  await nextTick()
  if (props.focusShotId === shot.id) openCanvasShot(shot.id)
}, { immediate: true })

function createPreview() {
  const shot = selectedShot.value
  if (shot && !shot.archivedAt && !dirty.value && !props.busy) emit('createPreview', shot.id)
}

function openManualShot() {
  const version = manualVersion.value
  if (!version?.scenes.length || props.busy) return
  manualForm.sceneId = selectedSceneId.value || version.scenes[0].id
  manualForm.title = ''
  creatingShot.value = true
}

function submitManualShot() {
  const version = manualVersion.value
  const title = manualForm.title.trim()
  if (props.busy || !title || !version?.scenes.some(scene => scene.id === manualForm.sceneId)) return
  emit('createShot', { versionId: version.id, sceneId: manualForm.sceneId, title })
}

function moveSelectedShot(neighborId: string | undefined) {
  const shot = selectedShot.value
  if (props.busy || !shot || shot.archivedAt || !neighborId) return
  const previousShotIds = activeVersionShots.value.map(entry => entry.id)
  const origin = previousShotIds.indexOf(shot.id)
  const destination = previousShotIds.indexOf(neighborId)
  if (origin < 0 || destination < 0) return
  const shotIds = [...previousShotIds]
  shotIds[origin] = neighborId
  shotIds[destination] = shot.id
  selectedShotId.value = shot.id
  emit('reorderShots', { versionId: shot.scriptVersionId, previousShotIds, shotIds })
}

function toggleShotArchive() {
  const shot = selectedShot.value
  if (props.busy || !shot || dirty.value) return
  emit('setShotArchived', { shotId: shot.id, archived: !shot.archivedAt })
}
</script>

<template>
  <section class="director" aria-labelledby="director-heading">
    <header class="studio-header">
      <div>
        <h1 id="director-heading" ref="directorHeading" tabindex="-1">{{ mode === 'canvas' ? '分镜画布' : '导演工作室' }}</h1>
        <p v-if="mode === 'editor'" class="muted">把已批准的剧本拆成镜头，安排构图、运镜和出场资产。</p>
      </div>
      <div v-if="activeScriptVersion || canCreate || manualVersion?.scenes.length" class="director-actions">
        <div v-if="activeScriptVersion" class="director-modes" role="group" aria-label="导演台视图">
          <button type="button" class="button secondary" :aria-pressed="mode === 'editor'" @click="mode = 'editor'">
            <Clapperboard :size="16" aria-hidden="true" /> 镜头编辑
          </button>
          <button type="button" class="button secondary" :aria-pressed="mode === 'canvas'" :disabled="busy" @click="openCanvas">
            <Network :size="16" aria-hidden="true" /> 专业画布
          </button>
        </div>
        <button v-if="mode === 'editor' && canCreate" type="button" class="button primary" :disabled="busy || creatingShot" @click="createShots">
          <Plus :size="17" aria-hidden="true" /> 从已批准剧本创建镜头
        </button>
        <button v-if="mode === 'editor' && manualVersion?.scenes.length && !creatingShot" type="button" class="button secondary" :disabled="busy" @click="openManualShot">
          <Plus :size="17" aria-hidden="true" /> 手工添加镜头
        </button>
      </div>
    </header>

    <DirectorGenerationUsage v-if="mode === 'editor' && editorOpened" :key="project.id" :project-id="project.id" :refresh-version="usageRefresh" />

    <div v-if="browsableVersions.length > 1 || (mode === 'editor' && (activeScriptVersion?.scenes.length || archivedShotCount || styleOptions.length || project.defaultStyle))" class="director-filters">
      <label v-if="browsableVersions.length > 1" class="script-filter">
        制作剧本
        <select :value="activeScriptVersionId" :disabled="busy" @change="chooseScriptVersion">
          <option v-for="version in browsableVersions" :key="version.id" :value="version.id">
            V{{ version.number }}{{ version.id === approvedVersion?.id ? ' · 当前正式' : '' }}
          </option>
        </select>
      </label>
      <label v-if="mode === 'editor' && activeScriptVersion?.scenes.length" class="script-filter">
        场次
        <select v-model="selectedSceneId" :disabled="busy">
          <option value="">全部场次</option>
          <option v-for="scene in activeScriptVersion.scenes" :key="scene.id" :value="scene.id">{{ scene.title }}</option>
        </select>
      </label>
      <label v-if="mode === 'editor' && archivedShotCount" class="shot-archive-filter">
        <input v-model="showArchived" type="checkbox" :disabled="busy" />
        显示已归档（{{ archivedShotCount }}）
      </label>
      <label v-if="mode === 'editor' && (styleOptions.length || project.defaultStyle)" class="script-filter">
        项目默认画风
        <select :value="defaultStyleKey" :disabled="busy" @change="chooseDefaultStyle">
          <option value="">未设置</option>
          <option v-if="defaultStyleKey && !styleOptions.some(option => option.key === defaultStyleKey)"
            :value="defaultStyleKey" disabled>{{ defaultStyleLabel }}</option>
          <option v-for="option in styleOptions" :key="option.key" :value="option.key">{{ option.label }}</option>
        </select>
      </label>
    </div>

    <DirectorCanvas v-if="canvasOpened && activeScriptVersion" v-show="mode === 'canvas'" :key="activeScriptVersion.id"
      :project-id="project.id" :version-id="activeScriptVersion.id" :shots="versionShots" :assets="project.assets"
      :can-create-shots="canCreate && activeScriptVersion.id === approvedVersion?.id"
      :active="mode === 'canvas'" :busy="busy" @create-shots="createShots" @open-shot="openCanvasShot" @unsaved="canvasUnsaved = $event" />

    <DirectorStoryState v-if="editorOpened && activeScriptVersion && storySceneId" v-show="mode === 'editor'" :key="activeScriptVersion.id"
      :version="activeScriptVersion" :scene-id="storySceneId" :events="project.storyEvents ?? []"
      :assets="project.assets" :can-record="activeScriptVersion.id === approvedVersion?.id" :busy="busy"
      :capture-snapshot="captureStorySnapshot" @record="emit('recordStoryEvent', $event)" />

    <form v-if="creatingShot && manualVersion" v-show="mode === 'editor'" class="director-editor manual-shot-form" @submit.prevent="submitManualShot">
      <fieldset :disabled="busy">
        <legend>手工添加镜头</legend>
        <div class="manual-shot-fields">
          <label>来源场次
            <select v-model="manualForm.sceneId" required>
              <option v-for="scene in manualVersion.scenes" :key="scene.id" :value="scene.id">{{ scene.title }}</option>
            </select>
          </label>
          <label>镜头标题<input v-model="manualForm.title" maxlength="120" required /></label>
        </div>
        <div class="director-actions">
          <button type="button" class="button secondary" @click="creatingShot = false">取消</button>
          <button type="submit" class="button primary" :disabled="!manualForm.title.trim()">添加镜头</button>
        </div>
      </fieldset>
    </form>

    <div v-if="!selectedShot || !draft" v-show="mode === 'editor'" class="director-empty">
      <Clapperboard :size="35" aria-hidden="true" />
      <h2>{{ selectedSceneId ? '此场次暂无可见镜头' : '暂无可见镜头' }}</h2>
      <template v-if="!activeScriptVersion">
        <p class="muted">批准剧本后，即可创建镜头并打开画布。</p>
        <button type="button" class="button primary" :disabled="busy" @click="emit('openScript')">去准备剧本</button>
      </template>
      <p v-else-if="archivedShotCount && !showArchived" class="muted">开启「显示已归档」可查看历史镜头。</p>
    </div>

    <template v-else-if="editorOpened">
      <DirectorShotStrip v-show="mode === 'editor'"
        :project-id="project.id" :shots="visibleShots" :shot-numbers="shotNumbers" :selected-id="selectedShot.id" :compiled-shot-ids="compiledShotIds"
        :dirty-shot-ids="dirtyShotIds" :previews-by-shot="previewsByShot" :busy="busy" @select="selectedShotId = $event"
      />

      <div v-show="mode === 'editor'" class="director-grid">
        <form ref="shotEditor" tabindex="-1" class="director-editor" @submit.prevent="saveShot" @input="formError = ''">
          <header class="editor-header">
            <div><Clapperboard :size="18" aria-hidden="true" /><h2>{{ selectedShot.archivedAt ? '归档镜头' : '镜头编辑' }}</h2></div>
            <div class="director-actions">
              <button v-if="canvasOpened" type="button" class="button secondary" :disabled="busy" @click="returnToCanvas">
                <Network :size="15" aria-hidden="true" /> 返回画布
              </button>
              <template v-if="!selectedShot.archivedAt">
                <button type="button" class="button secondary" :disabled="busy || !orderNeighbors.before" @click="moveSelectedShot(orderNeighbors.before)">
                  <ArrowUp :size="15" aria-hidden="true" /> 上移
                </button>
                <button type="button" class="button secondary" :disabled="busy || !orderNeighbors.after" @click="moveSelectedShot(orderNeighbors.after)">
                  <ArrowDown :size="15" aria-hidden="true" /> 下移
                </button>
                <button type="submit" class="button secondary" :disabled="busy || !dirty">
                  <Save :size="15" aria-hidden="true" /> 保存镜头
                </button>
              </template>
              <button type="button" class="button secondary" :disabled="busy || dirty" @click="toggleShotArchive">
                <ArchiveRestore v-if="selectedShot.archivedAt" :size="15" aria-hidden="true" />
                <Archive v-else :size="15" aria-hidden="true" />
                {{ selectedShot.archivedAt ? '恢复镜头' : '归档镜头' }}
              </button>
            </div>
          </header>

          <fieldset :key="selectedShot.id" :disabled="busy || Boolean(selectedShot.archivedAt)" class="editor-fields">
            <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>
            <details v-if="shotSource" class="director-scene">
              <summary><FileText :size="15" aria-hidden="true" /> {{ shotSource.label }} · {{ shotSource.title }}</summary>
              <p class="scene-location">
                剧本 V{{ shotSource.versionNumber }} · {{ shotSource.isCurrent ? '当前正式版本' : '历史制作版本' }}
                <template v-if="shotSource.location"> · {{ shotSource.location }}</template>
              </p>
              <p class="scene-excerpt">{{ shotSource.text }}</p>
            </details>
            <div class="shot-specs">
              <label class="shot-title">镜头标题<input v-model="draft.title" maxlength="120" required /></label>
              <label>时长（秒）<input v-model.number="draft.seconds" type="number" min="1" max="120" step="1" required /></label>
              <label>画幅
                <select v-model="draft.aspect">
                  <option value="9:16">9:16 竖屏</option>
                  <option value="16:9">16:9 横屏</option>
                  <option value="1:1">1:1 方形</option>
                </select>
              </label>
            </div>
            <label>镜头内容<textarea v-model="draft.description" rows="3" maxlength="4000" required /></label>
            <label>构图与运镜<textarea v-model="draft.composition" rows="2" maxlength="4000" placeholder="例如，中景固定机位，人物从画面左侧入场" /></label>

            <DirectorShotRevisionSuggestion v-if="textModel && shotSource && !selectedShot.archivedAt && !project.archivedAt"
              :key="selectedShot.id" :project-id="project.id" :shot-id="selectedShot.id" :revision="project.revision"
              :model="textModel" :dirty="dirty" @apply="applyShotSuggestion" />

            <section class="bindings" aria-labelledby="bindings-heading">
              <h3 id="bindings-heading"><Layers3 :size="17" aria-hidden="true" /> 绑定资产</h3>
              <p v-if="inheritedStyleLabel" class="muted">继承项目默认画风 · {{ inheritedStyleLabel }}</p>
              <p v-if="boundAssets.length === 0 && availableAssets.length" class="muted">从已批准的资产中选择角色、场景、道具或画风。</p>
              <ul v-if="boundAssets.length" class="binding-list">
                <li v-for="{ binding, asset, referenceCount } in boundAssets" :key="asset.id" class="binding-card">
                  <div class="binding-top">
                    <div class="binding-name">
                      <strong>{{ asset.name }}</strong>
                      <span>{{ assetLabels[asset.type] }}</span>
                      <span v-if="asset.type === 'style'">镜头指定</span>
                      <span v-if="asset.archivedAt">已归档</span>
                      <span v-if="referenceCount">{{ referenceCount }} 张参考图</span>
                    </div>
                    <select v-model="binding.versionId" :aria-label="`${asset.name}版本`" :disabled="Boolean(asset.archivedAt)" class="asset-version">
                      <option v-for="{ version, number } in approvedAssetVersions(asset)" :key="version.id" :value="version.id">
                        版本 {{ number }}
                      </option>
                    </select>
                    <button
                      type="button" class="remove-binding"
                      :aria-label="`移除${asset.name}`"
                      :title="bindingRemovalReason(asset.id) || `移除${asset.name}`"
                      :disabled="Boolean(bindingRemovalReason(asset.id))" @click="removeBinding(asset.id)"
                    ><X :size="16" aria-hidden="true" /></button>
                  </div>
                  <p v-if="!selectedShot.archivedAt && boundPropHolderIds.has(asset.id)" class="muted">移除此角色前，请先清除或更换道具的持有角色。</p>
                  <div class="binding-policy">
                    <label>镜头指示
                      <input v-model="binding.direction" maxlength="1000" placeholder="例如，站在画面左侧，面向窗外" />
                    </label>
                    <label>局部修改
                      <select :value="binding.localChange ?? 'locked'" :disabled="Boolean(asset.archivedAt)" @change="changeLocalPermission(binding, $event)">
                        <option value="locked">锁定</option>
                        <option value="allowed">允许局部修改</option>
                      </select>
                    </label>
                  </div>
                  <DirectorBindingConstraints v-if="asset.type === 'character' || asset.type === 'prop'" v-model="binding.constraints"
                    :kind="asset.type" :characters="boundCharacters" :disabled="busy || Boolean(selectedShot.archivedAt || asset.archivedAt)" />
                </li>
              </ul>
              <div v-if="!selectedShot.archivedAt && availableAssets.length && draft.bindings.length < 30" class="binding-add">
                <select v-model="assetToBind" aria-label="选择已批准的资产">
                  <option value="" disabled>选择已批准的资产</option>
                  <option v-for="asset in availableAssets" :key="asset.id" :value="asset.id">
                    {{ assetLabels[asset.type] }} · {{ asset.name }}
                  </option>
                </select>
                <button type="button" class="button secondary" :disabled="!assetToBind" @click="addBinding">
                  <Plus :size="16" aria-hidden="true" /> 添加
                </button>
              </div>
              <p v-else-if="!selectedShot.archivedAt && draft.bindings.length >= 30" class="muted">每个镜头最多绑定 30 项资产。</p>
              <p v-else-if="!selectedShot.archivedAt && boundAssets.length === 0" class="muted">在资产工作室批准资产版本后，即可在这里添加。</p>
            </section>
          </fieldset>
        </form>

        <div class="director-detail">
          <DirectorPreview
            :key="`preview-${selectedShot.id}`" :project-id="project.id" :shot-id="selectedShot.id"
            :previews="previews" :busy="busy" :dirty="dirty" :archived="Boolean(selectedShot.archivedAt)" @create-preview="createPreview"
          />
          <DirectorManifest
            :key="`manifest-${selectedShot.id}`" :manifests="manifests" :busy="busy" :dirty="dirty"
            :has-current-manifest="compiledShotIds.has(selectedShot.id)" :archived="Boolean(selectedShot.archivedAt)"
            :current-state-manifest-ids="currentStateManifestIds"
            @compile="compileManifest" @result-ready="candidateRefresh += 1" @usage-changed="usageRefresh += 1"
          />
        </div>
        <DirectorCandidateGallery class="director-candidates" :key="`candidates-${selectedShot.id}`"
          :project-id="project.id" :shot-id="selectedShot.id" :refresh-version="candidateRefresh" :archived="Boolean(selectedShot.archivedAt)"
          @review="reviewCandidate = $event" @edit="editCandidate = $event" />
        <DirectorImageRegionEditor v-if="editCandidate && candidateEditManifest && !selectedShot.archivedAt"
          class="director-candidates" :key="editCandidate.id" :project-id="project.id" :manifest="candidateEditManifest"
          :candidate="editCandidate" :busy="busy || dirty" @close="editCandidate = undefined"
          @result-ready="candidateRefresh += 1" @usage-changed="usageRefresh += 1" />
        <div v-if="reviewCandidate && candidateReviewManifest" class="director-candidates candidate-review-panel">
          <div class="candidate-review-heading">
            <span>候选 {{ reviewCandidate.id.slice(0, 8) }}</span>
            <button type="button" class="button secondary" @click="reviewCandidate = undefined">关闭复核</button>
          </div>
          <DirectorContinuityReview :key="reviewCandidate.id" :manifest="candidateReviewManifest" :busy="busy"
            :archived="Boolean(selectedShot.archivedAt)" :candidate-id="reviewCandidate.id" />
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.director { display: grid; gap: 19px; min-width: 0; }
.studio-header, .editor-header, .editor-header > div { display: flex; align-items: center; gap: 11px; }
.studio-header, .editor-header { justify-content: space-between; }
.studio-header p { margin: 7px 0 0; }
.studio-header .button { flex-shrink: 0; }
.director-actions, .director-filters { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.director-actions { justify-content: flex-end; }
.director-modes { display: flex; flex-wrap: wrap; gap: 6px; }
.director-modes [aria-pressed='true'] { border-color: var(--accent); color: var(--accent); }
.director-filters { gap: 13px; }
.script-filter { display: inline-flex; align-items: center; justify-self: start; gap: 9px; }
.script-filter select { width: auto; min-width: 120px; max-width: min(300px, 60vw); }
.shot-archive-filter { display: inline-flex; align-items: center; gap: 6px; }
.shot-archive-filter input { width: 15px; height: 15px; margin: 0; accent-color: var(--accent); }
.manual-shot-form { padding: 14px; }
.manual-shot-form fieldset { display: grid; gap: 12px; min-width: 0; border: 0; margin: 0; padding: 0; }
.manual-shot-form legend { margin-bottom: 9px; color: var(--accent); }
.manual-shot-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 10px; }

.director-empty {
  display: grid;
  min-height: 260px;
  padding: 24px;
  place-content: center;
  justify-items: center;
  text-align: center;
  gap: 10px;
  background: var(--panel);
  border: 1px dashed var(--line);
  border-radius: 14px;
}

.director-empty svg, .editor-header svg, .bindings h3 svg { color: var(--accent); flex: none; }
.director-empty h2, .director-empty p, .studio-header h1, .editor-header h2 { margin: 0; }
.director-empty h2 { font-size: 19px; }
.director-grid { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(270px, 1fr); gap: 16px; align-items: start; }
.director-detail { display: grid; gap: 16px; min-width: 0; }
.director-candidates { grid-column: 1 / -1; }
.candidate-review-panel { padding: 15px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; }
.candidate-review-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
.director-editor { min-width: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.editor-header { flex-wrap: wrap; padding: 13px 18px; border-bottom: 1px solid var(--line); }
.editor-header h2 { font-size: 15px; }
.editor-fields { display: grid; gap: 16px; border: 0; margin: 0; padding: 17px 18px 20px; min-width: 0; }
.editor-fields label { min-width: 0; display: grid; gap: 6px; font-size: 13px; }
.editor-fields :is(input, select, textarea) { min-width: 0; width: 100%; }
.editor-fields textarea { resize: vertical; }
.form-error { margin: 0; color: #ffadb7; font-size: 13px; }

.director-scene {
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--muted);
  font-size: 13px;
  overflow-wrap: anywhere;
}

.director-scene summary { cursor: pointer; }
.director-scene summary svg { vertical-align: text-bottom; margin-right: 4px; }
.scene-location { margin: 10px 0 0; color: var(--accent); }
.scene-excerpt { margin: 8px 0 0; white-space: pre-wrap; max-height: 220px; overflow: auto; line-height: 1.55; }
.shot-specs { display: grid; grid-template-columns: minmax(0, 2fr) minmax(86px, 1fr) minmax(115px, 1fr); gap: 10px; }
.bindings { display: grid; gap: 10px; border-top: 1px solid var(--line); padding-top: 16px; }
.bindings h3 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 14px; }
.bindings p { margin: 0; font-size: 13px; }
.binding-list { display: grid; gap: 8px; list-style: none; margin: 0; padding: 0; }
.binding-card { display: grid; gap: 9px; padding: 9px 11px 11px; border: 1px solid var(--line); border-radius: 8px; }
.binding-top { display: grid; grid-template-columns: minmax(0, 1fr) auto 29px; align-items: center; gap: 8px; }
.binding-name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px 9px; overflow-wrap: anywhere; }
.binding-name strong { font-size: 13px; }
.binding-name span { color: var(--muted); font-size: 11px; }
.binding-top .asset-version { font-size: 12px; }
.binding-policy { display: grid; grid-template-columns: minmax(0, 2fr) minmax(115px, 1fr); gap: 8px; }

.remove-binding {
  display: grid;
  height: 29px;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: 6px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
}

.remove-binding:hover:not(:disabled) { color: var(--ink); border-color: var(--muted); }
.remove-binding:disabled { opacity: .45; cursor: default; }
.binding-add { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }

@media (max-width: 1040px) {
  .director-grid { grid-template-columns: minmax(0, 1fr); }
}

@media (max-width: 580px) {
  .studio-header { align-items: flex-start; flex-direction: column; }
  .director-actions { justify-content: flex-start; }
  .manual-shot-fields { grid-template-columns: minmax(0, 1fr); }
  .binding-policy { grid-template-columns: minmax(0, 1fr); }
  .shot-specs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .shot-title { grid-column: 1 / -1; }
  .editor-fields { padding-inline: 12px; }
}
</style>
