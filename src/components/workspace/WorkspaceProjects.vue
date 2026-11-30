<script setup lang="ts">
import { Archive, ArrowRight, Clapperboard, FolderOpen, LayoutDashboard, Search } from '@lucide/vue'
import { computed, shallowRef } from 'vue'
import type { ProjectSummary } from '../../../shared/domain'

type Section = 'dramas' | 'canvases' | 'works' | 'asset-library'
type Destination = 'overview' | 'short-film' | 'director' | 'assets'

const props = defineProps<{ section: Section; projects: ProjectSummary[]; archivedProjects: ProjectSummary[]; busy: boolean }>()
const emit = defineEmits<{ open: [id: string, destination?: Destination]; create: [] }>()
const search = shallowRef('')
const showArchived = shallowRef(false)
const sections = {
  dramas: { action: '继续制作', empty: '还没有单集。点击「新建单集」开始制作。', icon: Clapperboard, destination: 'short-film' },
  canvases: { action: '打开分镜画布', empty: '先创建作品，再打开它的分镜画布。', icon: LayoutDashboard, destination: 'director' },
  works: { action: '打开作品', empty: '还没有作品。点击「新建作品」开始创作。', icon: Clapperboard, destination: undefined },
  'asset-library': { action: '打开资产库', empty: '先创建作品，再为它添加资产。', icon: FolderOpen, destination: 'assets' },
} as const
const current = computed(() => sections[props.section])
const isWorks = computed(() => props.section === 'works')
const list = computed(() => {
  if (props.section === 'dramas') return props.projects.filter(project => project.mode === 'short-film')
  return isWorks.value && showArchived.value ? props.archivedProjects : props.projects
})
const normalize = (value: string) => value.trim().normalize('NFKC').toLocaleLowerCase('zh-CN')
const query = computed(() => normalize(search.value))
const visibleProjects = computed(() => query.value ? list.value.filter(({ title }) => normalize(title).includes(query.value)) : list.value)
const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
const projectLabels = { agent: 'Agent', 'short-film': '剧情短片', image: '图片生成', video: '视频生成' }
const dateLabel = (item: ProjectSummary) => item.archivedAt
  ? `${date.format(new Date(item.archivedAt))}归档`
  : `${date.format(new Date(item.updatedAt))}更新`

function open(item: ProjectSummary) {
  emit('open', item.id, item.archivedAt ? 'overview' : current.value.destination)
}
</script>

<template>
  <div>
    <div v-if="isWorks || list.length" class="project-tools">
      <div v-if="isWorks" class="project-filter" role="group" aria-label="作品状态">
        <button type="button" class="filter-option" :aria-pressed="!showArchived" @click="showArchived = false">进行中</button>
        <button type="button" class="filter-option" :aria-pressed="showArchived" @click="showArchived = true">
          <Archive :size="15" aria-hidden="true" /> 已归档
        </button>
      </div>
      <label class="project-search">
        <Search :size="16" aria-hidden="true" />
        <input v-model="search" type="search" aria-label="搜索作品" maxlength="120" placeholder="按作品名称搜索">
      </label>
    </div>

    <ul v-if="visibleProjects.length" class="project-grid">
      <li v-for="item in visibleProjects" :key="item.id">
        <button class="project-row" type="button" :disabled="busy" :title="item.title" @click="open(item)">
          <span class="project-mark"><component :is="current.icon" :size="20" :stroke-width="1.6" aria-hidden="true" /></span>
          <span class="project-info">
            <strong>{{ item.title }}</strong>
            <small>{{ item.mode && section !== 'dramas' ? `${projectLabels[item.mode]} · ` : '' }}{{ dateLabel(item) }}</small>
          </span>
          <span class="row-action">{{ current.action }}</span>
          <ArrowRight class="project-arrow" :size="16" aria-hidden="true" />
        </button>
      </li>
    </ul>
    <div v-else class="empty-projects">
      <FolderOpen :size="24" aria-hidden="true" />
      <p v-if="query">找不到符合条件的作品。</p>
      <p v-else-if="isWorks && showArchived">这里还没有归档作品。</p>
      <template v-else>
        <p>{{ current.empty }}</p>
        <button v-if="section === 'canvases' || section === 'asset-library'" class="button secondary" type="button" :disabled="busy"
          @click="emit('create')">新建作品</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.project-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 12px; }
.project-filter { display: flex; flex-wrap: wrap; gap: 5px; }
.filter-option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 11px;
  min-height: 37px;
  color: var(--muted);
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
}
.filter-option[aria-pressed='true'] { background: #28243a; color: #e8dfff; border-color: #514263; }
.project-search { position: relative; width: min(100%, 260px); margin-left: auto; }
.project-search svg { position: absolute; left: 10px; top: 11px; color: var(--muted); pointer-events: none; }
.project-search input { min-height: 38px; padding: 7px 9px 7px 33px; }
.project-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 365px), 1fr));
  gap: 10px;
  padding: 0;
  margin: 0;
  list-style: none;
}
.project-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
  padding: 11px;
  color: var(--ink);
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  text-align: left;
  cursor: pointer;
}
.project-row:hover:not(:disabled) { border-color: #5f517d; background: #20212c; }
.project-mark { display: grid; place-items: center; flex: none; width: 40px; height: 40px; border-radius: 6px; background: #2c253e; color: #ddd0f1; }
.project-info { min-width: 0; flex: 1; display: grid; gap: 3px; }
.project-info strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-info small { color: var(--muted); overflow-wrap: anywhere; }
.project-arrow { flex: none; color: var(--accent); }
.row-action { color: var(--muted); font-size: 12px; white-space: nowrap; }
.empty-projects {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 18px;
  color: var(--muted);
  border: 1px dashed var(--line);
  border-radius: 8px;
  background: var(--panel);
}
.empty-projects p { margin: 0; line-height: 1.55; }
@media (max-width: 480px) {
  .project-search { margin-left: 0; }
  .row-action { display: none; }
}
</style>
