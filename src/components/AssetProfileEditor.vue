<script setup lang="ts">
import { computed } from 'vue'
import { assetReferenceViewKinds } from '../../shared/domain'
import type { Asset, AssetProfile, AssetReferenceView, ProjectMedia } from '../../shared/domain'
import { assetProfileFields, emptyAssetProfile } from '../assetProfiles'

const props = defineProps<{
  type: AssetProfile['type']
  media: ProjectMedia[]
  mediaIds: string[]
  characters: Pick<Asset, 'id' | 'name'>[]
  viewLabels: Record<AssetReferenceView['view'], string>
  busy: boolean
}>()
const model = defineModel<AssetProfile>()

const legends = { character: '角色特征', location: '场景特征', look: '外观特征', prop: '道具特征', style: '画风特征' }
const profile = computed(() => model.value?.type === props.type ? model.value : emptyAssetProfile(props.type))
const fields = computed(() => assetProfileFields(profile.value))
const views = computed(() => new Map(profile.value.referenceViews.map(({ mediaId, view }) => [mediaId, view])))
const selectedMedia = computed(() => {
  const byId = new Map(props.media.map(image => [image.id, image]))
  return props.mediaIds.flatMap(id => {
    const image = byId.get(id)
    return image ? [image] : []
  })
})

function setField(key: string, event: Event) {
  model.value = { ...profile.value, [key]: (event.currentTarget as HTMLInputElement).value }
}

function setHolder(event: Event) {
  if (profile.value.type !== 'prop') return
  const next = { ...profile.value }
  const holderId = (event.currentTarget as HTMLSelectElement).value
  if (props.characters.some(character => character.id === holderId)) next.holderCharacterId = holderId
  else delete next.holderCharacterId
  model.value = next
}

function setView(mediaId: string, event: Event) {
  const value = (event.currentTarget as HTMLSelectElement).value
  const view = assetReferenceViewKinds.find(kind => kind === value)
  const referenceViews = profile.value.referenceViews.filter(reference => reference.mediaId !== mediaId)
  if (view) referenceViews.push({ mediaId, view })
  model.value = { ...profile.value, referenceViews }
}
</script>

<template>
  <fieldset class="profile-editor" :disabled="busy">
    <legend>{{ legends[type] }}</legend>
    <div class="profile-fields">
      <label v-for="field in fields" :key="field.key">{{ field.label }}
        <input :value="field.value" maxlength="1000" @input="setField(field.key, $event)" />
      </label>
      <label v-if="profile.type === 'prop'">持有角色
        <select :value="profile.holderCharacterId ?? ''" @change="setHolder">
          <option value="">无持有角色</option>
          <option v-for="character in characters" :key="character.id" :value="character.id">{{ character.name }}</option>
        </select>
      </label>
    </div>
    <div v-if="selectedMedia.length" class="profile-views">
      <p>参考图角度</p>
      <label v-for="image in selectedMedia" :key="image.id" class="profile-view">
        <span :title="image.filename">{{ image.filename }}</span>
        <select :value="views.get(image.id) ?? ''" :aria-label="`${image.filename}的参考图角度`" @change="setView(image.id, $event)">
          <option value="">未标注</option>
          <option v-for="view in assetReferenceViewKinds" :key="view" :value="view">{{ viewLabels[view] }}</option>
        </select>
      </label>
    </div>
  </fieldset>
</template>

<style scoped>
.profile-editor { min-inline-size: 0; margin: 0; padding: 10px; border: 1px solid var(--line); border-radius: 8px; }
.profile-editor legend { color: var(--muted); padding-inline: 4px; }
.profile-fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.profile-fields label, .profile-view { gap: 4px; min-width: 0; font-size: .85rem; }
.profile-views { display: grid; gap: 6px; margin-top: 10px; }
.profile-views p { margin: 0; color: var(--muted); font-size: .85rem; }
.profile-view { display: grid; grid-template-columns: minmax(0, 1fr) minmax(90px, .6fr); align-items: center; gap: 8px; }
.profile-view span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.profile-view select { padding-block: 5px; }
@media (max-width: 550px) {
  .profile-fields { grid-template-columns: minmax(0, 1fr); }
}
</style>
