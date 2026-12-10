<script setup lang="ts">
import { computed, nextTick, reactive, shallowRef, watch } from 'vue'
import { Archive, ArchiveRestore, Boxes, Check, ChevronRight, Clapperboard, GitBranch, ListChecks, LockKeyhole, MapPin, Package, Palette, Plus, Shirt, Sparkles, UserRound } from '@lucide/vue'
import type { AddAssetInput, AssetProfile, AssetReferenceUpgradeInput, AssetReferenceView, AssetRequirement, AssetType, AssetVersionInput, Project } from '../../shared/domain'
import { assetProfileFields } from '../assetProfiles'
import AssetMediaPicker from './AssetMediaPicker.vue'
import AssetProfileEditor from './AssetProfileEditor.vue'
import AssetReferenceGeneration from './AssetReferenceGeneration.vue'
import AssetRevisionSuggestion from './AssetRevisionSuggestion.vue'

const props = defineProps<{ project: Project; busy: boolean; refreshProject: () => Promise<void>; textModel?: string }>()
const emit = defineEmits<{
  addAsset: [input: AddAssetInput]
  addVersion: [input: { assetId: string } & AssetVersionInput]
  extractRequirements: [versionId: string]
  approve: [input: { assetId: string; versionId: string }]
  selectApproved: [input: { assetId: string; versionId: string }]
  upgradeReferences: [input: { assetId: string } & AssetReferenceUpgradeInput]
  setArchived: [input: { assetId: string; archived: boolean }]
  uploadMedia: [file: File]
}>()

const types = {
  character: { label: '角色', icon: UserRound, color: '#b6a4ff' },
  look: { label: '外观', icon: Shirt, color: '#e5a5d0' },
  location: { label: '场景', icon: MapPin, color: '#82cbbd' },
  prop: { label: '道具', icon: Package, color: '#e4bb85' },
  style: { label: '画风', icon: Palette, color: '#92b5f8' },
} satisfies Record<AssetType, { label: string; icon: typeof Boxes; color: string }>
const viewLabels: Record<AssetReferenceView['view'], string> = {
  front: '正面', side: '侧面', 'three-quarter': '四分之三侧面', back: '背面',
  overview: '全景', detail: '细节', other: '其他',
}
const versionLabels = { official: '正式版本 · 已锁定', historical: '历史版本 · 已锁定', draft: '草稿' }
const maxReferenceUpgrade = 100

const createForm = reactive({ type: 'character' as AssetType, name: '', description: '', characterId: '' })
const creating = shallowRef(false)
const createMediaIds = shallowRef<string[]>([])
const createProfile = shallowRef<AssetProfile>()
const addingVersion = shallowRef(false)
const useRevisionSuggestion = shallowRef(false)
const descriptionField = shallowRef<HTMLTextAreaElement>()
const newDescription = shallowRef('')
const newMediaIds = shallowRef<string[]>([])
const newProfile = shallowRef<AssetProfile>()
const query = shallowRef('')
const filter = shallowRef<AssetType | 'all'>('all')
const showArchived = shallowRef(false)
const assetId = shallowRef('')
const versionId = shallowRef('')
const pickedReferenceKeys = shallowRef<string[]>([])
const characters = computed(() => props.project.assets.filter(asset => asset.type === 'character'))
const archivedCount = computed(() => props.project.assets.filter(asset => asset.archivedAt).length)
const listedAssets = computed(() => showArchived.value ? props.project.assets : props.project.assets.filter(asset => !asset.archivedAt))
const requirements = computed(() => props.project.assetRequirements?.scriptVersionId === props.project.approvedScriptId
  ? props.project.assetRequirements : undefined)
