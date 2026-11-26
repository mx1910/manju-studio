<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { Image as ImageIcon, RefreshCw } from '@lucide/vue'
import type { ShotPreview } from '../../../shared/domain.js'

const props = defineProps<{
  projectId: string
  shotId: string
  previews: ShotPreview[]
  busy: boolean
  dirty: boolean
  archived: boolean
}>()
const emit = defineEmits<{ createPreview: [] }>()

const selectedId = shallowRef('')
const latest = computed(() => props.previews[0])
const selected = computed(() => props.previews.find(preview => preview.id === selectedId.value) ?? latest.value)
const imageUrl = computed(() => selected.value
  ? `/api/projects/${props.projectId}/shots/${props.shotId}/preview/${selected.value.id}`
  : '',
)

watch(() => latest.value?.id, () => { selectedId.value = '' })

function selectVersion(event: Event) {
  selectedId.value = (event.currentTarget as HTMLSelectElement).value
}
</script>

<template>
  <section class="preview-panel" aria-labelledby="director-preview-heading">
    <header class="preview-header">
      <h2 id="director-preview-heading"><ImageIcon :size="18" aria-hidden="true" /> 本地镜头预览</h2>
    </header>
    <div class="preview-body">
      <p class="muted">{{ archived ? '归档镜头的占位图。' : '本地生成占位图，用于核对分镜和版本。' }}</p>
      <figure v-if="selected" class="preview-image">
        <a :href="imageUrl" target="_blank" rel="noopener" title="打开原尺寸占位图">
          <img :src="imageUrl" alt="当前镜头占位图" decoding="async" />
        </a>
        <figcaption>
          <span>占位图 V{{ selected.revision }}</span>
          <code :title="selected.sha256">{{ selected.sha256.slice(0, 12) }}</code>
        </figcaption>
      </figure>
      <div v-else class="preview-empty">
        <ImageIcon :size="22" aria-hidden="true" /><span>本镜尚无占位图</span>
      </div>

      <label v-if="previews.length > 1" class="preview-version">
        选择占位图版本
        <select :value="selected?.id" :disabled="busy" @change="selectVersion">
          <option v-for="preview in previews" :key="preview.id" :value="preview.id">
            版本 {{ preview.revision }}{{ preview.id === latest?.id ? ' · 最新' : '' }}
          </option>
        </select>
      </label>
      <button v-if="!archived" type="button" class="button secondary" :disabled="busy || dirty" @click="emit('createPreview')">
        <RefreshCw v-if="latest" :size="16" aria-hidden="true" />
        <ImageIcon v-else :size="16" aria-hidden="true" />
        {{ latest ? '重做本镜占位图' : '生成本地占位图' }}
      </button>
      <p v-if="!archived && dirty" class="muted">保存镜头后可生成占位图。</p>
    </div>
  </section>
</template>

<style scoped>
.preview-panel { min-width: 0; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
.preview-header { padding: 14px 16px; border-bottom: 1px solid var(--line); }
.preview-header h2 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 15px; }
.preview-header svg, .preview-empty svg { color: var(--accent); }
.preview-body { display: grid; gap: 12px; padding: 13px 16px 16px; }
.preview-body p { margin: 0; font-size: 13px; }
.preview-image { display: grid; gap: 7px; min-width: 0; margin: 0; }
.preview-image a, .preview-empty { min-width: 0; min-height: 102px; border-radius: 8px; border: 1px solid var(--line); background: #11131b; }
.preview-image a { display: flex; align-items: center; justify-content: center; overflow: hidden; }
.preview-image a:hover { border-color: var(--accent); }
.preview-image img { display: block; width: 100%; max-height: 260px; object-fit: contain; }
.preview-image figcaption { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 5px; color: var(--muted); font-size: 12px; }
.preview-empty { display: grid; place-content: center; justify-items: center; gap: 7px; color: var(--muted); font-size: 12px; }
.preview-version { gap: 5px; font-size: 12px; }
</style>
