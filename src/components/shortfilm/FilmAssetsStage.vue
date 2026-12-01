<script setup lang="ts">
import { Check, FilePenLine, Plus, UserRound, Shirt, MapPin, Package, Palette } from '@lucide/vue'
import { computed, onBeforeUnmount, reactive, shallowRef, useId, watch } from 'vue'
import type { Asset, AssetType, AssetVersionReference, Project } from '../../../shared/domain'
import type { AssetImageBatchItem } from '../../../shared/asset-image-batch'
import { shortFilmRequiredAssetIds } from '../../../shared/short-film-assets'
import { api, json } from '../../api'
import { useFilmAssetBatch } from '../../useFilmAssetBatch'
import AssetMediaPicker from '../AssetMediaPicker.vue'
import AssetReferenceGeneration from '../AssetReferenceGeneration.vue'
import FilmAssetBatch from './FilmAssetBatch.vue'

const props = defineProps<{
  project: Project
  busy: boolean
  stage: 'asset-design' | 'asset-images'
  refreshProject: () => Promise<void>
}>()
const emit = defineEmits<{
  selectAsset: [target: AssetVersionReference | null]
  busyChange: [busy: boolean]
  projectChange: [project: Project]
}>()

const types = {
  character: { label: '角色', icon: UserRound }, look: { label: '外观', icon: Shirt },
  location: { label: '场景', icon: MapPin }, prop: { label: '道具', icon: Package },
  style: { label: '画风', icon: Palette },
} as const
const typeOrder = Object.keys(types) as AssetType[]
const requiredIds = computed(() => new Set(shortFilmRequiredAssetIds(props.project)))
const assets = computed(() => props.project.assets.filter(asset => !asset.archivedAt && asset.versions.length))
const episodeAssets = computed(() => assets.value.filter(asset => requiredIds.value.has(asset.id)))
const otherAssets = computed(() => assets.value.filter(asset => !requiredIds.value.has(asset.id)))
const batch = useFilmAssetBatch(() => props.project, () => props.stage === 'asset-images' && !props.project.archivedAt,
  updated => emit('projectChange', updated))
const { view: batchView, pending, submitting, loadError, actionError } = batch
const batchItems = computed(() => new Map(batchView.value?.items.map(item => [item.assetId, item])))
const stateLabels: Record<AssetImageBatchItem['state'], string> = {
  approved: '已就绪', reuse: '可复用', generate: '缺图', adopt: '已有任务',
  waiting: '等待处理', queued: '已排队', running: '生成中', uncertain: '等待核对', failed: '可重试', blocked: '需处理',
}
const groups = computed(() => typeOrder.flatMap(type => {
  const items = episodeAssets.value.filter(asset => asset.type === type)
  return items.length ? [{ type, ...types[type], items }] : []
}))
const mediaById = computed(() => new Map(props.project.media.map(item => [item.id, item])))
function hasApprovedImage(asset: Asset) {
  return asset.versions.find(version => version.id === asset.approvedVersionId)
    ?.mediaIds?.some(id => mediaById.value.has(id)) ?? false
}

const assetId = shallowRef('')
const versionId = shallowRef('')
const selected = computed(() => assets.value.find(asset => asset.id === assetId.value)
  ?? (props.stage === 'asset-images' ? episodeAssets.value.find(asset => !hasApprovedImage(asset)) : undefined)
  ?? episodeAssets.value[0]
  ?? assets.value[0])
const selectedVersion = computed(() => selected.value?.versions.find(version => version.id === versionId.value)
  ?? selected.value?.versions.at(-1))
const selectedImages = computed(() => (selectedVersion.value?.mediaIds ?? []).flatMap(id => {
  const image = mediaById.value.get(id)
  return image ? [image] : []
}))
const official = computed(() => Boolean(selectedVersion.value && selected.value?.approvedVersionId === selectedVersion.value.id))
const headingId = useId()
const saving = shallowRef(false)
const locked = computed(() => props.busy || saving.value || submitting.value || Boolean(props.project.archivedAt))
const selectedBatch = computed(() => selected.value && batchItems.value.get(selected.value.id))
const batchProcessing = computed(() => selectedBatch.value
  && ['waiting', 'queued', 'running', 'uncertain', 'adopt'].includes(selectedBatch.value.state))
