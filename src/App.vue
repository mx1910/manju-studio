<script setup lang="ts">
import { ArrowLeft, ArrowRight, Clapperboard, Download, Film, Layers3, LayoutDashboard, ListChecks, NotebookPen, Sparkles, WandSparkles } from '@lucide/vue'
import { computed, onMounted, shallowRef, watch } from 'vue'
import AuthPage from './components/AuthPage.vue'
import AccountMenu from './components/AccountMenu.vue'
import WorkspaceHome from './components/WorkspaceHome.vue'
import WorkspaceRail from './components/WorkspaceRail.vue'
import WorkspaceSections from './components/WorkspaceSections.vue'
import PrevisualizationBox from './components/PrevisualizationBox.vue'
import ShortFilmStudio from './components/ShortFilmStudio.vue'
import AgentStudio from './components/AgentStudio.vue'
import MediaGenerationStudio from './components/MediaGenerationStudio.vue'
import ProjectOverview from './components/ProjectOverview.vue'
import ProjectFinalVideo from './components/ProjectFinalVideo.vue'
import ScriptStudio from './components/ScriptStudio.vue'
import AssetStudio from './components/AssetStudio.vue'
import DirectorStudio from './components/DirectorStudio.vue'
import GenerationTaskCenter from './components/GenerationTaskCenter.vue'
import ModelSettings from './components/ModelSettings.vue'
import SeriesLibrary from './components/series/SeriesLibrary.vue'
import SeriesWorkflowHeader from './components/series/SeriesWorkflowHeader.vue'
import SeriesOutline from './components/series/SeriesOutline.vue'
import SeriesEpisodes from './components/series/SeriesEpisodes.vue'
import { needsFilmBrief, useWorkspace } from './useWorkspace'
import type { CreativeStarter, ProjectPage, SeriesPage, StudioPage, WorkspaceSection } from './useWorkspace'
import type { FilmRevision } from './shortFilmRevision'
import { ApiError, api, json } from './api'
import type {
  AddAssetInput, AddScriptInput, AssetReferenceUpgradeInput, AssetVersionInput, AssetVersionReference, CreateShotInput,
  ManifestCompileInput, ScriptMode, ShortFilmBriefInput, ShortFilmCheckpointStage, ShotOrderInput, StoryEventInput, StorySnapshot, StorySnapshotInput, UpdateShotInput,
} from '../shared/domain'

const { user, projects, archivedProjects, project, page, activeTextModel, desktopModelSettings, busy, loading, error, notice, init, authenticate, signOut, updateProfile,
  openProject, refreshProject, createProject, homeDraft, createFromPrompt, resumeAgent, saveShortFilm, resumeShortFilm, rewriteWithModel, mutate, navigate,
  proposeFilm, uploadFilmReference, adoptProject,
  series, seriesItems, archivedSeries, loadSeries, openSeries, createSeries, saveSeries, archiveSeries, openSeriesEpisode, openEpisodeDirector, importSeriesAssets } = useWorkspace()
const sections = [
  { id: 'short-film', label: '剧情短片', description: '从创作需求开始，按步骤完成一集短片。', icon: Clapperboard },
  { id: 'agent', label: 'Agent', description: '确认剧本，再进入单集制作或直接打开分镜。', icon: Sparkles },
  { id: 'media-generation', label: '生成工作区', description: '选择模型，确认生成用量，再查看和下载结果。', icon: WandSparkles },
  { id: 'overview', label: '项目概览', description: '查看当前作品的剧本、资产和镜头制作情况。', icon: LayoutDashboard },
  { id: 'script', label: '智能编剧', description: '整理创意和剧本，确认用于制作的版本。', icon: NotebookPen },
  { id: 'assets', label: '资产工作室', description: '维护角色、外观、场景、道具和画风。', icon: Layers3 },
  { id: 'director', label: '导演工作室', description: '编辑镜头、绑定资产版本并保存镜头生产清单。', icon: Film },
  { id: 'tasks', label: '任务与账户', description: '查看项目的生成任务、额度和账户信息。', icon: ListChecks },
  { id: 'episode-export', label: '预览与导出', description: '预览并下载本集成片。', icon: Download },
] as const
const episodeContext = computed(() => project.value?.seriesEpisode?.seriesId === series.value?.id ? project.value?.seriesEpisode : undefined)
const guidedProject = computed(() => !episodeContext.value && Boolean(project.value?.shortFilm || project.value?.mode === 'agent'))
const guidedProductionLocked = computed(() => guidedProject.value && (!project.value?.approvedScriptId || needsFilmBrief(project.value)))
const projectSections = computed(() => sections.filter(section => {
  const mode = project.value?.mode
  if (episodeContext.value) {
    return ['script', 'director', 'episode-export', 'assets', 'tasks', 'overview'].includes(section.id)
  }
  if (section.id === 'episode-export') return guidedProject.value
  if (section.id === 'short-film') return Boolean(project.value?.shortFilm)
  if (section.id === 'agent') return mode === 'agent'
  if (section.id === 'media-generation') return mode === 'image' || mode === 'video'
  if (guidedProject.value && (section.id === 'script' || section.id === 'tasks')) return page.value === section.id
  return true
}))
const activeSection = computed(() => projectSections.value.find((section) => section.id === page.value))
const pageHeading = computed(() => page.value === 'media-generation'
  ? (project.value?.mode === 'video' ? '视频生成' : '图片生成') : activeSection.value?.label)
