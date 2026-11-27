<script setup lang="ts">
import { ArrowDownRight, ArrowRight, Clapperboard, FileText, Film, Plus } from '@lucide/vue'
import { computed, shallowRef } from 'vue'
import type { ProjectSummary } from '../../shared/domain'
import { scriptDraftInputLimit, scriptImportByteLimit } from '../../shared/domain'
import type { ProjectStart } from '../useWorkspace'

const props = defineProps<{ projects: ProjectSummary[]; archivedProjects: ProjectSummary[]; busy: boolean }>()
const emit = defineEmits<{ open: [id: string]; create: [title: string, start?: ProjectStart] }>()
const title = shallowRef('')
const idea = shallowRef('')
const file = shallowRef<File>()
const fileError = shallowRef('')
const entry = shallowRef<'idea' | 'import'>()
const showArchived = shallowRef(false)
const visibleProjects = computed(() => showArchived.value ? props.archivedProjects : props.projects)
const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })

function submit() {
  const value = title.value.trim()
  if (value) emit('create', value)
}

function sourceTitle(fallback: string): string {
  return (title.value.trim() || fallback.trim() || '未命名漫剧').slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '')
}

function toggleEntry(next: 'idea' | 'import') {
  entry.value = entry.value === next ? undefined : next
  if (entry.value !== 'import') {
    file.value = undefined
    fileError.value = ''
  }
}

function startWithIdea() {
  const text = idea.value.trim()
  if (!props.busy && text && text.length <= scriptDraftInputLimit) {
    emit('create', sourceTitle(text.split(/\r?\n/u)[0]), { mode: 'idea', text })
  }
}

function selectFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const selected = input.files?.[0]
  file.value = undefined
  fileError.value = ''
  if (!selected) return
  if (!/\.(?:txt|docx)$/iu.test(selected.name) || selected.name.length > 255) {
    fileError.value = '请选择文件名不超过 255 字的 TXT 或 DOCX 剧本。'
  } else if (!selected.size || selected.size > scriptImportByteLimit) {
    fileError.value = '剧本文件大小应在 2 MiB 以内。'
  } else {
    file.value = selected
    return
  }
  input.value = ''
}

function startWithFile() {
  const selected = file.value
  if (!props.busy && selected) emit('create', sourceTitle(selected.name.replace(/\.(?:txt|docx)$/iu, '')), { mode: 'import', file: selected })
}
</script>

<template>
  <section class="home-intro">
    <div class="home-illustration" aria-hidden="true"><i></i><i></i><i></i></div>
    <div class="home-content">
      <p class="home-label"><Clapperboard :size="17" /> 漫剧工作台</p>
      <h1>开始制作你的漫剧</h1>
      <p>从一句创意或完整剧本开始，在一个项目里管理资产、场次和镜头。</p>
      <form class="new-project" @submit.prevent="submit">
        <input v-model="title" aria-label="项目名称" placeholder="给你的新作品起个名字" maxlength="120" required>
        <button class="button primary" type="submit" :disabled="busy || !title.trim()"><Plus :size="17" /> 创建项目</button>
      </form>
      <div class="source-actions" role="group" aria-label="从故事开始">
        <button type="button" class="button secondary" :aria-pressed="entry === 'idea'" :disabled="busy"
          @click="toggleEntry('idea')">一句话开始创作</button>
        <button type="button" class="button secondary" :aria-pressed="entry === 'import'" :disabled="busy"
          @click="toggleEntry('import')">导入完整剧本</button>
      </div>
      <form v-if="entry === 'idea'" class="source-form" @submit.prevent="startWithIdea">
        <label>故事创意<textarea v-model="idea" rows="3" :maxlength="scriptDraftInputLimit" :disabled="busy" required /></label>
        <button type="submit" class="button primary" :disabled="busy || !idea.trim()">创建项目并生成草稿</button>
      </form>
      <form v-else-if="entry === 'import'" class="source-form" @submit.prevent="startWithFile">
        <label>剧本文件<input type="file" accept=".txt,.docx" :disabled="busy" @change="selectFile"></label>
        <p v-if="fileError" class="feedback error" role="alert">{{ fileError }}</p>
        <button type="submit" class="button primary" :disabled="busy || !file">创建项目并导入</button>
      </form>
    </div>
  </section>

  <section class="projects" aria-labelledby="projects-title">
    <div class="section-head">
      <h2 id="projects-title">我的项目 <span>{{ visibleProjects.length }}</span></h2>
      <div class="example-actions">
        <button class="button secondary" type="button" :disabled="busy" @click="emit('create', '末班车与纸鹤 · 完整剧本', 'script')"><FileText :size="16" /> 完整剧本范例</button>
        <button class="button secondary" type="button" :disabled="busy" @click="emit('create', '末班车与纸鹤 · 一句话', 'idea')"><Clapperboard :size="16" /> 一句话范例</button>
      </div>
    </div>
    <div class="project-list-filter" role="group" aria-label="项目状态">
      <button type="button" class="button secondary" :aria-pressed="!showArchived" @click="showArchived = false">进行中</button>
      <button type="button" class="button secondary" :aria-pressed="showArchived" @click="showArchived = true">已归档</button>
    </div>
    <div v-if="visibleProjects.length" class="project-grid">
      <button v-for="(item, index) in visibleProjects" :key="item.id" class="project-card" type="button" :disabled="busy" @click="emit('open', item.id)">
        <span class="project-art" :class="`tone-${index % 3}`" aria-hidden="true"><Film :size="25" :stroke-width="1.35" /></span>
        <span class="project-info"><strong>{{ item.title }}</strong><small v-if="item.archivedAt">{{ date.format(new Date(item.archivedAt)) }}归档</small><small v-else>{{ date.format(new Date(item.updatedAt)) }}更新</small></span>
        <ArrowRight class="project-arrow" :size="19" aria-hidden="true" />
      </button>
    </div>
    <div v-else class="empty-projects">
      <ArrowDownRight :size="24" aria-hidden="true" />
      <strong v-if="showArchived">这里还没有归档项目</strong>
      <div v-else><strong>这里还没有作品</strong><p>创建一个项目，或打开范例了解剧本到分镜的流程。</p></div>
    </div>
  </section>