const visibleAssets = computed(() => {
  const normalized = query.value.trim().toLocaleLowerCase()
  return listedAssets.value.filter(asset => {
    const matchesType = filter.value === 'all' || asset.type === filter.value
    const matchesName = asset.name.toLocaleLowerCase().includes(normalized)
    return matchesType && matchesName
  })
})
const selectedAsset = computed(() => visibleAssets.value.find(asset => asset.id === assetId.value) ?? visibleAssets.value[0])
const versions = computed(() => [...(selectedAsset.value?.versions ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt)))
const latest = computed(() => versions.value.at(-1))
const selectedVersion = computed(() => versions.value.find(version => version.id === versionId.value) ?? latest.value)
const versionById = computed(() => new Map(versions.value.map((version, index) => [
  version.id, { ...version, number: index + 1 },
])))
const referenceTarget = computed(() => versionById.value.get(selectedAsset.value?.approvedVersionId ?? ''))
const versionState = computed(() => {
  const version = selectedVersion.value
  if (version && version.id === selectedAsset.value?.approvedVersionId) return 'official'
  return version?.approvedAt || version?.approved ? 'historical' : 'draft'
})
const characterName = computed(() => characters.value.find(asset => asset.id === selectedAsset.value?.characterId)?.name)
const versionProfileFields = computed(() => {
  const profile = selectedVersion.value?.profile
  if (!profile) return []
  const fields = assetProfileFields(profile).filter(({ value }) => value.trim())
  if (profile.type === 'prop' && profile.holderCharacterId) {
    const holder = characters.value.find(character => character.id === profile.holderCharacterId)
    if (holder) fields.push({ key: 'holderCharacterId', label: '持有角色', value: holder.name })
  }
  return fields
})
const versionMedia = computed(() => {
  const ids = selectedVersion.value?.mediaIds ?? []
  const views = new Map(selectedVersion.value?.profile?.referenceViews.map(({ mediaId, view }) => [mediaId, view]))
  return ids.flatMap(id => {
    const media = props.project.media.find(image => image.id === id)
    const view = views.get(id)
    return media ? [{ ...media, viewLabel: view ? viewLabels[view] : undefined }] : []
  })
})
const references = computed(() => {
  const asset = selectedAsset.value
  if (!asset) return []
  return props.project.shots.flatMap(shot => shot.bindings
    .filter(binding => binding.assetId === asset.id)
    .map(binding => {
      const version = versionById.value.get(binding.versionId)
      const isCurrent = binding.versionId === referenceTarget.value?.id
      const isApproved = isCurrent || Boolean(version?.approvedAt || version?.approved)
      return {
        key: `${shot.id}:${binding.versionId}`,
        shotId: shot.id,
        fromVersionId: binding.versionId,
        title: shot.title,
        versionNumber: version?.number,
        matchesVersion: binding.versionId === selectedVersion.value?.id,
        status: isCurrent ? '正式版本' : isApproved ? '历史获批版本' : '待核对版本',
        canUpgrade: Boolean(!shot.archivedAt && !asset.archivedAt && referenceTarget.value && isApproved && !isCurrent),
      }
    }))
})
const upgradeableCount = computed(() => references.value.filter(reference => reference.canUpgrade).length)
const pickedReferenceSet = computed(() => new Set(pickedReferenceKeys.value))
const pickedReferences = computed(() => references.value.filter(({ canUpgrade, key }) => canUpgrade && pickedReferenceSet.value.has(key)))
const referenceSelectionLocked = computed(() => props.busy || creating.value || addingVersion.value || Boolean(selectedAsset.value?.archivedAt))
const canCreate = computed(() => Boolean(
  createForm.name.trim()
  && createForm.description.trim()
  && (createForm.type !== 'look' || createForm.characterId),
))
const canAppend = computed(() => {
  const description = newDescription.value.trim()
  const asset = selectedAsset.value
  if (!description || !asset) return false
  if (description !== selectedVersion.value?.description) return true
  const previousIds = selectedVersion.value?.mediaIds ?? []
  if (newMediaIds.value.length !== previousIds.length || newMediaIds.value.some((id, index) => id !== previousIds[index])) return true
  const previous = profileFor(asset.type, selectedVersion.value?.profile, previousIds)
  return profileKey(profileFor(asset.type, newProfile.value, newMediaIds.value)) !== profileKey(previous)
})