const workspaceSections: readonly Exclude<WorkspaceSection, 'dramas'>[] = ['skills', 'canvases', 'works', 'asset-library']
const workspaceSection = computed(() => workspaceSections.find(section => section === page.value))
const singleFilms = computed(() => projects.value.filter(item => item.mode === 'short-film'))
const seriesPages: readonly SeriesPage[] = ['series-outline', 'series-assets', 'series-episodes']
const seriesPage = computed(() => seriesPages.find(stage => stage === page.value))
const seriesStage = computed(() => seriesPage.value ?? (episodeContext.value && activeSection.value ? 'series-episodes' : undefined))
const episodeSectionLabels: Partial<Record<ProjectPage, string>> = {
  script: '本集剧本', director: '本集分镜', 'episode-export': '预览与导出', assets: '本集资产', tasks: '生成任务', overview: '本集信息',
}
const guidedSectionLabels: Partial<Record<ProjectPage, string>> = {
  'short-film': '单集流程', assets: '资产', director: '分镜与视频', overview: '项目信息',
}
const canvasUnsaved = shallowRef(false)
const seriesUnsaved = shallowRef(false)
const focusedShot = shallowRef<string>()
const directorStart = shallowRef<'editor' | 'canvas'>('editor')
const showAdvancedEntry = shallowRef(false)
const settingsReturn = shallowRef<StudioPage>('home')

onMounted(() => { void init() })
watch(page, destination => {
  if (destination !== 'director') {
    canvasUnsaved.value = false
    focusedShot.value = undefined
    directorStart.value = 'editor'
  }
  if (destination !== 'home') showAdvancedEntry.value = false
  if (destination === 'dramas') void loadSeries()
  window.scrollTo(0, 0)
})

function confirmLeave() {
  if (page.value === 'director' && canvasUnsaved.value) return window.confirm('当前画布有未保存的改动。是否放弃改动并离开？')
  if (page.value === 'series-outline' && seriesUnsaved.value) return window.confirm('剧本大纲有未保存的改动。是否离开？')
  return true
}

function navigateTo(destination: StudioPage) {
  if (destination === page.value || !confirmLeave()) return
  if (destination === 'model-settings') settingsReturn.value = page.value
  if (destination === 'director' && episodeContext.value) void openEpisodeDirector()
  else navigate(destination)
}

function goSeriesStage(destination: SeriesPage) {
  if (page.value === destination || !series.value || !confirmLeave()) return
  if (destination !== 'series-outline' && (!series.value.confirmedAt || series.value.archivedAt)) return
  if (project.value?.id === series.value.id) navigate(destination)
  else void openSeries(series.value.id, destination)
}

function startCreative(mode: CreativeStarter, seed?: string) {
  if (!confirmLeave()) return
  if (mode === 'blank') {
    showAdvancedEntry.value = true
  } else {
    const draft = homeDraft.value
    homeDraft.value = { ...draft, mode: mode === 'idea' ? 'agent' : mode, text: seed ?? draft.text }
  }
  navigate('home')
}

async function openWorkspaceProject(id: string, destination?: ProjectPage) {
  if (!confirmLeave()) return
  const fromCanvasLibrary = page.value === 'canvases' && destination === 'director'
  directorStart.value = fromCanvasLibrary ? 'canvas' : 'editor'
  await openProject(id, destination)
}

