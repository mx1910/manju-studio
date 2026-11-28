<script setup lang="ts">
import { ArrowLeft, Clapperboard, Film, FolderOpen, Layers3, LayoutDashboard, ListChecks, LogOut, NotebookPen, Settings } from '@lucide/vue'
import { computed, onMounted, shallowRef, watch } from 'vue'
import AuthPage from './components/AuthPage.vue'
import WorkspaceHome from './components/WorkspaceHome.vue'
import ShortFilmStudio from './components/ShortFilmStudio.vue'
import ProjectOverview from './components/ProjectOverview.vue'
import ScriptStudio from './components/ScriptStudio.vue'
import AssetStudio from './components/AssetStudio.vue'
import DirectorStudio from './components/DirectorStudio.vue'
import GenerationTaskCenter from './components/GenerationTaskCenter.vue'
import ModelSettings from './components/ModelSettings.vue'
import { useWorkspace } from './useWorkspace'
import type { StudioPage } from './useWorkspace'
import { ApiError, api, json } from './api'
import type {
  AddAssetInput, AddScriptInput, AssetReferenceUpgradeInput, AssetVersionInput, AssetVersionReference, CreateShotInput,
  ManifestCompileInput, ScriptMode, ShotOrderInput, StoryEventInput, StorySnapshot, StorySnapshotInput, UpdateShotInput,
} from '../shared/domain'

const { user, projects, archivedProjects, project, page, textProvider, desktopModelSettings, busy, loading, error, notice, init, authenticate, signOut, updateProfile,
  openProject, refreshProject, createProject, saveShortFilm, resumeShortFilm, mutate, navigate } = useWorkspace()
const sections = [
  { id: 'short-film', label: '剧情短片', description: '从创作需求开始，按步骤完成一集短片。', icon: Clapperboard },
  { id: 'overview', label: '项目概览', description: '查看当前作品的剧本、资产和镜头制作情况。', icon: LayoutDashboard },
  { id: 'script', label: '智能编剧', description: '整理创意和剧本，确认用于制作的版本。', icon: NotebookPen },
  { id: 'assets', label: '资产工作室', description: '维护角色、外观、场景、道具和画风。', icon: Layers3 },
  { id: 'director', label: '导演工作室', description: '编辑镜头、绑定资产版本并保存镜头生产清单。', icon: Film },
  { id: 'tasks', label: '任务与账户', description: '查看项目的生成任务、额度和账户信息。', icon: ListChecks },
] as const
const projectSections = computed(() => sections.filter(section => section.id !== 'short-film' || project.value?.shortFilm))
const activeSection = computed(() => projectSections.value.find((section) => section.id === page.value))
const initial = computed(() => Array.from(user.value?.displayName ?? '')[0] ?? '')
const canvasUnsaved = shallowRef(false)
const focusedShot = shallowRef<string>()

onMounted(() => { void init() })
watch(page, destination => {
  if (destination !== 'director') {
    canvasUnsaved.value = false
    focusedShot.value = undefined
  }
})

function confirmCanvasExit() {
  return page.value !== 'director' || !canvasUnsaved.value
    || window.confirm('当前画布有未保存的改动。是否放弃改动并离开？')
}

function navigateTo(destination: StudioPage) {
  if (destination === page.value || confirmCanvasExit()) navigate(destination)
}

function leaveAccount() {
  if (confirmCanvasExit()) void signOut()
}

function openGenerationShot(shotId: string) {
  if (!project.value?.shots.some(shot => shot.id === shotId)) return
  focusedShot.value = shotId
  navigateTo('director')
}

const post = (path: string, data: unknown, message?: string) => mutate(path, json('POST', data), message)
const setProjectArchive = (archived: boolean) => post('/archive', { archived }, archived ? '项目已归档。' : '项目已恢复。')
const requestDraft = (path: string, input: unknown) =>
  mutate(path, json('POST', input), '草案已生成，可以编辑或批准。', { refreshOnFailure: true })
const addScript = (input: AddScriptInput) => {
  if (input.mode === 'import') return post('/script', input, '已保存原稿和剧本版本。')
  return requestDraft('/script', input.mode === 'outline' && !input.textModel ? { ...input, localOnly: true } : input)
}
const resumeScript = (mode: Exclude<ScriptMode, 'import'>) => requestDraft(`/script/${mode}/resume`, {})
const importFile = (file: File) => mutate(`/script/import?filename=${encodeURIComponent(file.name)}`, {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
}, '已导入剧本。')
const addScriptVersion = (input: { text: string; baseVersionId: string }) => post('/script/versions', input, '已保存为新版本。')
const analyzeScript = (versionId: string) => post(`/script/versions/${versionId}/analysis`, {}, '已分析场次并核对原文。')
const suggestScript = (versionId: string) => post(`/script/versions/${versionId}/suggestions`, {}, '优化建议已生成。')
const decideScriptSuggestion = ({ versionId, suggestionId, decision }: { versionId: string; suggestionId: string; decision: 'accepted' | 'rejected' }) =>
  post(`/script/versions/${versionId}/suggestions/${suggestionId}/decision`, { decision }, decision === 'accepted' ? '已保存为新草稿。' : '已拒绝该建议。')
