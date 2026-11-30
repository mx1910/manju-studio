<script setup lang="ts">
import { ArrowRight, Clapperboard, Download, Layers3 } from '@lucide/vue'
import { computed, shallowRef } from 'vue'
import type { Asset, DramaSeries } from '../../../shared/domain'

const props = defineProps<{ series: DramaSeries; assets: Asset[]; busy: boolean }>()
const emit = defineEmits<{ open: [id: string, destination?: 'episode-export']; reuse: [ordinal: number, assetIds: string[]]; assets: [] }>()
const approved = computed(() => props.assets.filter(asset => !asset.archivedAt && asset.approvedVersionId))
const selectedEpisode = shallowRef<number>()
const selected = shallowRef<string[]>([])
const types = { character: '角色', location: '场景', prop: '道具', look: '造型', style: '画风' }

function choose(ordinal: number) {
  selectedEpisode.value = selectedEpisode.value === ordinal ? undefined : ordinal
  selected.value = []
}

function importSelected(ordinal: number) {
  if (selected.value.length && !props.busy) emit('reuse', ordinal, selected.value)
}
</script>

<template>
  <section class="episode-list" aria-labelledby="episode-list-title">
    <div class="episode-header">
      <h2 id="episode-list-title">分集视频</h2>
      <button class="button secondary" type="button" :disabled="busy" @click="emit('assets')">
        <Layers3 :size="16" aria-hidden="true" /> 共享资产库
      </button>
    </div>
    <ol class="episode-rows">
      <li v-for="episode in series.episodes" :key="episode.ordinal" class="episode-card">
        <div class="episode-row">
          <span class="episode-index">第 {{ episode.ordinal }} 集</span>
          <div class="episode-copy">
            <h3>{{ episode.title }}</h3>
            <p v-if="episode.synopsis">{{ episode.synopsis }}</p>
            <small v-if="episode.archivedAt">已归档</small>
          </div>
          <div v-if="episode.projectId" class="episode-actions">
            <button class="button primary" type="button" :disabled="busy"
              @click="emit('open', episode.projectId)"><Clapperboard :size="16" aria-hidden="true" /> {{ episode.archivedAt ? '查看本集' : '制作本集' }} <ArrowRight :size="15" aria-hidden="true" /></button>
            <button v-if="!episode.archivedAt" class="button secondary" type="button" :disabled="busy"
              @click="emit('open', episode.projectId, 'episode-export')"><Download :size="16" aria-hidden="true" /> 预览与导出</button>
            <button v-if="!episode.archivedAt && !series.archivedAt" class="button secondary" type="button" :disabled="busy"
              :aria-expanded="selectedEpisode === episode.ordinal" @click="choose(episode.ordinal)">使用共享资产</button>
          </div>
        </div>
        <form v-if="selectedEpisode === episode.ordinal" class="shared-form" @submit.prevent="importSelected(episode.ordinal)">
          <fieldset v-if="approved.length" :disabled="busy">
            <legend>选择这集要使用的已批准版本</legend>
            <label v-for="asset in approved" :key="asset.id">
              <input v-model="selected" type="checkbox" :value="asset.id"> {{ asset.name }} <small>{{ types[asset.type] }}</small>
            </label>
          </fieldset>
          <p v-else>共享资产库里还没有已批准资产。<button class="breadcrumb" type="button" :disabled="busy" @click="emit('assets')">打开资产库</button></p>
          <button v-if="approved.length" class="button primary" type="submit" :disabled="busy || !selected.length">导入本集资产库</button>
        </form>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.episode-list { display: grid; gap: 14px; }
.episode-header, .episode-row, .episode-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 9px; }
.episode-header { justify-content: space-between; }
.episode-header h2, .episode-copy h3 { margin: 0; }
.episode-rows { display: grid; gap: 9px; padding: 0; margin: 0; list-style: none; }
.episode-card { min-width: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
.episode-row { padding: 13px; align-items: flex-start; }
.episode-index { padding: 7px 9px; border-radius: 7px; background: #31273e; color: #e1caf9; white-space: nowrap; }
.episode-copy { min-width: 0; flex: 1 1 240px; overflow-wrap: anywhere; }
.episode-copy h3 { font-size: 17px; }
.episode-copy p { margin: 5px 0 0; color: var(--muted); line-height: 1.5; }
.episode-copy small, .shared-form small { color: var(--muted); }
.episode-actions { justify-content: flex-end; }
.shared-form { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 11px; padding: 12px 14px; border-top: 1px solid var(--line); }
.shared-form fieldset { display: flex; min-width: 0; flex: 1 1 240px; flex-wrap: wrap; gap: 7px; padding: 0; margin: 0; border: 0; }
.shared-form legend { padding: 0; margin-bottom: 8px; color: var(--muted); }
.shared-form label { display: inline-flex; flex-direction: row; align-items: center; gap: 5px; padding: 5px 7px; border: 1px solid var(--line); border-radius: 6px; overflow-wrap: anywhere; }
.shared-form input { width: auto; }
.shared-form p { margin: 0; color: var(--muted); }
@media (max-width: 620px) { .episode-actions { justify-content: flex-start; } }
</style>
