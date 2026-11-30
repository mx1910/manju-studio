<script setup lang="ts">
import { ArrowDownRight, ArrowRight, Box, Clapperboard, FileText, LayoutTemplate, Puzzle, Sparkles } from '@lucide/vue'
import { computed, nextTick, useTemplateRef, watch } from 'vue'
import type { ProjectSummary } from '../../shared/domain'
import type { HomePromptDraft, ProjectStart, WorkspacePage } from '../useWorkspace'
import CreativeEntry from './CreativeEntry.vue'
import HomePrompt from './HomePrompt.vue'

const props = defineProps<{ projects: ProjectSummary[]; busy: boolean; showAdvanced: boolean; textModel?: string; modelSettings: boolean }>()
const draft = defineModel<HomePromptDraft>({ required: true })
const emit = defineEmits<{
  open: [id: string]
  create: [title: string, start?: ProjectStart]
  navigate: [destination: WorkspacePage | 'model-settings']
  submit: []
}>()
const recentProjects = computed(() => props.projects.slice(0, 4))
const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
const entry = useTemplateRef<HTMLElement>('advanced-entry')
const chapterLinks = [
  { page: 'dramas', label: '短剧制作', icon: Clapperboard },
  { page: 'canvases', label: '分镜画布', icon: LayoutTemplate },
  { page: 'skills', label: '创作模板', icon: Puzzle },
  { page: 'previsualization', label: '3D 预演台', icon: Box },
] as const
const projectLabels = { agent: 'Agent', 'short-film': '剧情短片', series: '剧情短剧', image: '图片生成', video: '视频生成' }

watch(() => props.showAdvanced, async open => {
  if (!open) return
  await nextTick()
  entry.value?.querySelector<HTMLElement>('input')?.focus()
}, { immediate: true })
</script>

<template>
  <div class="creative-home">
    <header class="creative-heading">
      <h1>从一句创意开拍</h1>
      <p>先写下你的想法，再选择要制作的内容。</p>
    </header>
    <HomePrompt v-model="draft" :busy="busy" :text-model="textModel" :model-settings="modelSettings"
      @submit="emit('submit')" @skills="emit('navigate', 'skills')" @settings="emit('navigate', 'model-settings')" />

    <nav class="home-destinations" aria-label="制作工具">
      <button v-for="link in chapterLinks" :key="link.page" type="button" :disabled="busy" @click="emit('navigate', link.page)">
        <component :is="link.icon" :size="19" aria-hidden="true" />
        <span>{{ link.label }}</span>
        <ArrowDownRight class="destination-arrow" :size="15" aria-hidden="true" />
      </button>
    </nav>

    <section class="recent-works" aria-labelledby="recent-title">
      <div class="section-head">
        <h2 id="recent-title">最近制作</h2>
        <button class="breadcrumb" type="button" :disabled="busy" @click="emit('navigate', 'works')">查看全部作品 <ArrowRight :size="15" aria-hidden="true" /></button>
      </div>
      <ul v-if="recentProjects.length" class="recent-list">
        <li v-for="work in recentProjects" :key="work.id">
          <button type="button" class="recent-project" :disabled="busy" @click="emit('open', work.id)">
            <span><strong>{{ work.title }}</strong><small>{{ work.mode ? projectLabels[work.mode] : '项目' }} · {{ date.format(new Date(work.updatedAt)) }}</small></span>
            <ArrowRight :size="17" aria-hidden="true" />
          </button>
        </li>
      </ul>
      <p v-else class="muted">已创建的作品会出现在这里，可以接着制作。</p>
    </section>

    <details ref="advanced-entry" class="advanced-entry" :open="showAdvanced || undefined">
      <summary>导入剧本、扩写大纲或新建空白项目</summary>
      <CreativeEntry :busy="busy" @create="(name, start) => emit('create', name, start)" />
    </details>
    <div class="example-actions" role="group" aria-label="创作范例">
      <button class="button secondary" type="button" :disabled="busy" @click="emit('create', '末班车与纸鹤 · 完整剧本', 'script')"><FileText :size="16" aria-hidden="true" /> 完整剧本范例</button>
      <button class="button secondary" type="button" :disabled="busy" @click="emit('create', '末班车与纸鹤 · 一句话', 'idea')"><Sparkles :size="16" aria-hidden="true" /> 一句话范例</button>
    </div>
  </div>
</template>

<style scoped>
.creative-home { width: min(100%, 1120px); margin-inline: auto; }
.creative-heading { padding: clamp(11px, 2.8vw, 42px) 0 21px; }
.creative-heading h1 { margin: 0; color: #f0e7fc; font-family: 'Noto Serif CJK SC', 'Songti SC', SimSun, serif; font-size: clamp(33px, 5vw, 61px); letter-spacing: -.045em; }
.creative-heading p { margin: 8px 0 0; color: var(--muted); line-height: 1.55; }
.home-destinations { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 13px; }
.home-destinations button { display: flex; align-items: center; gap: 9px; min-height: 52px; padding: 9px 12px; border: 1px solid #393045; border-radius: 8px; background: #1c1826; color: var(--ink); text-align: start; cursor: pointer; }
.home-destinations svg { color: #c7aceb; flex: none; }
.destination-arrow { margin-inline-start: auto; }
.home-destinations button:hover:not(:disabled), .recent-project:hover:not(:disabled) { border-color: #796095; background: #30243c; }
.recent-works { margin-top: 28px; }
.section-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
.section-head h2 { margin: 0; font-size: 19px; }
.recent-works p { margin: 0; font-size: 13px; }
.recent-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 215px), 1fr)); gap: 8px; margin: 0; padding: 0; list-style: none; }
.recent-project { display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%; min-height: 59px; padding: 9px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--ink); cursor: pointer; text-align: start; }
.recent-project span { min-width: 0; display: grid; gap: 3px; }
.recent-project strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.recent-project small { color: var(--muted); }
.recent-project svg { flex: none; color: var(--accent); }
.advanced-entry { margin-top: 25px; padding-top: 13px; border-top: 1px solid var(--line); }
.advanced-entry summary { width: fit-content; margin-bottom: 10px; color: var(--muted); cursor: pointer; }
.example-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 13px; }
@media (max-width: 620px) { .home-destinations { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
