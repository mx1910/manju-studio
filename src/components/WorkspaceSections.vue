<script setup lang="ts">
import { Clapperboard, Folder, LayoutDashboard, Plus, Puzzle, Shapes } from '@lucide/vue'
import { computed } from 'vue'
import type { ProjectSummary } from '../../shared/domain'
import SkillPresets from './workspace/SkillPresets.vue'
import WorkspaceProjects from './workspace/WorkspaceProjects.vue'

type ProjectSection = 'dramas' | 'canvases' | 'works' | 'asset-library'
type Destination = 'overview' | 'short-film' | 'director' | 'assets'

const props = defineProps<{
  section: 'skills' | ProjectSection
  projects: ProjectSummary[]
  archivedProjects: ProjectSummary[]
  busy: boolean
}>()
const emit = defineEmits<{
  open: [id: string, destination?: Destination]
  start: [mode: 'idea' | 'short-film' | 'blank', seed?: string]
}>()

const sections = {
  skills: { label: 'Skill', description: '选择创作模板，在灵感页修改提示词后开始创作。', icon: Puzzle },
  dramas: { label: '短剧', description: '从一句话或完整剧本开始制作单集，依次完成剧本、分镜和成片。', icon: Clapperboard },
  canvases: { label: '画布', description: '打开作品的分镜画布，排布镜头并关联角色、场景和道具。', icon: LayoutDashboard },
  works: { label: '作品', description: '继续制作项目，或查看已归档的作品。', icon: Shapes },
  'asset-library': { label: '资产', description: '选择一部作品，管理它的角色、场景、道具和参考素材。', icon: Folder },
} as const
const current = computed(() => sections[props.section])
const canStartInHeader = computed(() => props.section === 'dramas' || props.section === 'works')
const startMode = computed(() => props.section === 'dramas' ? 'short-film' : 'blank')
</script>

<template>
  <section class="section-page" aria-labelledby="workspace-section-title">
    <header class="section-heading">
      <div class="section-mark"><component :is="current.icon" :size="24" :stroke-width="1.6" aria-hidden="true" /></div>
      <div class="section-copy">
        <h1 id="workspace-section-title">{{ current.label }}</h1>
        <p>{{ current.description }}</p>
      </div>
      <button v-if="canStartInHeader" class="button primary" type="button" :disabled="busy" @click="emit('start', startMode)">
        <Plus :size="17" aria-hidden="true" />
        {{ section === 'dramas' ? '新建单集' : '新建作品' }}
      </button>
    </header>

    <SkillPresets v-if="section === 'skills'" :busy="busy" @use="seed => emit('start', 'idea', seed)" />
    <WorkspaceProjects v-else :key="section" :section="section" :projects="projects" :archived-projects="archivedProjects" :busy="busy"
      @open="(id, destination) => emit('open', id, destination)" @create="emit('start', 'blank')" />
  </section>
</template>

<style scoped>
.section-page { width: min(100%, 1240px); margin-inline: auto; }
.section-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 15px;
  margin-bottom: 24px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--line);
}
.section-mark {
  display: grid;
  place-items: center;
  flex: none;
  width: 48px;
  height: 48px;
  background: #292239;
  color: #d6c9fa;
  border: 1px solid #4b3d63;
  border-radius: 9px;
}
.section-copy { flex: 1 1 240px; min-width: 0; }
.section-copy h1 { margin: 0; font-size: clamp(27px, 4vw, 39px); letter-spacing: -.035em; }
.section-copy p { margin: 4px 0 0; color: var(--muted); line-height: 1.55; }
@media (max-width: 480px) {
  .section-heading { align-items: flex-start; gap: 10px; }
  .section-copy { flex-basis: min(65%, 240px); }
}
</style>