const error = shallowRef('')
const editing = shallowRef(false)
const creating = shallowRef(false)
const description = shallowRef('')
const mediaIds = shallowRef<string[]>([])
const newAsset = reactive({ type: 'prop' as Exclude<AssetType, 'look'>, name: '', description: '' })
const canSave = computed(() => Boolean(description.value.trim()) && (description.value.trim() !== selectedVersion.value?.description
  || mediaIds.value.join(',') !== (selectedVersion.value?.mediaIds ?? []).join(',')))

watch([saving, editing, creating, submitting], ([busy, hasDraft, adding, sending]) => emit('busyChange', busy || hasDraft || adding || sending))
watch([() => selected.value?.id, () => selected.value?.versions.at(-1)?.id], ([asset, latest], [previousAsset, previousLatest]) => {
  if (asset !== previousAsset) editing.value = false
  else if (latest && latest !== previousLatest && !editing.value) versionId.value = latest
})
watch([() => selected.value?.id, () => selectedVersion.value?.id], ([asset, version]) => {
  emit('selectAsset', asset && version ? { assetId: asset, versionId: version } : null)
}, { immediate: true })
onBeforeUnmount(() => emit('busyChange', false))

function chooseAsset(id: string) {
  assetId.value = id
  versionId.value = ''
  error.value = ''
}

function editVersion() {
  const asset = selected.value
  const version = selectedVersion.value
  if (!asset || !version || locked.value) return
  assetId.value = asset.id
  versionId.value = version.id
  description.value = version.description
  mediaIds.value = [...(version.mediaIds ?? [])]
  editing.value = true
}

async function update(action: () => Promise<void>) {
  if (locked.value) return
  saving.value = true
  error.value = ''
  try {
    await action()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法更新资产，请重试。'
  } finally {
    saving.value = false
  }
}

function saveVersion() {
  const asset = selected.value
  const version = selectedVersion.value
  if (!asset || !version || !canSave.value) return
  const profile = version.profile
    ? { ...version.profile, referenceViews: version.profile.referenceViews.filter(view => mediaIds.value.includes(view.mediaId)) }
    : undefined
  void update(async () => {
    const project = await api<Project>(`/projects/${props.project.id}/assets/${asset.id}/versions`, json('POST', {
      description: description.value.trim(), mediaIds: mediaIds.value, profile,
    }))
    assetId.value = asset.id
    versionId.value = project.assets.find(item => item.id === asset.id)?.versions.at(-1)?.id ?? ''
    emit('projectChange', project)
    editing.value = false
  })
}