const approveScript = (versionId: string) => post('/script/approve', { versionId }, '已设为正式制作版本。')
const prepareFilmAssets = () => {
  const versionId = project.value?.approvedScriptId
  if (versionId) return post('/short-film/assets', { versionId }, '已准备资产草案，可在资产工作室添加参考图并确认。')
}
const createShots = () => post('/shots/from-script', { versionId: project.value?.approvedScriptId ?? undefined }, '分镜草案已更新。')
const createManualShot = (input: CreateShotInput) =>
  mutate('/shots', json('POST', input), '已添加镜头。', { refreshOnFailure: true })
const reorderShots = (input: ShotOrderInput) =>
  mutate('/shots/order', json('PATCH', input), '镜头顺序已调整。', { refreshOnFailure: true })
const setShotArchived = ({ shotId, archived }: { shotId: string; archived: boolean }) =>
  mutate(`/shots/${shotId}/archive`, json('POST', { archived }), archived ? '镜头已归档。' : '镜头已恢复。', { refreshOnFailure: true })
const setDefaultStyle = (binding: AssetVersionReference | null) => mutate('/default-style', json('PATCH', { binding }),
  binding ? '已设置项目默认画风。' : '已清除项目默认画风。', { refreshOnFailure: true })
const addAsset = (input: AddAssetInput) => post('/assets', input, '已创建资产。')
const addAssetVersion = ({ assetId, ...input }: { assetId: string } & AssetVersionInput) =>
  post(`/assets/${assetId}/versions`, input, '已保存资产新版本。')
const extractAssetRequirements = (versionId: string) => post('/assets/requirements', { versionId }, '已提取剧本资产需求。')
const uploadMedia = (file: File) => mutate(`/media?filename=${encodeURIComponent(file.name)}`, {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
}, '参考图已上传，可以关联到资产版本。')
const approveAsset = ({ assetId, versionId }: { assetId: string; versionId: string }) =>
  post(`/assets/${assetId}/approve`, { versionId }, '已批准资产版本。')
const selectApprovedAsset = ({ assetId, versionId }: { assetId: string; versionId: string }) =>
  post(`/assets/${assetId}/selection`, { versionId }, '已切换正式资产版本。')
const upgradeAssetReferences = ({ assetId, ...input }: { assetId: string } & AssetReferenceUpgradeInput) =>
  mutate(`/assets/${assetId}/references/upgrade`, json('POST', input), `已更新所选 ${input.items.length} 条镜头绑定。`, { refreshOnFailure: true })
const setAssetArchived = ({ assetId, archived }: { assetId: string; archived: boolean }) =>
  post(`/assets/${assetId}/archive`, { archived }, archived ? '资产已归档。' : '资产已恢复。')
const updateShot = ({ shotId, input }: { shotId: string; input: UpdateShotInput }) =>
  mutate(`/shots/${shotId}`, json('PATCH', input), '镜头已保存。')
const compileManifest = ({ shotId, input }: { shotId: string; input: ManifestCompileInput }) =>
  post(`/shots/${shotId}/manifests`, input, '镜头生产清单已保存。')
const createPreview = (shotId: string) =>
  post(`/shots/${shotId}/preview`, { taskId: crypto.randomUUID() }, '本镜头的占位图已保存。')
const recordStoryEvent = (input: StoryEventInput) =>
  mutate('/story/events', json('POST', input), '已确认剧情事件。', { refreshOnFailure: true })
const captureStorySnapshot = (input: StorySnapshotInput) => {
  const projectId = project.value?.id
  if (!projectId) throw new ApiError(404, '请先打开项目。')
  return api<StorySnapshot>(`/projects/${projectId}/story/snapshots`, json('POST', input))
}
</script>

