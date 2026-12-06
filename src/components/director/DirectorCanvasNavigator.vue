<script setup lang="ts">
import { computed, shallowRef, useId } from 'vue'
import { ArrowRight, Archive, ListVideo, Search } from '@lucide/vue'
import type { Shot } from '../../../shared/domain.js'

const props = defineProps<{
  shots: readonly Shot[]
  activeShotId?: string
  disabled: boolean
}>()
const emit = defineEmits<{ locateShot: [shotId: string]; openShot: [shotId: string] }>()

const titleId = useId()
const search = shallowRef('')
const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase('zh-CN')
const query = computed(() => normalize(search.value))
const queryNumber = computed(() => {
  const match = /^(?:第\s*|镜头\s*)?(\d+)\s*(?:镜(?:头)?|号)?$/u.exec(query.value)
  return match ? Number(match[1]) : undefined
})
const matchesTitle = (shot: Shot) => !query.value || normalize(shot.title).includes(query.value)
type ShotEntry = { shot: Shot; number?: number }
type ShotGroup = { id: string; label?: string; entries: ShotEntry[] }
const groups = computed(() => {
  const current = props.shots.filter(shot => !shot.archivedAt).map((shot, index) => ({ shot, number: index + 1 }))
  const archived = props.shots.filter(shot => shot.archivedAt && matchesTitle(shot)).map(shot => ({ shot }))
  const groups: ShotGroup[] = [
    { id: 'current', entries: current.filter(({ shot, number }) => number === queryNumber.value || matchesTitle(shot)) },
    { id: 'archived', label: '已归档', entries: archived },
  ]
  return groups.filter(group => group.entries.length > 0)
})
const selectedShot = computed(() => groups.value.flatMap(group => group.entries)
  .find(({ shot }) => shot.id === props.activeShotId)?.shot)
</script>

<template>
  <aside class="shot-navigator" :aria-labelledby="titleId">
    <div class="navigator-heading">
      <h2 :id="titleId"><ListVideo :size="16" aria-hidden="true" /> 镜头目录</h2>
      <div v-if="shots.length" class="navigator-search">
        <Search :size="15" aria-hidden="true" />
        <input v-model="search" type="search" aria-label="查找镜头" maxlength="120" placeholder="输入镜号或镜头名">
      </div>
    </div>
    <div class="navigator-groups">
      <div v-if="!shots.length" class="navigator-no-shots">
        <p class="navigator-empty muted">当前剧本还没有镜头。</p>
        <slot />
      </div>
      <p v-else-if="!groups.length" class="navigator-empty muted" role="status">没有匹配的镜头。</p>
      <template v-for="group in groups" :key="group.id">
        <h3 v-if="group.label" class="navigator-group-label">{{ group.label }}</h3>
        <ul class="navigator-list" :aria-label="group.label ?? '制作镜头'">
          <li v-for="{ shot, number } in group.entries" :key="shot.id">
            <button type="button" class="navigator-shot" :aria-pressed="shot.id === activeShotId"
              :aria-label="number ? `定位第 ${number} 镜 ${shot.title}` : `定位已归档镜头 ${shot.title}`"
              :title="shot.title" :disabled="disabled" @click="emit('locateShot', shot.id)">
              <span v-if="number" class="navigator-number" aria-hidden="true">{{ String(number).padStart(2, '0') }}</span>
              <Archive v-else class="navigator-number" :size="14" aria-hidden="true" />
              <span class="navigator-title">{{ shot.title }}</span>
            </button>
          </li>
        </ul>
      </template>
    </div>
    <div v-if="shots.length" class="navigator-actions">
      <button v-if="selectedShot" type="button" class="button secondary navigator-open" :disabled="disabled"
        @click="emit('openShot', selectedShot.id)">
        打开镜头编辑 <ArrowRight :size="15" aria-hidden="true" />
      </button>
      <p v-else class="navigator-empty muted">点选镜头后可打开编辑。</p>
    </div>
  </aside>
</template>

<style scoped>
.shot-navigator {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  max-height: var(--director-canvas-height, 68vh);
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
}
.navigator-heading { display: grid; gap: 10px; padding: 12px 12px 8px; }
.navigator-heading h2 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 14px; }
.navigator-heading h2 svg { color: var(--accent); }
.navigator-search { position: relative; }
.navigator-search svg { position: absolute; top: 11px; left: 10px; color: var(--muted); pointer-events: none; }
.navigator-search input { min-height: 37px; padding: 7px 9px 7px 32px; font-size: 13px; }
.navigator-groups { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 4px 7px; scrollbar-width: thin; overscroll-behavior: contain; }
.navigator-list { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.navigator-group-label { margin: 11px 7px 5px; color: var(--muted); font-size: 12px; font-weight: 600; }
.navigator-shot {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 6px 7px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
}
.navigator-shot:hover:not(:disabled) { background: var(--shell); }
.navigator-shot[aria-pressed='true'] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, var(--panel)); }
.navigator-shot:focus-visible { outline-offset: -2px; }
.navigator-number { flex: none; width: 24px; color: var(--accent); text-align: center; font: 600 12px/1.3 ui-monospace, monospace; }
.navigator-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.navigator-actions { display: grid; align-items: center; min-height: 49px; padding: 6px 12px; border-top: 1px solid var(--line); }
.navigator-open { justify-content: space-between; min-height: 36px; font-size: 13px; }
.navigator-empty { margin: 3px 0; padding: 3px 5px; line-height: 1.45; font-size: 12px; }
.navigator-no-shots { display: grid; justify-items: start; gap: 6px; padding: 0 5px; }
</style>