</template>

<style scoped>
.home-intro{position:relative;isolation:isolate;overflow:hidden;background:linear-gradient(113deg,#1f1d2b 15%,#272337 66%,#30263b);border:1px solid #41374e;border-radius:17px;min-height:310px;display:flex;align-items:center}
.home-content{padding:35px clamp(22px,5vw,65px);max-width:660px}
.home-label{display:flex;align-items:center;gap:8px;color:#cec0ff;font-size:12px;margin:0 0 15px}
.home-content h1{font:700 clamp(31px,4vw,56px)/1.2 Georgia,"Songti SC",SimSun,serif;letter-spacing:-.035em;margin:0}
.home-content > p:not(.home-label){color:#c1b9cf;line-height:1.7;margin:14px 0 22px}
.new-project{max-width:475px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:9px}
.new-project input{min-width:0}
.source-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.source-actions [aria-pressed='true'] { border-color: var(--accent); }
.source-form { display: grid; gap: 8px; margin-top: 12px; }
.source-form label { display: grid; gap: 6px; }
.source-form input, .source-form textarea { min-width: 0; width: 100%; }
.source-form .button { justify-self: start; }
.home-illustration{position:absolute;z-index:-1;right:-1.2%;top:50%;width:35%;height:79%;transform:translateY(-50%) rotate(-12deg)}
.home-illustration i{position:absolute;inset:9% 8% 14%;border:1px solid #af91c28c;border-radius:10px;background:linear-gradient(145deg,#4d3a55,#41354f44)}
.home-illustration i:nth-child(1){transform:translate(13%,-5%) rotate(20deg);opacity:.45}
.home-illustration i:nth-child(2){transform:translate(4%,2%) rotate(8deg);opacity:.78}
.home-illustration i:nth-child(3){right:14%;background:radial-gradient(circle at 69% 32%,#e6bbac9f 0 12%,transparent 12.6%),linear-gradient(131deg,#433e55,#a17379 95%);box-shadow:0 18px 38px #15142455}
.home-illustration i:nth-child(3)::after{content:"";position:absolute;inset:40% 0 0;background:#2c2842;clip-path:polygon(0 42%,14% 63%,47% 12%,72% 47%,87% 27%,100% 41%,100% 100%,0 100%);border-radius:0 0 9px 9px}
.projects{margin-top:34px}
.section-head{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:15px}
.section-head h2{margin:0;font-size:21px}
.project-list-filter{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.project-list-filter [aria-pressed='true']{border-color:var(--accent)}
.example-actions{display:flex;flex-wrap:wrap;gap:8px}
.section-head h2 span{display:inline-grid;place-items:center;min-width:23px;padding:2px 4px;color:var(--muted);font-size:12px;border:1px solid var(--line);border-radius:5px;vertical-align:middle}
.project-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,250px),1fr));gap:12px}
.project-card{display:flex;align-items:center;gap:13px;border:1px solid var(--line);border-radius:11px;background:var(--panel);text-align:left;padding:12px;color:var(--ink);cursor:pointer;min-width:0}
.project-card:hover{border-color:#66558a;background:#1e1f2a}
.project-art{display:grid;place-items:center;flex:none;width:56px;height:59px;border-radius:7px;background:linear-gradient(137deg,#493954,#2e2b44);color:#ded0f4}
.tone-1{background:linear-gradient(137deg,#334b55,#242e44);color:#c6e4e5}
.tone-2{background:linear-gradient(137deg,#594049,#342b44);color:#f4d6e0}
.project-info{min-width:0;flex:1;display:grid;gap:5px}
.project-info strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.project-info small,.project-arrow{color:var(--muted)}
.empty-projects{display:flex;align-items:center;gap:15px;padding:27px 22px;background:var(--panel);border:1px dashed var(--line);border-radius:11px;color:var(--muted)}
.empty-projects strong{color:var(--ink)}
.empty-projects p{margin:6px 0 0}
@media(max-width:650px){.home-intro{min-height:260px}.home-illustration{right:-9%;width:55%;height:70%;opacity:.36}.home-content{padding-block:26px}.new-project{grid-template-columns:1fr}.new-project .button{justify-self:start}}
</style>
