<script setup lang="ts">
import { Box, RotateCcw, Video } from '@lucide/vue'
import { computed, reactive, shallowRef, useTemplateRef, watchEffect } from 'vue'
import { drawStage, type StageActor, type StageCamera, type StageView } from './previsualization/stage'

const defaultActors: StageActor[] = [
  { name: '演员甲', x: -1.25, z: 0.75, color: '#c3acff' },
  { name: '演员乙', x: 1.25, z: -0.5, color: '#efba88' },
]
const defaultCamera: StageCamera = { angle: 18, height: 2.4, distance: 8.5, focalLength: 36 }
const camera = reactive({ ...defaultCamera })
const actors = reactive(defaultActors.map((actor) => ({ ...actor })))
const selectedActorIndex = shallowRef(0)
const selectedActor = computed(() => actors[selectedActorIndex.value])
const view = shallowRef<StageView>('stage')
const stageCanvas = useTemplateRef<HTMLCanvasElement>('stage-canvas')
const cameraControls: { key: keyof StageCamera; label: string; min: number; max: number; step: number; unit: string }[] = [
  { key: 'angle', label: '机位角度', min: -180, max: 180, step: 1, unit: '°' },
  { key: 'height', label: '机位高度', min: 0.3, max: 5, step: 0.1, unit: ' 米' },
  { key: 'distance', label: '拍摄距离', min: 6.5, max: 12, step: 0.1, unit: ' 米' },
  { key: 'focalLength', label: '镜头焦距', min: 20, max: 85, step: 1, unit: ' mm' },
]

watchEffect(() => {
  if (stageCanvas.value) drawStage(stageCanvas.value, view.value, camera, actors, selectedActorIndex.value)
}, { flush: 'post' })

function reset() {
  Object.assign(camera, defaultCamera)
  actors.forEach((actor, index) => Object.assign(actor, defaultActors[index]))
  selectedActorIndex.value = 0
  view.value = 'stage'
}
</script>

