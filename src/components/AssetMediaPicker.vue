<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { Upload } from '@lucide/vue'
import type { ProjectMedia } from '../../shared/domain'

const props = defineProps<{ projectId: string; media: ProjectMedia[]; busy: boolean }>()
const pickedIds = defineModel<string[]>({ required: true })
const emit = defineEmits<{ upload: [file: File] }>()

const maximum = 12
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])
const input = shallowRef<HTMLInputElement | null>(null)
const error = shallowRef('')
const atLimit = computed(() => pickedIds.value.length >= maximum)
const recentMedia = computed(() => [...props.media].sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
let beforeUpload: Set<string> | undefined

watch([() => props.busy, () => props.media], ([busy, media]) => {
  if (busy || !beforeUpload) return
  const previousIds = beforeUpload
  beforeUpload = undefined
  const added = media.find(image => !previousIds.has(image.id))
  if (added && !atLimit.value && !pickedIds.value.includes(added.id)) {
    pickedIds.value = [...pickedIds.value, added.id]
  }
})

function selectFile(event: Event) {
  const fileInput = event.currentTarget as HTMLInputElement
  const file = fileInput.files?.item(0)
  fileInput.value = ''
  error.value = ''
  if (!file || props.busy || atLimit.value) return

  if (!(imageTypes.has(file.type) || (!file.type && /\.(?:png|jpe?g|webp)$/iu.test(file.name)))) {
    error.value = '请选择 PNG、JPEG 或 WebP 图片。'
    return
  }
  if (file.size === 0 || file.size > 5 * 1024 * 1024) {
    error.value = '图片不能为空，且单张大小须在 5 MiB 以内。'
    return
  }

  beforeUpload = new Set(props.media.map(image => image.id))
  emit('upload', file)
}
</script>

<template>
  <fieldset class="media-picker" :disabled="busy">
    <legend>参考图</legend>
    <div class="picker-actions">
      <span class="muted">已选 {{ pickedIds.length }} / {{ maximum }} 张</span>
      <input ref="input" type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" hidden @change="selectFile" />
      <button class="button secondary" type="button" :disabled="atLimit" @click="input?.click()"><Upload :size="16" /> 上传参考图</button>
    </div>
    <p class="muted picker-help">支持 PNG、JPEG、WebP，单张 ≤ 5 MiB。</p>
    <p v-if="error" class="picker-error" role="alert">{{ error }}</p>
    <div v-if="recentMedia.length" class="picker-items" role="group" aria-label="选择项目中的参考图">
      <label v-for="image in recentMedia" :key="image.id" class="media-option">
        <img :src="`/api/projects/${projectId}/media/${image.id}`" alt="" loading="lazy" decoding="async" />
        <input v-model="pickedIds" type="checkbox" :value="image.id" :disabled="atLimit && !pickedIds.includes(image.id)" />
        <span :title="image.filename">{{ image.filename }}</span>
      </label>
    </div>
  </fieldset>
</template>

<style scoped>
.media-picker { min-width: 0; margin: 0; padding: 9px 10px 10px; border: 1px solid var(--line); border-radius: 8px; }
.media-picker legend { padding: 0 4px; color: #ddd9e6; }
.picker-actions { display: flex; justify-content: space-between; flex-wrap: wrap; align-items: center; gap: 6px; }
.picker-help, .picker-error { margin: 7px 0 0; font-size: 0.82rem; }
.picker-error { color: #ffd2da; }
.picker-items { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 104px), 1fr)); align-items: start; gap: 7px; max-height: 265px; padding: 4px; margin: 8px -4px 0; overflow: auto; }
.media-option { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 6px; padding: 5px; min-width: 0; border: 1px solid var(--line); border-radius: 7px; cursor: pointer; }
.media-option:has(:checked) { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 9%, transparent); }
.media-option:has(:disabled) { opacity: .65; cursor: default; }
.media-option img { grid-column: 1 / -1; display: block; width: 100%; height: 64px; border-radius: 4px; object-fit: contain; background: #11131b; }
.media-option input { width: 15px; height: 15px; margin: 0; padding: 0; accent-color: var(--accent); }
.media-option span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 0.78rem; }
</style>
