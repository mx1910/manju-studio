<script setup lang="ts">
import { ArrowRight, Clapperboard, FileText, RotateCcw } from '@lucide/vue'
import { computed } from 'vue'
import type { Project } from '../../shared/domain'

const props = defineProps<{ project: Project; busy: boolean }>()
const emit = defineEmits<{ resume: []; navigate: [destination: 'script' | 'short-film' | 'director'] }>()

const draft = computed(() => props.project.versions.at(-1))
const approved = computed(() => props.project.versions.find(version => version.id === props.project.approvedScriptId))
const isApproved = computed(() => Boolean(draft.value && draft.value.id === approved.value?.id))
const savedRequest = computed(() => props.project.source?.text ?? props.project.shortFilm?.sourceText)
const hasDraftToResume = computed(() => props.project.source?.mode === 'idea' && !draft.value)
</script>

<template>
  <section class="agent-sheet" aria-label="Agent 创作结果" :aria-busy="busy">
    <div class="agent-material">
      <section v-if="savedRequest" class="agent-request" aria-labelledby="agent-request-title">
        <h2 id="agent-request-title">创作指令</h2>
        <p>{{ savedRequest }}</p>
      </section>

      <section class="agent-draft" aria-labelledby="agent-draft-title">
        <header class="result-heading">
          <span class="result-mark"><FileText :size="21" aria-hidden="true" /></span>
          <div>
            <h2 id="agent-draft-title">{{ isApproved ? '正式剧本' : '剧本草稿' }}</h2>
            <p v-if="draft" class="muted">第 {{ project.versions.length }} 版 · {{ draft.scenes.length }} 场</p>
          </div>
        </header>
        <template v-if="draft">
          <ol v-if="draft.scenes.length" class="scene-list" aria-label="剧本场次">
            <li v-for="scene in draft.scenes" :key="scene.id">{{ scene.title }}</li>
          </ol>
          <details class="draft-preview">
            <summary>预览全文</summary>
            <p>{{ draft.text }}</p>
          </details>
        </template>
        <p v-else-if="busy" class="muted" role="status">正在策划、编写和审阅剧本草稿…</p>
        <template v-else-if="hasDraftToResume">
          <p class="muted">创作指令已保存。可以继续生成草稿。</p>
          <button class="button primary" type="button" @click="emit('resume')">
            <RotateCcw :size="16" aria-hidden="true" /> 继续生成草稿
          </button>
        </template>
        <template v-else>
          <p class="muted">这个项目还没有剧本。打开智能编剧，输入创意或导入剧本。</p>
          <button class="button primary" type="button" @click="emit('navigate', 'script')">打开智能编剧</button>
        </template>
      </section>
    </div>

    <aside v-if="draft || project.shortFilm" class="agent-next" aria-labelledby="agent-next-title">
      <h2 id="agent-next-title">继续制作</h2>
      <p v-if="draft && !approved" class="muted">在智能编剧中编辑并批准一版剧本，然后进入导演工作室制作分镜。</p>
      <p v-else-if="approved" class="muted">正式剧本已就绪，可以进入导演工作室制作分镜。</p>
      <button v-if="draft" class="button" :class="approved ? 'secondary' : 'primary'" type="button" :disabled="busy"
        @click="emit('navigate', 'script')"><FileText :size="16" aria-hidden="true" />{{ isApproved ? '查看剧本' : '编辑并确认剧本' }}</button>
      <button v-if="approved" class="button primary" type="button" :disabled="busy" @click="emit('navigate', 'director')">
        <Clapperboard :size="16" aria-hidden="true" /> 制作分镜 <ArrowRight :size="16" aria-hidden="true" />
      </button>
      <button v-if="project.shortFilm" class="button secondary" type="button" :disabled="busy" @click="emit('navigate', 'short-film')">
        打开短片流程 <ArrowRight :size="16" aria-hidden="true" />
      </button>
    </aside>
  </section>
</template>

<style scoped>
.agent-sheet { display: grid; grid-template-columns: minmax(0, 1fr) minmax(210px, 280px); gap: 16px; align-items: start; }
.agent-material { display: grid; gap: 14px; min-width: 0; }
.agent-request, .agent-draft, .agent-next { border: 1px solid var(--line); border-radius: 11px; padding: clamp(14px, 2.5vw, 22px); background: var(--panel); }
.agent-request { border-inline-start: 3px solid var(--accent); background: #201c2b; }
.agent-sheet h2 { margin: 0; font-size: 17px; }
.agent-sheet p { margin: 9px 0 0; line-height: 1.65; }
.agent-request p, .draft-preview p { white-space: pre-wrap; overflow-wrap: anywhere; }
.agent-request p { max-height: 230px; overflow: auto; }
.result-heading { display: flex; align-items: center; gap: 10px; }
.result-heading p { margin-top: 3px; font-size: 13px; }
.result-mark { display: grid; place-items: center; width: 38px; height: 38px; flex: none; border-radius: 7px; background: #332947; color: #dacbff; }
.agent-draft > .button { margin-top: 12px; }
.scene-list { display: grid; gap: 7px; margin: 14px 0; padding-inline-start: 24px; overflow-wrap: anywhere; }
.scene-list li::marker { color: var(--accent); }
.draft-preview { border-top: 1px solid var(--line); margin-top: 14px; padding-top: 12px; }
.draft-preview summary { color: #d7c8ff; width: fit-content; cursor: pointer; }
.draft-preview p { max-height: 420px; overflow: auto; padding: 12px; background: var(--shell); border-radius: 7px; }
.agent-next { display: flex; flex-direction: column; align-items: flex-start; gap: 9px; background: #211c2d; border-color: #3f3452; }
.agent-next p { margin: 0 0 5px; }
.agent-next .button { width: 100%; }
@media (max-width: 730px) { .agent-sheet { grid-template-columns: minmax(0, 1fr); } }
</style>