watch(() => props.project.id, () => {
  filter.value = 'all'
  query.value = ''
  assetId.value = ''
  showArchived.value = false
  resetCreate()
})

watch(() => props.project.assets, (assets, previousAssets) => {
  if (assets.length <= previousAssets.length || !creating.value) return
  const previousIds = new Set(previousAssets.map(asset => asset.id))
  const added = assets.find(asset => !previousIds.has(asset.id) && asset.type === createForm.type && asset.name === createForm.name.trim())
  if (!added) return
  query.value = ''
  filter.value = 'all'
  assetId.value = added.id
  resetCreate()
})

watch(() => selectedAsset.value?.id, () => {
  versionId.value = ''
  addingVersion.value = false
})

watch(() => selectedAsset.value?.archivedAt, (archivedAt) => {
  if (archivedAt) addingVersion.value = false
})

watch(() => latest.value?.id, (id) => {
  if (id) versionId.value = id
  addingVersion.value = false
})

watch(() => createForm.type, (type) => {
  if (createProfile.value?.type !== type) createProfile.value = undefined
})

watch([
  () => selectedAsset.value?.id,
  () => selectedVersion.value?.id,
  () => referenceTarget.value?.id,
  () => selectedAsset.value?.archivedAt,
  () => props.project.shots,
  creating,
  addingVersion,
], () => {
  pickedReferenceKeys.value = []
})

function profileFor(type: AssetType, profile: AssetProfile | undefined, mediaIds: string[]): AssetProfile | undefined {
  if (profile?.type !== type) return
  const views = new Map(profile.referenceViews.map(({ mediaId, view }) => [mediaId, view]))
  const referenceViews = mediaIds.flatMap(mediaId => {
    const view = views.get(mediaId)
    return view ? [{ mediaId, view }] : []
  })
  if (referenceViews.length || (profile.type === 'prop' && profile.holderCharacterId)
    || assetProfileFields(profile).some(({ value }) => value.trim())) {
    return { ...profile, referenceViews }
  }
}

function profileKey(profile: AssetProfile | undefined) {
  if (!profile) return ''
  return JSON.stringify([
    profile.type,
    assetProfileFields(profile).map(({ value }) => value),
    profile.type === 'prop' ? profile.holderCharacterId : null,
    profile.referenceViews.map(({ mediaId, view }) => [mediaId, view]),
  ])
}

function resetCreate() {
  creating.value = false
  createForm.type = 'character'
  createForm.name = ''
  createForm.description = ''
  createForm.characterId = ''
  createMediaIds.value = []
  createProfile.value = undefined
}

function openRequirement(item: AssetRequirement) {
  if (props.busy) return
  if (item.existingAssetId) {
    query.value = ''
    filter.value = 'all'
    if (props.project.assets.some(asset => asset.id === item.existingAssetId && asset.archivedAt)) showArchived.value = true
    assetId.value = item.existingAssetId
    return
  }
  resetCreate()
  createForm.type = item.type
  createForm.name = item.name
  creating.value = true
}

function submitAsset() {
  if (props.busy || !canCreate.value) return
  emit('addAsset', {
    type: createForm.type,
    name: createForm.name.trim(),
    description: createForm.description.trim(),
    mediaIds: createMediaIds.value,
    profile: profileFor(createForm.type, createProfile.value, createMediaIds.value),
    ...(createForm.type === 'look' ? { characterId: createForm.characterId } : {}),
  })
}

function selectVersion(id: string) {
  versionId.value = id
  addingVersion.value = false
}

async function selectGeneratedVersion(id: string) {
  const assetId = selectedAsset.value?.id
  await props.refreshProject()
  if (selectedAsset.value?.id === assetId && versions.value.some(version => version.id === id)) selectVersion(id)
}

function startVersion(withSuggestion = false) {
  if (props.busy || !selectedAsset.value || selectedAsset.value.archivedAt) return
  newDescription.value = selectedVersion.value?.description ?? ''
  newMediaIds.value = [...(selectedVersion.value?.mediaIds ?? [])]
  newProfile.value = selectedVersion.value?.profile
  useRevisionSuggestion.value = withSuggestion
  addingVersion.value = true
}

