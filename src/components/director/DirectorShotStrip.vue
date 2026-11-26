<script setup lang="ts">
import { computed } from 'vue'
import { CircleCheck, Film, Image, Layers3 } from '@lucide/vue'
import type { Shot, ShotPreview } from '../../../shared/domain.js'

const props = defineProps<{
  projectId: string
  shots: Shot[]
  shotNumbers: Map<string, number>
  selectedId: string
  compiledShotIds: Set<string>
  dirtyShotIds: Set<string>
  previewsByShot: Map<string, ShotPreview[]>
  busy: boolean
}>()

const emit = defineEmits<{ select: [shotId: string] }>()
const frames = computed(() => props.shots.map((shot) => {
  const preview = props.previewsByShot.get(shot.id)?.[0]
  const image = preview ? `/api/projects/${props.projectId}/shots/${shot.id}/preview/${preview.id}` : ''
  return { shot, preview, image, number: props.shotNumbers.get(shot.id) }
}))
</script>

<template>
  <div class="filmstrip" role="group" aria-label="镜头列表">
    <button
      v-for="{ shot, preview, image, number } in frames"
      :key="shot.id"
      type="button"
      class="shot-frame"
      :aria-label="number ? `第 ${number} 镜 ${shot.title}` : `已归档镜头 ${shot.title}`"
      :aria-pressed="shot.id === selectedId"
      :disabled="busy"
      @click="emit('select', shot.id)"
    >
      <span class="frame-title">
        <Film :size="16" aria-hidden="true" />
        <span v-if="number" class="frame-number">{{ String(number).padStart(2, '0') }}</span>
        <span v-if="shot.archivedAt" class="unsaved">已归档</span>
        <span v-else-if="dirtyShotIds.has(shot.id)" class="unsaved">待保存</span>
        <span v-else-if="shot.origin === 'manual'" class="unsaved">手工添加</span>
      </span>
      <span class="frame-preview">
        <img v-if="preview" :src="image" :alt="number ? `第 ${number} 镜占位图` : `${shot.title}的归档占位图`" decoding="async" loading="lazy" />
        <span v-else class="empty-preview"><Image :size="16" aria-hidden="true" /> 尚无占位图</span>
        <span v-if="preview" class="preview-revision">占位图 V{{ preview.revision }}</span>
      </span>
      <strong>{{ shot.title }}</strong>
      <span class="frame-details">
        <span>{{ shot.seconds }} 秒 · {{ shot.aspect }}</span>
        <span><Layers3 :size="13" aria-hidden="true" /> {{ shot.bindings.length }}</span>
        <CircleCheck v-if="compiledShotIds.has(shot.id)" :size="14" aria-label="有生产清单" />
      </span>
    </button>
  </div>
</template>

<style scoped>
.filmstrip {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(174px, 205px);
  gap: 10px;
  overflow-x: auto;
  padding: 3px 3px 11px;
  scrollbar-color: var(--line) transparent;
}

.shot-frame {
  display: grid;
  grid-template-rows: auto auto 1fr auto;
  gap: 10px;
  min-height: 105px;
  padding: 12px;
  color: var(--ink);
  text-align: left;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  cursor: pointer;
}

.shot-frame:hover,
.shot-frame[aria-pressed='true'] {
  border-color: var(--accent);
}

.shot-frame[aria-pressed='true'] {
  background: color-mix(in srgb, var(--accent) 10%, var(--panel));
}

.frame-title,
.frame-details,
.frame-details span {
  display: flex;
  align-items: center;
  gap: 7px;
}

.frame-title { color: var(--accent); }
.frame-number { font: 600 12px/1.4 ui-monospace, monospace; }
.unsaved { margin-left: auto; color: var(--muted); font-size: 11px; }
.frame-preview {
  position: relative;
  display: grid;
  place-items: center;
  height: 93px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: #11131b;
}
.frame-preview img { display: block; width: 100%; height: 91px; object-fit: contain; }
.empty-preview { display: flex; align-items: center; gap: 5px; color: var(--muted); font-size: 11px; }
.preview-revision {
  position: absolute;
  bottom: 0;
  right: 0;
  padding: 3px 5px;
  border-top-left-radius: 5px;
  color: var(--ink);
  background: #171922ee;
  font-size: 10px;
}
.shot-frame strong { font-size: 14px; overflow-wrap: anywhere; }
.frame-details { color: var(--muted); font-size: 11px; }
.frame-details > :nth-child(2) { margin-left: auto; }
.frame-details > svg { color: var(--accent); }
</style>
