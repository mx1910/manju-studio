<script setup lang="ts">
import { ArrowRight, FileText, Film, History, NotebookPen, Sparkles, Video } from '@lucide/vue'
import { computed } from 'vue'
import type { ProjectSummary } from '../../shared/domain'
import type { CreativeStarter, ProjectStart } from '../useWorkspace'
import CreativeEntry from './CreativeEntry.vue'

const props = defineProps<{ projects: ProjectSummary[]; busy: boolean; starter?: CreativeStarter }>()
const emit = defineEmits<{ open: [id: string]; create: [title: string, start?: ProjectStart]; works: [] }>()
const recentProject = computed(() => props.projects[0])
const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
</script>

<template>
  <header class="creative-heading">
    <h1>灵感</h1>
    <p>新建作品、整理分镜，或继续制作手上的作品。</p>
  </header>

  <div class="creative-workbench">
    <CreativeEntry :busy="busy" :starter="starter" @create="(name, start) => emit('create', name, start)" />
    <aside class="creative-side" aria-label="最近制作与流程">
      <section class="side-card side-recent" aria-labelledby="recent-title">
        <h2 id="recent-title"><History :size="17" aria-hidden="true" /> 最近制作</h2>
        <button v-if="recentProject" type="button" class="recent-project" :disabled="busy" @click="emit('open', recentProject.id)">
          <span class="recent-name">
            <strong>{{ recentProject.title }}</strong>
            <small>{{ recentProject.mode === 'short-film' ? '剧情短片 · ' : '' }}{{ date.format(new Date(recentProject.updatedAt)) }}更新</small>
          </span>
          <ArrowRight :size="18" aria-hidden="true" />
        </button>
        <p v-else class="muted">创建作品后，可以从这里接着制作。</p>
        <button class="breadcrumb" type="button" :disabled="busy" @click="emit('works')">查看全部作品 <ArrowRight :size="15" aria-hidden="true" /></button>
      </section>

      <section class="side-card side-guide" aria-labelledby="workflow-title">
        <h2 id="workflow-title">制作流程</h2>
        <ol class="workflow">
          <li><span class="workflow-icon"><NotebookPen :size="16" aria-hidden="true" /></span><span><strong>批准剧本</strong><small>确认用于制作的版本</small></span></li>
          <li><span class="workflow-icon"><Film :size="16" aria-hidden="true" /></span><span><strong>制作镜头</strong><small>绑定资产，在导演台逐镜编辑和生成</small></span></li>
          <li><span class="workflow-icon"><Video :size="16" aria-hidden="true" /></span><span><strong>导出成片</strong><small>批准各镜头的视频，在项目概览下载 MP4</small></span></li>
        </ol>
      </section>
    </aside>
  </div>

  <section class="examples" aria-labelledby="examples-title">
    <div class="section-head">
      <h2 id="examples-title">创作范例</h2>
      <div class="example-actions" role="group" aria-label="创作范例">
        <button class="button secondary" type="button" :disabled="busy" @click="emit('create', '末班车与纸鹤 · 完整剧本', 'script')"><FileText :size="16" aria-hidden="true" /> 完整剧本范例</button>
        <button class="button secondary" type="button" :disabled="busy" @click="emit('create', '末班车与纸鹤 · 一句话', 'idea')"><Sparkles :size="16" aria-hidden="true" /> 一句话范例</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.creative-heading { margin-bottom: 20px; }
.creative-heading h1 { margin: 0; font-size: clamp(30px, 4vw, 44px); font-weight: 750; letter-spacing: -.04em; }
.creative-heading p { margin: 6px 0 0; color: var(--muted); line-height: 1.55; }
.creative-workbench { display: grid; grid-template-columns: minmax(0, 2fr) minmax(225px, 1fr); gap: 15px; align-items: stretch; }
.creative-side { min-width: 0; display: grid; align-content: start; gap: 15px; }
.side-card { min-width: 0; padding: 16px; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
.side-recent { background: linear-gradient(140deg, #222035, #191c29 75%); border-color: #3d3955; }
.side-card h2 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 15px; }
.side-card h2 svg { color: #cbbaff; }
.side-recent p { margin: 11px 0 0; }
.recent-project { width: 100%; min-width: 0; margin-top: 10px; padding: 10px; border: 1px solid #403b55; border-radius: 8px; background: #29253c; display: flex; align-items: center; gap: 9px; text-align: left; color: var(--ink); cursor: pointer; }
.recent-project:hover:not(:disabled) { background: #322b48; border-color: #665285; }
.recent-name { min-width: 0; flex: 1; display: grid; gap: 3px; }
.recent-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.recent-name small { color: #b1a8c7; }
.workflow { display: grid; gap: 14px; list-style: none; margin: 15px 0 0; padding: 0; }
.workflow li { display: flex; align-items: flex-start; gap: 10px; line-height: 1.5; }
.workflow-icon { width: 30px; height: 30px; border-radius: 7px; border: 1px solid #413752; background: #282238; color: #d4c6f1; display: grid; place-items: center; flex: none; }
.workflow strong, .workflow small { display: block; }
.workflow small { color: var(--muted); margin-top: 1px; }
.side-recent .breadcrumb { margin-top: 8px; }
.examples { margin-top: 25px; padding-top: 18px; border-top: 1px solid var(--line); }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 9px; flex-wrap: wrap; margin-bottom: 12px; }
.section-head h2 { margin: 0; font-size: 20px; }
.example-actions { display: flex; flex-wrap: wrap; gap: 7px; }
@media (max-width: 820px) { .creative-workbench { grid-template-columns: minmax(0, 1fr); } .creative-side { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 520px) { .creative-side { grid-template-columns: minmax(0, 1fr); } }
</style>