async function fillRevisionDescription(description: string) {
  newDescription.value = description
  await nextTick()
  descriptionField.value?.focus()
}

function submitVersion() {
  if (props.busy || !selectedAsset.value || selectedAsset.value.archivedAt || !canAppend.value) return
  emit('addVersion', {
    assetId: selectedAsset.value.id,
    description: newDescription.value.trim(),
    mediaIds: newMediaIds.value,
    profile: profileFor(selectedAsset.value.type, newProfile.value, newMediaIds.value),
  })
}

function confirmVersion() {
  if (props.busy || !selectedAsset.value || selectedAsset.value.archivedAt || !selectedVersion.value) return
  const input = { assetId: selectedAsset.value.id, versionId: selectedVersion.value.id }
  if (versionState.value === 'draft') emit('approve', input)
  if (versionState.value === 'historical') emit('selectApproved', input)
}

function upgradeSelectedReferences() {
  const asset = selectedAsset.value
  const target = referenceTarget.value
  const items = pickedReferences.value.map(({ shotId, fromVersionId }) => ({ shotId, fromVersionId }))
  if (referenceSelectionLocked.value || !asset || !target || !items.length || items.length > maxReferenceUpgrade) return
  pickedReferenceKeys.value = []
  emit('upgradeReferences', { assetId: asset.id, targetVersionId: target.id, items })
}

function toggleAssetArchive() {
  const asset = selectedAsset.value
  if (!asset || props.busy || addingVersion.value || creating.value) return
  emit('setArchived', { assetId: asset.id, archived: !asset.archivedAt })
}
</script>