<template>
  <main v-if="loading" class="boot" aria-live="polite">正在打开片场工作台…</main>
  <AuthPage v-else-if="!user" :busy="busy" :error="error" @submit="authenticate" @clear-error="error = ''" />
  <div v-else class="workspace">
    <aside class="sidebar">
      <button class="sidebar-brand" type="button" :disabled="busy" @click="navigateTo('home')">
        <span class="brand-mark"><Clapperboard :size="18" /></span><span><strong>片场</strong><small>漫剧工作台</small></span>
      </button>
      <nav aria-label="工作台导航">
        <button class="nav-item" type="button" :aria-current="page === 'home' ? 'page' : undefined" :disabled="busy" @click="navigateTo('home')"><FolderOpen :size="17" /> 我的项目</button>
        <button v-if="desktopModelSettings" class="nav-item" type="button" :aria-current="page === 'model-settings' ? 'page' : undefined" :disabled="busy" @click="navigateTo('model-settings')"><Settings :size="17" /> 模型设置（试用）</button>
        <div v-if="project" class="sidebar-project">
          <p>{{ project.title }}</p>
          <button v-for="section in projectSections" :key="section.id" class="nav-item" type="button" :aria-current="page === section.id ? 'page' : undefined"
            :disabled="busy || Boolean(project.archivedAt && section.id !== 'overview')" @click="navigateTo(section.id)">
            <component :is="section.icon" :size="17" /> {{ section.label }}
          </button>
        </div>
      </nav>
      <div class="sidebar-account">
        <span class="avatar" aria-hidden="true">{{ initial }}</span>
        <span class="account-name" :title="user.email">{{ user.displayName }}</span>
        <button class="icon-button" type="button" title="退出登录" aria-label="退出登录" :disabled="busy" @click="leaveAccount"><LogOut :size="17" /></button>
      </div>
    </aside>

    <main class="workspace-main">
      <div v-if="error || notice" class="messages">
        <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
        <p v-if="notice" class="feedback success" role="status">{{ notice }}</p>
      </div>
      <WorkspaceHome v-if="page === 'home'" :projects="projects" :archived-projects="archivedProjects" :busy="busy"
        @create="createProject" @open="openProject" />
      <ModelSettings v-else-if="page === 'model-settings' && desktopModelSettings" />
      <template v-else-if="project && activeSection">
        <header class="studio-header">
          <button class="breadcrumb" type="button" :disabled="busy" @click="navigateTo('home')"><ArrowLeft :size="15" /> 我的项目</button>
          <button v-if="project.shortFilm && !project.archivedAt && page !== 'short-film'" class="breadcrumb" type="button" :disabled="busy"
            @click="navigateTo('short-film')"><Clapperboard :size="15" /> 短片流程</button>
          <span class="studio-project">{{ project.title }}</span>
          <h1>{{ activeSection.label }}</h1>
          <p>{{ activeSection.description }}</p>
        </header>
        <ShortFilmStudio v-if="page === 'short-film' && project.shortFilm" :key="project.id" :project="project" :busy="busy"
          @save="saveShortFilm" @resume="resumeShortFilm" @prepare-assets="prepareFilmAssets" @create-shots="createShots"
          @navigate="navigateTo" />
        <ProjectOverview v-if="page === 'overview'" :key="project.id" :project="project" :busy="busy"
          @navigate="navigateTo" @archive="setProjectArchive" />
        <ScriptStudio v-if="page === 'script'" :key="project.id" :project="project" :busy="busy" :text-provider="textProvider"
          @add-script="addScript" @resume-script="resumeScript" @import-file="importFile" @add-version="addScriptVersion"
          @analyze="analyzeScript" @suggest="suggestScript" @decide-suggestion="decideScriptSuggestion"
          @approve="approveScript" @create-shots="createShots" />
        <AssetStudio v-if="page === 'assets'" :key="project.id" :project="project" :busy="busy" :refresh-project="refreshProject"
          @add-asset="addAsset" @add-version="addAssetVersion" @extract-requirements="extractAssetRequirements"
          @approve="approveAsset" @select-approved="selectApprovedAsset" @upgrade-references="upgradeAssetReferences"
          @set-archived="setAssetArchived" @upload-media="uploadMedia" />
        <DirectorStudio v-if="page === 'director'" :key="project.id" :project="project" :busy="busy" :capture-story-snapshot="captureStorySnapshot"
          :focus-shot-id="focusedShot"
          @create-shots="createShots" @create-shot="createManualShot" @reorder-shots="reorderShots" @set-shot-archived="setShotArchived"
          @set-default-style="setDefaultStyle" @update-shot="updateShot" @compile-manifest="compileManifest" @create-preview="createPreview"
          @record-story-event="recordStoryEvent" @canvas-unsaved="canvasUnsaved = $event" />
        <GenerationTaskCenter v-if="page === 'tasks'" :key="project.id" :project="project" :user="user" :busy="busy"
          @open-shot="openGenerationShot" @update-profile="updateProfile" />
      </template>
    </main>
  </div>
</template>