function leaveAccount() {
  if (confirmLeave()) void signOut()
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
  return requestDraft('/script', input)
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
  if (versionId) return mutate('/short-film/assets', json('POST', { versionId }), '已准备资产草案，可以核对并修改。', { refreshOnFailure: true })
}
const createShots = () => post('/shots/from-script', { versionId: project.value?.approvedScriptId ?? undefined }, '分镜草案已更新。')
async function confirmFilmBrief(input: ShortFilmBriefInput) {
  await saveShortFilm(input)
  return !error.value
}

async function approveFilmScript(versionId: string) {
  const projectId = project.value?.id
  await approveScript(versionId)
  if (!error.value && page.value === 'short-film' && project.value?.id === projectId) {
    await prepareFilmAssets()
  }
}
async function confirmFilmCheckpoint(stage: ShortFilmCheckpointStage) {
  const current = project.value
  if (!current) return
  await mutate('/short-film/checkpoints', json('POST', { stage, revision: current.revision }), '已确认当前步骤。', { refreshOnFailure: true })
  if (stage === 'asset-images' && !error.value && project.value?.id === current.id
    && project.value.shortFilm?.confirmedStages?.includes('asset-images')
    && !project.value.shots.some(shot => !shot.archivedAt && shot.scriptVersionId === project.value?.approvedScriptId)) {
    await createShots()
  }
}
function applyFilmRevision(suggestion: FilmRevision, revision: number) {
  const current = project.value
  if (!current || current.revision !== revision) return
  const options = { refreshOnFailure: true }
  if (suggestion.kind === 'script') {
    return mutate('/script/versions', json('POST', { baseVersionId: suggestion.versionId, text: suggestion.text, expectedRevision: revision }),
      '已保存新的剧本草稿，请核对后继续。', options)
  }
  if (suggestion.kind === 'asset') {
    const version = current.assets.find(asset => asset.id === suggestion.assetId)?.versions.find(item => item.id === suggestion.versionId)
    if (!version) return
    return mutate(`/assets/${suggestion.assetId}/versions`, json('POST', {
      description: suggestion.description, profile: version.profile, mediaIds: version.mediaIds, expectedRevision: revision,
    }), '已保存资产的新版本。', options)
  }
  const shot = current.shots.find(item => item.id === suggestion.shotId)
  if (!shot) return
  return mutate(`/shots/${shot.id}`, json('PATCH', {
    title: shot.title, seconds: shot.seconds, aspect: shot.aspect, bindings: shot.bindings,
    description: suggestion.description, composition: suggestion.composition, expectedRevision: revision,
  }), '已保存当前镜头的修改。', options)
}
const openGuidedDirector = () => {
  const versionId = project.value?.approvedScriptId
  if (!versionId) return
  if (project.value?.shots.some(shot => shot.scriptVersionId === versionId)) navigateTo('director')
  else return mutate('/shots/from-script', json('POST', { versionId }), '分镜已生成。选中镜头即可编辑或生成素材。', { nextPage: 'director' })
}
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
    <WorkspaceRail :page="seriesStage ? 'dramas' : page" :busy="busy" @navigate="navigateTo">
      <AccountMenu :display-name="user.displayName" :busy="busy" :model-settings="desktopModelSettings"
        :settings-active="page === 'model-settings'" @settings="navigateTo('model-settings')" @sign-out="leaveAccount" />
    </WorkspaceRail>

    <main class="workspace-main">
      <div v-if="notice || (error && page !== 'short-film')" class="messages">
        <p v-if="error && page !== 'short-film'" class="feedback error" role="alert">{{ error }}</p>
        <p v-if="notice" class="feedback success" role="status">{{ notice }}</p>
      </div>
      <WorkspaceHome v-if="page === 'home'" v-model="homeDraft" :projects="projects" :busy="busy" :show-advanced="showAdvancedEntry"
        :text-model="activeTextModel" :model-settings="desktopModelSettings"
        @submit="createFromPrompt" @create="createProject" @open="openWorkspaceProject" @navigate="navigateTo" />
      <SeriesLibrary v-else-if="page === 'dramas'" :items="seriesItems" :archived="archivedSeries" :busy="busy" :single-films="singleFilms"
        @create="createSeries" @open="openSeries" @open-single="openWorkspaceProject" @archive="archiveSeries" />
      <WorkspaceSections v-else-if="workspaceSection" :key="workspaceSection" :section="workspaceSection"
        :projects="projects" :archived-projects="archivedProjects" :busy="busy"
        @open="openWorkspaceProject" @start="startCreative" />
      <PrevisualizationBox v-else-if="page === 'previsualization'" />
      <template v-else-if="page === 'model-settings' && desktopModelSettings">
        <button class="breadcrumb" type="button" :disabled="busy" @click="navigateTo(settingsReturn)"><ArrowLeft :size="15" aria-hidden="true" /> 返回创作</button>
        <ModelSettings />
      </template>
      <template v-else-if="project && (activeSection || seriesPage)">
        <SeriesWorkflowHeader v-if="series && seriesStage" :series="series" :current="seriesStage" :busy="busy"
          @go="goSeriesStage" @back="navigateTo('dramas')" />
        <header v-else-if="activeSection" class="studio-header">
          <button class="breadcrumb" type="button" :disabled="busy" @click="navigateTo('works')"><ArrowLeft :size="15" aria-hidden="true" /> 作品</button>
          <span class="studio-project">{{ project.title }}</span>
          <h1>{{ pageHeading }}</h1>
          <p>{{ activeSection.description }}</p>
        </header>
        <div v-if="episodeContext && !seriesPage" class="episode-work-heading">
          <button class="breadcrumb" type="button" :disabled="busy" @click="goSeriesStage('series-episodes')">
            <ArrowLeft :size="15" aria-hidden="true" /> 返回剧集列表
          </button>
          <h2>第 {{ episodeContext.ordinal }} 集 · {{ project.title }}</h2>
        </div>
        <nav v-if="!seriesPage && page !== 'short-film'" class="studio-nav" :aria-label="episodeContext ? '本集制作导航' : '项目内制作导航'">
          <button v-for="section in projectSections" :key="section.id" type="button"
            :aria-current="page === section.id ? 'page' : undefined"
            :disabled="busy || Boolean(project.archivedAt && section.id !== 'overview')
              || Boolean(episodeContext && section.id === 'director' && !project.approvedScriptId)
              || Boolean(guidedProductionLocked && (section.id === 'assets' || section.id === 'director' || section.id === 'episode-export'))"
            @click="guidedProject && section.id === 'director' ? openGuidedDirector() : navigateTo(section.id)">
            <component :is="section.icon" :size="16" aria-hidden="true" />
            {{ (episodeContext && episodeSectionLabels[section.id]) || (guidedProject && guidedSectionLabels[section.id]) || section.label }}
          </button>
        </nav>
        <SeriesOutline v-if="page === 'series-outline' && series" :key="series.id" :series="series" :busy="busy"
          @dirty="seriesUnsaved = $event" @save="saveSeries" @next="goSeriesStage('series-assets')" />
        <SeriesEpisodes v-if="page === 'series-episodes' && series" :key="series.id" :series="series" :assets="project.assets" :busy="busy"
          @open="openSeriesEpisode" @reuse="importSeriesAssets" @assets="goSeriesStage('series-assets')" />
        <ShortFilmStudio v-if="page === 'short-film' && project.shortFilm" :key="project.id" :project="project" :busy="busy"
          :text-model="activeTextModel" :model-settings="desktopModelSettings" :propose-brief="proposeFilm" :refresh-project="refreshProject"
          @settings="navigateTo('model-settings')" @project-change="adoptProject"
          :save-brief="confirmFilmBrief" :error="error"
          @resume="resumeShortFilm" @prepare-assets="prepareFilmAssets" @create-shots="createShots"
          @checkpoint="confirmFilmCheckpoint" @apply-revision="applyFilmRevision" @upload-reference="uploadFilmReference"
          @remove-reference="mutate('/short-film/reference', { method: 'DELETE' }, '已从需求卡移除参考图。')"
          @approve="approveFilmScript" @revise="addScriptVersion" />
        <AgentStudio v-if="page === 'agent'" :key="project.id" :project="project" :busy="busy"
          :text-model="activeTextModel" :model-settings="desktopModelSettings" @settings="navigateTo('model-settings')"
          @produce-film="mutate('/short-film/from-agent', json('POST', {}), '已保留正式剧本，请确认短片的制作需求。', { nextPage: 'short-film' })"
          @resume="resumeAgent" @approve="approveScript" @revise="addScriptVersion" @rewrite="rewriteWithModel" @director="openGuidedDirector" />
        <MediaGenerationStudio v-if="page === 'media-generation'" :key="project.id" :project="project" :busy="busy"
          @prepare="(shotId, kind) => compileManifest({ shotId, input: { kind } })" @create="navigateTo('home')" />
        <ProjectOverview v-if="page === 'overview'" :key="project.id" :project="project" :busy="busy"
          @navigate="navigateTo" @archive="setProjectArchive" />
        <div v-if="page === 'script' && episodeContext && !project.versions.length" class="episode-step-actions">
          <p v-if="busy" class="muted" role="status">正在准备本集剧本…</p>
          <button v-else class="button primary" type="button" :disabled="busy" @click="resumeShortFilm">继续准备本集剧本</button>
        </div>
        <div v-if="page === 'script' && episodeContext && project.approvedScriptId" class="episode-step-actions">
          <button class="button primary" type="button" :disabled="busy" @click="navigateTo('director')">
            进入本集分镜 <ArrowRight :size="16" aria-hidden="true" />
          </button>
        </div>
        <ScriptStudio v-if="page === 'script' && (!episodeContext || project.versions.length)" :key="project.id" :project="project" :busy="busy" :text-model="activeTextModel"
          @add-script="addScript" @resume-script="resumeScript" @import-file="importFile" @add-version="addScriptVersion"
          @analyze="analyzeScript" @suggest="suggestScript" @decide-suggestion="decideScriptSuggestion"
          @approve="approveScript" @create-shots="createShots" />
        <div v-if="page === 'series-assets'" class="episode-step-actions">
          <p class="muted">在这里准备整部短剧共用的角色、场景和道具。批准的版本可在分集制作时选用。</p>
          <button class="button primary" type="button" :disabled="busy" @click="goSeriesStage('series-episodes')">
            进入分集视频 <ArrowRight :size="16" aria-hidden="true" />
          </button>
        </div>
        <div v-if="page === 'assets' && guidedProject && project.approvedScriptId" class="episode-step-actions">
          <p class="muted">确认本集的角色、场景和关键道具后，即可继续制作分镜。</p>
          <button class="button primary" type="button" :disabled="busy" @click="openGuidedDirector">
            继续分镜制作 <ArrowRight :size="16" aria-hidden="true" />
          </button>
        </div>
        <AssetStudio v-if="page === 'assets' || page === 'series-assets'" :key="project.id" :project="project" :busy="busy"
          :refresh-project="refreshProject" :text-model="activeTextModel"
          @add-asset="addAsset" @add-version="addAssetVersion" @extract-requirements="extractAssetRequirements"
          @approve="approveAsset" @select-approved="selectApprovedAsset" @upgrade-references="upgradeAssetReferences"
          @set-archived="setAssetArchived" @upload-media="uploadMedia" />
        <DirectorStudio v-if="page === 'director'" :key="project.id" :project="project" :busy="busy" :capture-story-snapshot="captureStorySnapshot"
          :focus-shot-id="focusedShot" :start-in-canvas="directorStart === 'canvas'" :text-model="activeTextModel"
          @open-script="navigateTo(project.shortFilm ? 'short-film' : project.mode === 'agent' ? 'agent' : 'script')"
          @create-shots="createShots" @create-shot="createManualShot" @reorder-shots="reorderShots" @set-shot-archived="setShotArchived"
          @set-default-style="setDefaultStyle" @update-shot="updateShot" @compile-manifest="compileManifest" @create-preview="createPreview"
          @record-story-event="recordStoryEvent" @canvas-unsaved="canvasUnsaved = $event" />
        <GenerationTaskCenter v-if="page === 'tasks'" :key="project.id" :project="project" :user="user" :busy="busy"
          @open-shot="openGenerationShot" @update-profile="updateProfile" />
        <ProjectFinalVideo v-if="page === 'episode-export'" :key="project.id" :project="project" :busy="busy" allow-preview
          @open-director="guidedProject ? openGuidedDirector() : navigateTo(project?.approvedScriptId ? 'director' : 'script')" />
      </template>
    </main>
  </div>
</template>