function uploadReference(file: File) {
  void update(async () => {
    const project = await api<Project>(`/projects/${props.project.id}/media?filename=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    })
    emit('projectChange', project)
  })
}

function addAsset() {
  const shortFilmVersionId = props.project.approvedScriptId
  if (!shortFilmVersionId || !newAsset.name.trim() || !newAsset.description.trim()) return
  void update(async () => {
    const oldIds = new Set(assets.value.map(asset => asset.id))
    const project = await api<Project>(`/projects/${props.project.id}/assets`, json('POST', {
      type: newAsset.type, name: newAsset.name.trim(), description: newAsset.description.trim(), shortFilmVersionId,
    }))
    const created = project.assets.find(asset => !asset.archivedAt && !oldIds.has(asset.id))
    if (created) chooseAsset(created.id)
    emit('projectChange', project)
    newAsset.name = ''
    newAsset.description = ''
    creating.value = false
  })
}

function includeSelected() {
  const asset = selected.value
  const versionId = props.project.approvedScriptId
  if (!asset || !versionId || requiredIds.value.has(asset.id)) return
  void update(async () => {
    const updated = await api<Project>(`/projects/${props.project.id}/short-film/assets/${asset.id}/include`,
      json('POST', { versionId }))
    emit('projectChange', updated)
  })
}

function approveReference() {
  const asset = selected.value
  const version = selectedVersion.value
  if (!asset || !version || official.value || !selectedImages.value.length) return
  const action = version.approvedAt || version.approved ? 'selection' : 'approve'
  void update(async () => {
    const updated = await api<Project>(`/projects/${props.project.id}/assets/${asset.id}/${action}`,
      json('POST', { versionId: version.id }))
    assetId.value = asset.id
    versionId.value = version.id
    emit('projectChange', updated)
  })
}

async function showGeneratedVersion(id: string) {
  const current = selected.value?.id
  await props.refreshProject()
  if (!current || selected.value?.id !== current) return
  if (selected.value.versions.some(version => version.id === id)) {
    assetId.value = current
    versionId.value = id
  }
}
</script>

<template>
  <section class="film-assets" :aria-labelledby="headingId" :aria-busy="saving">
    <header class="assets-heading">
      <h3 :id="headingId">{{ stage === 'asset-design' ? '角色、场景与道具设计' : '角色、场景与道具图' }}</h3>
      <button v-if="stage === 'asset-design' && !creating && !editing && !project.archivedAt" class="button secondary" type="button"
        :disabled="locked" @click="creating = true"><Plus :size="15" aria-hidden="true" /> 添加本集资产</button>
    </header>
    <FilmAssetBatch v-if="stage === 'asset-images' && !project.archivedAt" :view="batchView" :pending-units="pending?.expectedUnits"
      :submitting="submitting" :busy="locked || editing || creating" :load-error="loadError" :action-error="actionError"
      @submit="batch.submit" @refresh="batch.refresh" />
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <form v-if="creating" class="asset-edit" @submit.prevent="addAsset">
      <div class="asset-fields">
        <label>资产类型
          <select v-model="newAsset.type" :disabled="locked">
            <option value="prop">道具</option><option value="character">角色</option>
            <option value="location">场景</option><option value="style">画风</option>
          </select>
        </label>
        <label>名称<input v-model="newAsset.name" :disabled="locked" required maxlength="120" /></label>
      </div>
      <label>设计描述<textarea v-model="newAsset.description" :disabled="locked" required rows="4" maxlength="4000" /></label>
      <div class="asset-actions">
        <button class="button secondary" type="button" :disabled="locked" @click="creating = false">取消</button>
        <button class="button primary" type="submit" :disabled="locked || !newAsset.name.trim() || !newAsset.description.trim()">保存资产</button>
      </div>
    </form>
    <p v-else-if="!assets.length" class="muted">当前还没有资产设计。</p>
    <div v-else-if="selected && selectedVersion" class="asset-layout">
      <div class="asset-groups" aria-label="短片资产">
        <section v-for="group in groups" :key="group.type" class="asset-group">
          <h4>{{ group.label }}</h4>
          <button v-for="asset in group.items" :key="asset.id" :aria-pressed="asset.id === selected.id"
            :disabled="locked || editing" type="button" class="asset-tab" @click="chooseAsset(asset.id)">
            <component :is="group.icon" :size="16" aria-hidden="true" /><span>{{ asset.name }}</span>
            <small v-if="batchItems.has(asset.id)" class="asset-state">{{ stateLabels[batchItems.get(asset.id)!.state] }}</small>
            <Check v-else-if="stage === 'asset-images' && hasApprovedImage(asset)" :size="14" aria-label="参考图已确认" />
          </button>
        </section>
        <label v-if="otherAssets.length" class="asset-library-select">
          其他项目资产（{{ otherAssets.length }}）
          <select :value="requiredIds.has(selected.id) ? '' : selected.id" :disabled="locked || editing"
            @change="chooseAsset(($event.target as HTMLSelectElement).value)">
            <option disabled value="">选择资产单独处理</option>
            <option v-for="asset in otherAssets" :key="asset.id" :value="asset.id">{{ types[asset.type].label }} · {{ asset.name }}</option>
          </select>
        </label>
      </div>
      <section class="asset-inspect" :aria-label="selected.name">
        <header class="asset-inspect-header">
          <div><p class="muted">{{ types[selected.type].label }}</p><h4>{{ selected.name }}</h4></div>
          <label v-if="selected.versions.length > 1" class="asset-version">查看版本
            <select :value="selectedVersion.id" :disabled="locked || editing" @change="versionId = ($event.target as HTMLSelectElement).value">
              <option v-for="(version, index) in selected.versions" :key="version.id" :value="version.id">
                V{{ index + 1 }}{{ selected.approvedVersionId === version.id ? ' · 正式' : '' }}
              </option>
            </select>
          </label>
        </header>
        <form v-if="editing" class="asset-edit" @submit.prevent="saveVersion">
          <label>设计描述<textarea v-model="description" :disabled="locked" rows="4" required maxlength="4000" /></label>
          <AssetMediaPicker v-if="stage === 'asset-images'" v-model="mediaIds" :project-id="project.id" :media="project.media" :busy="locked"
            @upload="uploadReference" />
          <div class="asset-actions">
            <button class="button secondary" type="button" :disabled="locked" @click="editing = false">取消</button>
            <button class="button primary" type="submit" :disabled="locked || !canSave">保存为新版本</button>
          </div>
        </form>
        <template v-else>
          <p class="asset-description">{{ selectedVersion.description }}</p>
          <p v-if="selectedBatch?.detail" class="muted" role="status">{{ selectedBatch.detail }}</p>
          <div v-if="stage === 'asset-images' && selectedImages.length" class="reference-thumbs">
            <figure v-for="(image, index) in selectedImages" :key="image.id">
              <img :src="`/api/projects/${project.id}/media/${image.id}`" :alt="`${selected.name}参考图 ${index + 1}`"
                loading="lazy" decoding="async" />
              <figcaption>{{ image.filename }}</figcaption>
            </figure>
          </div>
          <div v-if="!project.archivedAt" class="asset-actions">
            <button v-if="!requiredIds.has(selected.id)" class="button secondary" type="button" :disabled="locked" @click="includeSelected">
              <Plus :size="16" aria-hidden="true" /> 加入本集资产
            </button>
            <button class="button secondary" type="button" :disabled="locked" @click="editVersion">
              <FilePenLine :size="16" aria-hidden="true" /> {{ stage === 'asset-design' ? '编辑设计' : '上传或选择参考图' }}
            </button>
            <button v-if="stage === 'asset-images' && selectedImages.length && !official" class="button primary" type="button"
              :disabled="locked" @click="approveReference"><Check :size="16" aria-hidden="true" /> 批准参考图</button>
            <span v-else-if="stage === 'asset-images' && official && selectedImages.length" class="asset-approved">
              <Check :size="16" aria-hidden="true" /> 已批准
            </span>
          </div>
          <AssetReferenceGeneration v-if="stage === 'asset-images' && !project.archivedAt"
            :project-id="project.id" :asset-id="selected.id" :version-id="selectedVersion.id" :busy="locked"
            :disable-generation="Boolean(batchProcessing)" @result="showGeneratedVersion" @jobs-change="batch.refresh" />
        </template>
      </section>
    </div>
  </section>
</template>

<style scoped>
.film-assets, .asset-inspect, .asset-edit, .asset-group { min-width: 0; display: grid; gap: 12px; }
.assets-heading, .asset-inspect-header, .asset-actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.assets-heading h3, .asset-group h4, .asset-inspect-header h4, .asset-inspect-header p { margin: 0; }
.assets-heading h3 { font-size: 1.06rem; }
.asset-layout { display: grid; grid-template-columns: minmax(140px, .72fr) minmax(0, 2.5fr); gap: 16px; }
.asset-groups { display: grid; gap: 14px; align-content: start; min-width: 0; }
.asset-library-select { display: grid; gap: 5px; color: var(--muted); font-size: .78rem; }
.asset-library-select select { min-width: 0; max-width: 100%; }
.asset-group { gap: 4px; }
.asset-group h4 { font-size: .76rem; font-weight: 650; color: var(--muted); margin-block-end: 2px; }
.asset-tab { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 37px; padding: 6px 8px; text-align: left; border: 1px solid transparent; border-radius: 7px; background: transparent; color: inherit; cursor: pointer; }
.asset-tab svg { flex: none; color: var(--muted); }
.asset-state { font-size: .72rem; color: var(--muted); }
.asset-tab span { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.asset-tab[aria-pressed="true"] { border-color: var(--line); background: color-mix(in srgb, var(--accent) 13%, transparent); }
.asset-tab[aria-pressed="true"] svg { color: var(--accent); }
.asset-inspect { align-content: start; padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: color-mix(in srgb, var(--panel) 70%, transparent); }
.asset-inspect-header h4 { font-size: .99rem; }
.asset-inspect-header p, .asset-version { font-size: .78rem; }
.asset-version { display: flex; align-items: center; gap: 6px; }
.asset-version select { min-width: 110px; }
.asset-description { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; line-height: 1.6; }
.asset-actions { justify-content: flex-start; }
.asset-fields { display: grid; grid-template-columns: minmax(100px, .6fr) minmax(130px, 1fr); gap: 10px; }
.asset-approved { display: flex; align-items: center; gap: 5px; color: #9cdcca; font-size: .85rem; }
.reference-thumbs { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 135px), 1fr)); gap: 8px; }
.reference-thumbs figure { margin: 0; min-width: 0; }
.reference-thumbs img { display: block; width: 100%; aspect-ratio: 4 / 3; object-fit: contain; background: #13121a; border-radius: 6px; }
.reference-thumbs figcaption { margin: 5px 0 0; overflow-wrap: anywhere; font-size: .73rem; color: var(--muted); }
@media (max-width: 600px) {
  .asset-layout { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .asset-group { grid-template-columns: repeat(auto-fit, minmax(min(100%, 112px), 1fr)); }
  .asset-group h4 { grid-column: 1 / -1; }
}
</style>
