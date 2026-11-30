<script setup lang="ts">
import { ImagePlus, X } from '@lucide/vue'
import { shallowRef, useId, useTemplateRef } from 'vue'

defineProps<{ disabled: boolean; filename?: string }>()
const emit = defineEmits<{ select: [file: File]; remove: [] }>()
const fileInput = useTemplateRef<HTMLInputElement>('fileInput')
const errorId = useId()
const error = shallowRef('')

function selectFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (!file.size || file.size > 5 * 1024 * 1024) {
    error.value = '请选择 5 MB 以内的 PNG、JPEG 或 WebP 图片。'
    return
  }
  if (!/\.(?:png|jpe?g|webp)$/iu.test(file.name)) {
    error.value = '支持 PNG、JPEG 和 WebP 图片。'
    return
  }
  error.value = ''
  emit('select', file)
}
</script>

<template>
  <div class="reference-input">
    <input ref="fileInput" type="file" hidden accept=".png,.jpg,.jpeg,.webp" :disabled="disabled" @change="selectFile">
    <button class="button secondary" type="button" :disabled="disabled"
      :aria-describedby="error ? errorId : undefined" @click="fileInput?.click()">
      <ImagePlus :size="16" aria-hidden="true" /> {{ filename ? '更换参考图' : '上传参考图' }}
    </button>
    <span v-if="filename" class="reference-filename">{{ filename }}</span>
    <button v-if="filename" class="button secondary reference-remove" type="button" :disabled="disabled"
      aria-label="移除参考图" @click="emit('remove')"><X :size="16" aria-hidden="true" /></button>
    <span v-if="error" :id="errorId" class="reference-error" role="alert">{{ error }}</span>
  </div>
</template>

<style scoped>
.reference-input { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.reference-filename { max-width: 100%; overflow-wrap: anywhere; color: var(--muted); font-size: .875rem; }
.reference-remove { padding-inline: 8px; }
.reference-error { color: #ffaeae; flex-basis: 100%; font-size: .875rem; }
</style>