<template>
  <div class="asset-workspace">
    <section class="studio-panel asset-library" aria-label="项目资产">
      <div class="panel-heading">
        <h2><Boxes :size="18" /> 项目资产 <span class="count">{{ listedAssets.length }}</span></h2>
        <button v-if="!creating" class="button primary" type="button" :disabled="busy" @click="creating = true"><Plus :size="17" /> 新建资产</button>
      </div>

      <section v-if="project.approvedScriptId" class="asset-requirements" aria-labelledby="asset-requirements-title">
        <div class="panel-heading">
          <h3 id="asset-requirements-title"><ListChecks :size="16" aria-hidden="true" /> 剧本资产需求</h3>
          <button v-if="!requirements" class="button secondary" type="button" :disabled="busy"
            @click="emit('extractRequirements', project.approvedScriptId)">提取需求</button>
        </div>
        <ul v-if="requirements?.items.length" class="requirement-list">
          <li v-for="item in requirements.items" :key="`${item.type}:${item.name}`" class="requirement-row">
            <span><strong>{{ item.name }}</strong><small class="muted">{{ types[item.type].label }} · {{ item.sceneIds.length }} 场</small></span>
            <button class="button secondary" type="button" :disabled="busy || (creating && !item.existingAssetId)"
              :aria-label="`${item.existingAssetId ? '查看' : '新建'}${item.name}`" @click="openRequirement(item)">
              {{ item.existingAssetId ? '已匹配' : '待建档' }}
            </button>
          </li>
        </ul>
        <p v-else-if="requirements" class="muted requirements-empty">这版剧本没有待建档的资产。</p>
      </section>

      <form v-if="creating" class="asset-form" @submit.prevent="submitAsset">
        <div class="form-row">
          <label class="field">类型
            <select v-model="createForm.type" :disabled="busy">
              <option v-for="(type, key) in types" :key="key" :value="key">{{ type.label }}</option>
            </select>
          </label>
          <label class="field">名称
            <input v-model="createForm.name" type="text" maxlength="120" placeholder="输入资产名称" :disabled="busy" required />
          </label>
        </div>
        <label v-if="createForm.type === 'look'" class="field">所属角色
          <select v-model="createForm.characterId" :disabled="busy" required>
            <option disabled value="">请选择已有角色</option>
            <option v-for="character in characters" :key="character.id" :value="character.id">{{ character.name }}</option>
          </select>
        </label>
        <p v-if="createForm.type === 'look' && !characters.length" class="form-hint muted">先创建角色，再添加其外观版本。</p>
        <label class="field">资产描述
          <textarea v-model="createForm.description" rows="4" maxlength="4000" placeholder="记录制作时需要保持一致的特征。" :disabled="busy" required />
        </label>
        <AssetMediaPicker v-model="createMediaIds" :project-id="project.id" :media="project.media" :busy="busy" @upload="emit('uploadMedia', $event)" />
        <AssetProfileEditor v-model="createProfile" :type="createForm.type" :media="project.media"
          :media-ids="createMediaIds" :characters="characters" :view-labels="viewLabels" :busy="busy" />
        <div class="actions">
          <button class="button secondary" type="button" :disabled="busy" @click="resetCreate">取消</button>
          <button class="button primary" type="submit" :disabled="busy || !canCreate">保存资产</button>
        </div>
      </form>

      <label v-if="archivedCount" class="archive-filter">
        <input v-model="showArchived" type="checkbox" :disabled="busy" />
        显示已归档（{{ archivedCount }}）
      </label>
      <template v-if="listedAssets.length">
        <div class="filter-row" role="group" aria-label="按资产类型筛选">
          <button type="button" class="filter" :aria-pressed="filter === 'all'" :disabled="busy" @click="filter = 'all'">全部</button>
          <button v-for="(type, key) in types" :key="key" type="button" class="filter" :aria-pressed="filter === key" :disabled="busy" @click="filter = key">{{ type.label }}</button>
        </div>
        <input v-model="query" class="asset-search" type="search" autocomplete="off" aria-label="搜索资产名称" placeholder="搜索资产名称" :disabled="busy" />
        <div v-if="visibleAssets.length" class="asset-list" role="group" aria-label="选择资产">
          <button
            v-for="asset in visibleAssets"
            :key="asset.id"
            type="button"
            class="asset-card"
            :aria-pressed="selectedAsset?.id === asset.id"
            :disabled="busy"
            @click="assetId = asset.id"
          >
            <span class="asset-icon" :style="{ color: types[asset.type].color }"><component :is="types[asset.type].icon" :size="20" /></span>
            <span class="asset-name">
              <strong>{{ asset.name }}</strong>
              <small>{{ types[asset.type].label }} · {{ asset.versions.length }} 个版本<template v-if="asset.archivedAt"> · 已归档</template></small>
            </span>
            <ChevronRight :size="16" class="card-arrow" />
          </button>
        </div>
        <p v-else class="empty muted">没有符合当前筛选的资产。</p>
      </template>
      <p v-else-if="!creating" class="empty muted">{{ archivedCount ? '显示已归档可查看历史资产。' : '添加角色、场景或道具，供分镜使用。' }}</p>
    </section>

    <div v-if="selectedAsset" class="asset-detail">
      <section class="studio-panel">
        <div class="panel-heading">
          <div class="asset-title">
            <span class="asset-icon" :style="{ color: types[selectedAsset.type].color }"><component :is="types[selectedAsset.type].icon" :size="22" /></span>
            <div>
              <h2>{{ selectedAsset.name }}</h2>
              <p class="muted">
                {{ types[selectedAsset.type].label }}<template v-if="characterName"> · {{ characterName }}</template>
                <span class="asset-state" :class="{ 'asset-archived': selectedAsset.archivedAt }">{{ selectedAsset.archivedAt ? '已归档' : '启用' }}</span>
              </p>
            </div>
          </div>
          <div v-if="!addingVersion" class="actions">
            <button v-if="selectedVersion && !selectedAsset.archivedAt && !project.archivedAt" class="button secondary" type="button"
              :disabled="busy" @click="startVersion(true)"><Sparkles :size="16" aria-hidden="true" /> AI 修改</button>
            <button v-if="!selectedAsset.archivedAt" class="button secondary" type="button" :disabled="busy" @click="startVersion()">
              <Plus :size="16" aria-hidden="true" /> 新增版本
            </button>
            <button class="button secondary" type="button" :disabled="busy || creating" @click="toggleAssetArchive">
              <ArchiveRestore v-if="selectedAsset.archivedAt" :size="16" aria-hidden="true" />
              <Archive v-else :size="16" aria-hidden="true" />
              {{ selectedAsset.archivedAt ? '恢复资产' : '归档资产' }}
            </button>
          </div>
        </div>

        <div v-if="versions.length" class="version-picker" role="group" aria-label="选择资产版本">
          <button
            v-for="(version, index) in versions"
            :key="version.id"
            class="filter"
            type="button"
            :aria-pressed="version.id === selectedVersion?.id"
            :disabled="busy"
            @click="selectVersion(version.id)"
          >
            V{{ index + 1 }}<Check v-if="version.id === selectedAsset.approvedVersionId" :size="14" aria-label="正式版本" />
          </button>
        </div>

        <form v-if="addingVersion" class="asset-form" @submit.prevent="submitVersion">
          <AssetRevisionSuggestion v-if="useRevisionSuggestion && selectedVersion" :key="selectedVersion.id" :project-id="project.id"
            :asset-id="selectedAsset.id" :version-id="selectedVersion.id" :version-number="versionById.get(selectedVersion.id)?.number ?? 1"
            :text-model="textModel" :busy="busy" @apply="fillRevisionDescription" />
          <label class="field">新版本描述
            <textarea ref="descriptionField" v-model="newDescription" rows="6" maxlength="4000" :disabled="busy" required />
          </label>
          <AssetMediaPicker v-model="newMediaIds" :project-id="project.id" :media="project.media" :busy="busy" @upload="emit('uploadMedia', $event)" />
          <AssetProfileEditor v-model="newProfile" :type="selectedAsset.type" :media="project.media"
            :media-ids="newMediaIds" :characters="characters" :view-labels="viewLabels" :busy="busy" />
          <div class="actions">
            <button class="button secondary" type="button" :disabled="busy" @click="addingVersion = false">取消</button>
            <button class="button primary" type="submit" :disabled="busy || !canAppend">保存新版本</button>
          </div>
        </form>
        <template v-else-if="selectedVersion">
          <pre class="asset-description">{{ selectedVersion.description }}</pre>
          <dl v-if="versionProfileFields.length" class="asset-profile">
            <div v-for="{ key, label, value } in versionProfileFields" :key="key">
              <dt>{{ label }}</dt><dd>{{ value }}</dd>
            </div>
          </dl>
          <section v-if="versionMedia.length" class="version-media">
            <h3>参考图</h3>
            <ul class="media-list">
              <li v-for="image in versionMedia" :key="image.id">
                <a :href="`/api/projects/${project.id}/media/${image.id}`" target="_blank" rel="noopener">
                  <img :src="`/api/projects/${project.id}/media/${image.id}`" alt="" loading="lazy" decoding="async" />
                  <span :title="image.filename">{{ image.filename }}</span>
                  <span v-if="image.viewLabel" class="muted">{{ image.viewLabel }}</span>
                </a>
              </li>
            </ul>
          </section>
          <AssetReferenceGeneration v-if="!selectedAsset.archivedAt" :project-id="project.id" :asset-id="selectedAsset.id"
            :version-id="selectedVersion.id" :busy="busy" @result="selectGeneratedVersion" />
          <div class="version-actions">
            <span class="version-status" :class="versionState === 'official' ? 'approved' : 'muted'">
              <LockKeyhole v-if="versionState !== 'draft'" :size="15" aria-hidden="true" /> {{ versionLabels[versionState] }}
            </span>
            <button v-if="!selectedAsset.archivedAt && versionState !== 'official'" class="button primary" type="button" :disabled="busy" @click="confirmVersion">
              <Check :size="17" aria-hidden="true" /> {{ versionState === 'historical' ? '设为正式版本' : '批准版本' }}
            </button>
          </div>
          <p v-if="!selectedAsset.archivedAt && versionState !== 'draft'" class="muted version-note">内容调整保存为新草稿。镜头按各自绑定的版本制作。</p>
        </template>
      </section>

      <section class="studio-panel references-panel">
        <div class="panel-heading">
          <h2><GitBranch :size="18" /> 镜头引用</h2>
          <span class="muted">{{ references.length }} 条绑定</span>
        </div>
        <ul v-if="references.length" class="reference-list">
          <li v-for="reference in references" :key="reference.key" class="reference">
            <span class="reference-title">
              <input v-if="reference.canUpgrade" v-model="pickedReferenceKeys" type="checkbox" :value="reference.key"
                :aria-label="`选择镜头 ${reference.title} 的 V${reference.versionNumber} 绑定`"
                :disabled="referenceSelectionLocked || (pickedReferences.length >= maxReferenceUpgrade && !pickedReferenceSet.has(reference.key))" />
              <Clapperboard :size="16" aria-hidden="true" /> {{ reference.title }}
            </span>
            <span :class="reference.matchesVersion ? 'active-reference' : 'muted'">
              {{ reference.versionNumber ? `V${reference.versionNumber} · ${reference.status}` : reference.status }}
              <template v-if="reference.matchesVersion"> · 当前查看</template>
            </span>
          </li>
        </ul>
        <p v-else class="muted no-references">暂未绑定到镜头。</p>
        <div v-if="referenceTarget && upgradeableCount" class="reference-upgrade">
          <p class="muted">
            目标 V{{ referenceTarget.number }} · 可更新 {{ upgradeableCount }} 条 · 已选 {{ pickedReferences.length }} 条
            <template v-if="upgradeableCount > maxReferenceUpgrade"> · 单次最多 {{ maxReferenceUpgrade }} 条</template>
          </p>
          <button class="button primary" type="button" :disabled="referenceSelectionLocked || !pickedReferences.length" @click="upgradeSelectedReferences">
            更新所选镜头绑定
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.asset-workspace { display: grid; grid-template-columns: minmax(280px, 0.8fr) minmax(0, 1.2fr); align-items: start; gap: 16px; }
.asset-detail { display: grid; gap: 16px; min-width: 0; }
.studio-panel { min-width: 0; padding: 22px; border: 1px solid var(--line); border-radius: 16px; background: var(--panel); }
.panel-heading { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
.panel-heading h2 { margin: 0; display: flex; align-items: center; gap: 8px; overflow-wrap: anywhere; }
.panel-heading h2 svg { flex-shrink: 0; color: var(--accent); }
.asset-requirements { margin-top: 15px; padding-top: 12px; border-top: 1px solid var(--line); }
.asset-requirements h3 { display: inline-flex; align-items: center; gap: 6px; margin: 0; font-size: .96rem; }
.asset-requirements h3 svg { color: var(--accent); flex-shrink: 0; }
.requirement-list { display: grid; gap: 5px; max-height: 260px; overflow: auto; margin: 8px 0 0; padding: 0; list-style: none; }
.requirement-row { display: grid; grid-template-columns: minmax(0, 1fr) max-content; align-items: center; gap: 8px; padding: 6px 0; }
.requirement-row strong, .requirement-row small { display: block; overflow-wrap: anywhere; }
.requirement-row .button { min-height: 32px; padding: 5px 8px; font-size: .82rem; }
.requirements-empty { margin: 8px 0 0; }
.count { color: var(--muted); font-size: 0.82rem; font-weight: 500; }
.asset-form { display: grid; gap: 12px; padding: 14px; margin-top: 14px; border: 1px solid var(--line); border-radius: 9px; }
.form-row { display: grid; grid-template-columns: minmax(84px, 0.42fr) minmax(0, 1fr); gap: 10px; }
.field { display: grid; gap: 5px; min-width: 0; }
.field input, .field textarea, .field select, .asset-search { min-width: 0; width: 100%; }
.field textarea { resize: vertical; }
.form-hint { margin: 0; font-size: 0.85rem; }
.actions, .version-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; align-items: center; gap: 8px; }
.version-actions { margin-top: 12px; justify-content: space-between; }
.filter-row, .version-picker { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 15px; }
.archive-filter { display: inline-flex; align-items: center; gap: 6px; margin-top: 13px; font-size: .85rem; }
.archive-filter input { width: 15px; height: 15px; flex: none; margin: 0; accent-color: var(--accent); }
.filter {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
}
.filter:hover { color: var(--ink); }
.filter[aria-pressed='true'] { border-color: color-mix(in srgb, var(--accent) 48%, var(--line)); background: color-mix(in srgb, var(--accent) 12%, transparent); color: var(--accent); }
.asset-search { margin-top: 13px; }
.asset-list { display: grid; gap: 7px; margin-top: 12px; }
.asset-card {
  display: grid;
  align-items: center;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 9px;
  width: 100%;
  padding: 9px;
  text-align: left;
  font: inherit;
  background: transparent;
  color: var(--ink);
  border: 1px solid var(--line);
  border-radius: 9px;
  cursor: pointer;
}
.asset-card:hover, .asset-card[aria-pressed='true'] { border-color: color-mix(in srgb, var(--accent) 48%, var(--line)); background: color-mix(in srgb, var(--accent) 8%, transparent); }
.asset-name { display: grid; gap: 2px; overflow-wrap: anywhere; }
.asset-name small, .card-arrow { color: var(--muted); }
.asset-icon { display: grid; flex-shrink: 0; place-items: center; width: 40px; height: 40px; border-radius: 9px; background: color-mix(in srgb, currentColor 13%, transparent); }
.asset-title { display: flex; align-items: center; gap: 10px; }
.asset-title p { margin: 2px 0 0; font-size: 0.85rem; }
.asset-state { display: inline-block; margin-left: 6px; padding: 1px 5px; border-radius: 4px; color: #8cddb3; background: #202d2e; }
.asset-archived { color: var(--muted); background: var(--shell); }
.asset-description { padding: 12px; margin: 12px 0 0; background: color-mix(in srgb, var(--panel) 90%, black); border: 1px solid var(--line); border-radius: 9px; font: inherit; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.asset-profile { display: grid; gap: 7px; margin: 12px 0 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; }
.asset-profile > div { display: grid; grid-template-columns: 5em minmax(0, 1fr); gap: 8px; }
.asset-profile dt { color: var(--muted); }
.asset-profile dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.version-media { margin-top: 16px; }
.version-media h3 { margin: 0 0 8px; font-size: 0.96rem; }
.media-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 113px), 1fr)); gap: 8px; list-style: none; margin: 0; padding: 0; }
.media-list a { display: grid; gap: 5px; padding: 5px; border: 1px solid var(--line); border-radius: 7px; color: var(--ink); text-decoration: none; }
.media-list a:hover { border-color: var(--accent); }
.media-list img { display: block; width: 100%; height: 86px; object-fit: contain; border-radius: 4px; background: #11131b; }
.media-list span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.8rem; }
.version-status, .reference span { display: flex; align-items: center; gap: 6px; }
.version-status { font-size: 0.84rem; }
.approved { color: #8cddb3; }
.version-note { margin: 8px 0 0; font-size: .85rem; }
.reference-list { display: grid; gap: 8px; list-style: none; margin: 13px 0 0; padding: 0; }
.reference { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 7px; padding: 9px 11px; border: 1px solid var(--line); border-radius: 8px; overflow-wrap: anywhere; }
.reference svg { flex-shrink: 0; color: var(--muted); }
.reference-title input { width: 15px; height: 15px; flex: none; margin: 0; accent-color: var(--accent); }
.reference-upgrade { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.reference-upgrade p { margin: 0; font-size: .85rem; }
.active-reference { color: var(--accent); }
.empty, .no-references { margin: 16px 0 0; }
@media (max-width: 860px) {
  .asset-workspace { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 550px) {
  .studio-panel { padding: 16px; }
  .form-row { grid-template-columns: minmax(0, 1fr); }
}
</style>