<template>
  <section class="previs" aria-labelledby="previs-title">
    <header class="previs-header">
      <h1 id="previs-title">3D-BOX</h1>
      <p class="muted">用简模安排演员站位和机位，切到镜头画面查看构图。当前摆位用于临时预演。</p>
    </header>

    <div class="previs-layout">
      <div class="previs-monitor">
        <div class="monitor-header">
          <div class="view-toggle" role="group" aria-label="预演视图">
            <button class="view-button" type="button" :aria-pressed="view === 'stage'" @click="view = 'stage'">
              <Box :size="16" aria-hidden="true" /> 舞台总览
            </button>
            <button class="view-button" type="button" :aria-pressed="view === 'camera'" @click="view = 'camera'">
              <Video :size="16" aria-hidden="true" /> 镜头画面
            </button>
          </div>
          <span class="lens-readout">{{ camera.focalLength }} mm <span aria-hidden="true">·</span> 16:9</span>
        </div>
        <canvas
          ref="stage-canvas" width="960" height="540" class="previs-canvas" role="img"
          :aria-label="view === 'stage' ? '演员和摄影机位置的三维舞台总览' : '从当前摄影机看到的三维镜头构图'"
        >三维预演画面</canvas>
        <div class="monitor-footer">
          <span v-for="actor in actors" :key="actor.name" class="cast-key" :style="{ '--cast-color': actor.color }">{{ actor.name }}</span>
          <button class="button secondary reset-button" type="button" @click="reset">
            <RotateCcw :size="15" aria-hidden="true" /> 恢复初始摆位
          </button>
        </div>
      </div>

      <aside class="previs-controls" aria-label="预演设置">
        <div class="control-section">
          <h2 class="control-heading">演员站位</h2>
          <div class="cast-toggle" role="group" aria-label="选择演员">
            <button
              v-for="(actor, index) in actors" :key="actor.name" type="button" class="cast-button"
              :style="{ '--cast-color': actor.color }" :aria-pressed="selectedActorIndex === index"
              @click="selectedActorIndex = index"
            >{{ actor.name }}</button>
          </div>
          <label class="range-label">
            <span class="range-caption"><span>横向位置</span><span class="range-value" aria-hidden="true">{{ selectedActor.x }} 米</span></span>
            <input v-model.number="selectedActor.x" type="range" min="-3.5" max="3.5" step="0.25" :aria-valuetext="`${selectedActor.x} 米`">
          </label>
          <label class="range-label">
            <span class="range-caption"><span>纵深位置</span><span class="range-value" aria-hidden="true">{{ selectedActor.z }} 米</span></span>
            <input v-model.number="selectedActor.z" type="range" min="-3.5" max="3.5" step="0.25" :aria-valuetext="`${selectedActor.z} 米`">
          </label>
        </div>

        <div class="control-section">
          <h2 class="control-heading">摄影机</h2>
          <label v-for="control in cameraControls" :key="control.key" class="range-label">
            <span class="range-caption">
              <span>{{ control.label }}</span>
              <span class="range-value" aria-hidden="true">{{ camera[control.key] }}{{ control.unit }}</span>
            </span>
            <input
              v-model.number="camera[control.key]" type="range" :min="control.min" :max="control.max" :step="control.step"
              :aria-valuetext="`${camera[control.key]}${control.unit}`"
            >
          </label>
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.previs { display: grid; gap: 22px; }
.previs-header h1 { margin: 0 0 7px; font-size: clamp(26px, 3vw, 39px); }
.previs-header p { margin: 0; }
.previs-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(245px, .36fr); align-items: start; gap: 16px; }
.previs-monitor, .previs-controls { border: 1px solid var(--line); background: var(--panel); border-radius: 12px; overflow: hidden; }
.monitor-header, .monitor-footer { display: flex; align-items: center; gap: 12px; padding: 12px 16px; flex-wrap: wrap; }
.view-toggle { display: flex; flex-wrap: wrap; gap: 5px; }
.view-button, .cast-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 7px 10px;
  min-height: 36px;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  color: var(--muted);
  cursor: pointer;
}
.view-button:hover, .cast-button:hover { color: var(--ink); background: #262333; }
.view-button[aria-pressed='true'] { color: #e7dbff; background: #332847; border-color: #55436f; }
.lens-readout, .range-value { color: var(--muted); font-variant-numeric: tabular-nums; }
.lens-readout { margin-left: auto; }
.previs-canvas { display: block; width: 100%; height: auto; border-block: 1px solid var(--line); background: #151224; }
.cast-key { display: inline-flex; gap: 6px; align-items: center; color: var(--muted); white-space: nowrap; }
.cast-key::before, .cast-button::before { content: ''; width: 8px; height: 8px; border-radius: 2px; background: var(--cast-color); }
.reset-button { margin-left: auto; }
.previs-controls { padding-inline: 16px; }
.control-section { display: grid; gap: 10px; padding-block: 15px; }
.control-section + .control-section { border-top: 1px solid var(--line); }
.control-heading { font-size: 15px; margin: 0; }
.cast-toggle { display: flex; gap: 5px; }
.cast-button { font-size: 13px; }
.cast-button[aria-pressed='true'] { color: var(--ink); background: #2c2739; border-color: #504162; }
.range-label { gap: 4px; font-size: 13px; }
.range-caption { display: flex; justify-content: space-between; gap: 8px; }
.range-label input { appearance: auto; accent-color: var(--accent); border: 0; padding: 0; min-height: 18px; margin: 0; }

@media (max-width: 780px) {
  .previs-layout { grid-template-columns: 1fr; }
}
@media (max-width: 390px) {
  .monitor-header, .monitor-footer { padding: 9px; gap: 7px; }
  .lens-readout { margin-right: 4px; }
}
</style>
