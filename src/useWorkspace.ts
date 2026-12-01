import { shallowRef, watch } from 'vue'
import { ApiConnectionError, ApiError, api, json } from './api'
import type { DramaSeries, DramaSeriesDraftInput, DramaSeriesSummary, Project, ProjectSummary, SeriesCreateInput, ShortFilmBriefInput, ShortFilmSeed, User } from '../shared/domain'
import { threeShotIdea, threeShotScript } from '../shared/three-shot-example'

export type WorkspaceSection = 'skills' | 'dramas' | 'canvases' | 'works' | 'asset-library'
export type WorkspacePage = 'home' | WorkspaceSection | 'previsualization'
export type SeriesPage = 'series-outline' | 'series-assets' | 'series-episodes'
export type ProjectPage = 'short-film' | 'agent' | 'media-generation' | 'overview' | 'script' | 'assets' | 'director' | 'tasks' | 'episode-export'
export type StudioPage = WorkspacePage | ProjectPage | SeriesPage | 'model-settings'
export type HomePromptDraft = {
  mode: 'short-film' | 'agent' | 'image' | 'video'; text: string; filmSource: ShortFilmSeed['sourceMode']; reference?: File
}
export type CreativeStarter = 'idea' | 'short-film' | 'blank'
export type Credentials = { email: string; password: string; displayName?: string }
export type ProjectExample = 'script' | 'idea'
export type ProjectStart = ProjectExample
  | { mode: 'outline'; text: string; durationSeconds: number }
  | { mode: 'import'; text: string }
  | { mode: 'import'; file: File }

export function needsFilmBrief(project: Project | null) {
  return Boolean(project?.shortFilm && !project.seriesEpisode && !project.shortFilm.confirmedAt && !project.shots.length)
}

function isFilmProductionPage(page?: StudioPage) {
  return page === 'assets' || page === 'director' || page === 'episode-export'
}

export function useWorkspace() {
  const user = shallowRef<User | null>(null)
  const projects = shallowRef<ProjectSummary[]>([])
  const archivedProjects = shallowRef<ProjectSummary[]>([])
  const seriesItems = shallowRef<DramaSeriesSummary[]>([])
  const archivedSeries = shallowRef<DramaSeriesSummary[]>([])
  const series = shallowRef<DramaSeries | null>(null)
  const project = shallowRef<Project | null>(null)
  const page = shallowRef<StudioPage>('home')
  watch(() => page.value === 'short-film' ? project.value?.id : undefined, id => {
    const state = { ...window.history.state }
    if (id) state.shortFilmProject = id
    else delete state.shortFilmProject
    window.history.replaceState(state, '')
  })
  const activeTextModel = shallowRef<string>()
  const desktopModelSettings = shallowRef(false)
  const loading = shallowRef(true)
  const busy = shallowRef(false)
  const error = shallowRef('')
  const notice = shallowRef('')
  const homeDraft = shallowRef<HomePromptDraft>({ mode: 'agent', text: '', filmSource: 'idea' })
  let pendingStarter: { mode: HomePromptDraft['mode']; prompt: string; requestId: string } | undefined
  let pendingRewrite: { projectId: string; versionId: string; requestId: string } | undefined
  let pendingProposal: { projectId: string; revision: number; instruction: string; requestId: string } | undefined

  function reset() {
    user.value = null
    projects.value = []
    archivedProjects.value = []
    seriesItems.value = []
    archivedSeries.value = []
    series.value = null
    project.value = null
    page.value = 'home'
    activeTextModel.value = undefined
    desktopModelSettings.value = false
    homeDraft.value = { mode: 'agent', text: '', filmSource: 'idea' }
    pendingStarter = undefined
    pendingRewrite = undefined
    pendingProposal = undefined
  }

  async function run(action: () => Promise<void>, signIn = false) {
    if (busy.value) return
    error.value = ''
    notice.value = ''
    busy.value = true
    try {
      await action()
    } catch (cause) {
      if (cause instanceof ApiError) {
        if (cause.status === 401 && !signIn) reset()
        error.value = cause.message
      } else if (cause instanceof ApiConnectionError && window.location.protocol === 'http:' && window.location.hostname === '127.0.0.1') {
        error.value = '无法连接本机工作台。如果使用 Windows 试用版，请从开始菜单重新打开「片场漫剧工作台」，在新窗口重试。'
      } else {
        error.value = '连接工作台失败，请重试。'
      }
    } finally {
      busy.value = false
    }
  }

  async function loadProjects() {
    const [list, archived, config] = await Promise.all([
      api<ProjectSummary[]>('/projects'),
      api<ProjectSummary[]>('/projects?archived=true'),
      api<{ textModel?: string; desktopModelSettings?: boolean }>('/config'),
    ])
    projects.value = list
    archivedProjects.value = archived
    activeTextModel.value = config.textModel
    desktopModelSettings.value = config.desktopModelSettings === true
  }

  async function init() {
    loading.value = true
    await run(async () => {
      const session = await api<{ user: User | null }>('/auth/session')
      user.value = session.user
      if (session.user) {
        await loadProjects()
        const id = window.history.state?.shortFilmProject
        if (projects.value.some(item => item.id === id)) {
          const opened = await api<Project>(`/projects/${id}`)
          if (opened.shortFilm && !opened.archivedAt && !opened.seriesEpisode) {
            project.value = opened
            page.value = 'short-film'
          }
        }
      }
    })
    loading.value = false
  }

  const authenticate = (mode: 'login' | 'register', credentials: Credentials) => run(async () => {
    const session = await api<{ user: User }>(`/auth/${mode}`, json('POST', credentials))
    user.value = session.user
    await loadProjects()
  }, true)

  const signOut = () => run(async () => {
    await api('/auth/logout', json('POST', {}))
    reset()
  })

  const updateProfile = (displayName: string) => run(async () => {
    const { user: updated } = await api<{ user: User }>('/auth/profile', json('PATCH', { displayName }))
    user.value = updated
    notice.value = '已保存显示名称。'
  })

  function remember(updated: Project) {
    project.value = updated
    if (updated.seriesEpisode) return
    const { id, title, revision, createdAt, updatedAt, archivedAt, mode } = updated
    const summary = { id, title, revision, createdAt, updatedAt, ...(archivedAt ? { archivedAt } : {}), ...(mode ? { mode } : {}) }
    const active = projects.value.filter((item) => item.id !== id)
    const archived = archivedProjects.value.filter((item) => item.id !== id)
    projects.value = archivedAt ? active : [summary, ...active]
    archivedProjects.value = archivedAt ? [summary, ...archived] : archived
  }

  const openProject = (id: string, destination?: ProjectPage) => run(async () => {
    const opened = await api<Project>(`/projects/${id}`)
    if (opened.mode === 'series') {
      const current = await api<DramaSeries>(`/series/${id}`)
      rememberSeries(current)
      project.value = opened
      page.value = destination === 'assets' && current.confirmedAt && !current.archivedAt ? 'series-assets' : seriesLanding(current)
      return
    }
    project.value = opened
    page.value = opened.archivedAt ? 'overview' : needsFilmBrief(opened) && isFilmProductionPage(destination)
      ? 'short-film' : (destination ?? projectLanding(opened))
  })

  function rememberSeries(current: DramaSeries) {
    series.value = current
    const { id, title, revision, episodeCount, durationSeconds, aspect, visualStyle, updatedAt, archivedAt, confirmedAt } = current
    const summary = { id, title, revision, episodeCount, durationSeconds, aspect, visualStyle, updatedAt, archivedAt, confirmedAt }
    seriesItems.value = seriesItems.value.filter(item => item.id !== id)
    archivedSeries.value = archivedSeries.value.filter(item => item.id !== id)
    if (archivedAt) archivedSeries.value = [summary, ...archivedSeries.value]
    else seriesItems.value = [summary, ...seriesItems.value]
  }

  function seriesLanding(current: DramaSeries): SeriesPage {
    return current.confirmedAt && !current.archivedAt ? 'series-episodes' : 'series-outline'
  }

  const loadSeries = () => run(async () => {
    const [active, archived] = await Promise.all([
      api<DramaSeriesSummary[]>('/series'), api<DramaSeriesSummary[]>('/series?archived=true'),
    ])
    seriesItems.value = active
    archivedSeries.value = archived
  })

  const openSeries = (id: string, destination?: SeriesPage) => run(async () => {
    const [current, parent] = await Promise.all([api<DramaSeries>(`/series/${id}`), api<Project>(`/projects/${id}`)])
    rememberSeries(current)
    project.value = parent
    page.value = current.confirmedAt && !current.archivedAt ? destination ?? seriesLanding(current) : 'series-outline'
  })

  const createSeries = (input: SeriesCreateInput) => run(async () => {
    const created = await api<DramaSeries>('/series', json('POST', input))
    const parent = await api<Project>(`/projects/${created.id}`)
    rememberSeries(created)
    remember(parent)
    page.value = seriesLanding(created)
  })

  const saveSeries = (input: DramaSeriesDraftInput) => run(async () => {
    const current = series.value
    if (!current || current.archivedAt || current.confirmedAt) return
    const saved = await api<DramaSeries>(`/series/${current.id}`, json('PATCH', input))
    rememberSeries(saved)
    const parent = project.value
    if (parent?.id === saved.id) remember({ ...parent, revision: saved.revision, title: saved.title, updatedAt: saved.updatedAt })
    if (saved.confirmedAt) page.value = 'series-assets'
    notice.value = saved.confirmedAt ? `已建立 ${saved.episodeCount} 集。可先准备共享资产，再按集制作。` : '已保存剧本大纲。'
  })

  const archiveSeries = (id: string, archived: boolean) => run(async () => {
    const parent = await api<Project>(`/projects/${id}/archive`, json('POST', { archived }))
    remember(parent)
    rememberSeries(await api<DramaSeries>(`/series/${id}`))
    notice.value = archived ? '短剧已归档。' : '短剧已恢复。'
  })

  const openSeriesEpisode = (id: string, destination?: 'episode-export') => run(async () => {
    const current = series.value
    if (!current || current.archivedAt) return
    const episode = await api<Project>(`/projects/${id}`)
    if (episode.seriesEpisode?.seriesId !== current.id) throw new ApiError(404, '这集不属于当前短剧。')
    project.value = episode
    page.value = episode.archivedAt ? 'overview' : destination ?? (episode.approvedScriptId ? 'director' : 'script')
    if (page.value === 'script' && !episode.versions.length) await generateShortFilmDraft(episode)
    if (page.value === 'director') await prepareEpisodeShots(episode)
  })

  async function prepareEpisodeShots(episode: Project) {
    const versionId = episode.approvedScriptId
    if (!versionId || episode.shots.some(shot => shot.scriptVersionId === versionId)) return
    remember(await api<Project>(`/projects/${episode.id}/shots/from-script`, json('POST', { versionId })))
  }

  const openEpisodeDirector = () => run(async () => {
    const episode = project.value
    if (!episode?.seriesEpisode || episode.archivedAt || !episode.approvedScriptId) return
    page.value = 'director'
    await prepareEpisodeShots(episode)
  })

  const importSeriesAssets = (ordinal: number, assetIds: string[]) => run(async () => {
    const current = series.value
    if (!current) return
    const result = await api<{ importedAssets: number; importedVersions: number }>(
      `/series/${current.id}/episodes/${ordinal}/shared-assets`, json('POST', { assetIds }),
    )
    notice.value = result.importedVersions ? `已把 ${result.importedVersions} 个资产版本导入第 ${ordinal} 集。` : '所选版本已在这一集的资产库中。'
  })

  function projectLanding(current: Project): ProjectPage {
    if (current.shortFilm) return 'short-film'
    if (current.mode === 'agent') return 'agent'
    if (current.mode === 'image' || current.mode === 'video') return 'media-generation'
    return 'overview'
  }

  const refreshProject = () => run(async () => {
    const id = project.value?.id
    if (id) remember(await api<Project>(`/projects/${id}`))
  })
  function adoptProject(updated: Project) {
    if (project.value?.id === updated.id && updated.revision >= project.value.revision) remember(updated)
  }

  const createProject = (title: string, start?: ProjectStart) => run(async () => {
    const created = await api<Project>('/projects', json('POST', { title }))
    remember(created)
    page.value = 'script'
    if (!start) return
    if (typeof start === 'string') {
      const input = start === 'script'
        ? { mode: 'import', text: threeShotScript }
        : { mode: 'idea', text: threeShotIdea, localOnly: true }
      remember(await api<Project>(`/projects/${created.id}/script`, json('POST', input)))
      notice.value = start === 'script' ? '已导入三场范例剧本。' : '已用本地模板生成三场范例草稿。'
    } else {
      const scriptPath = `/projects/${created.id}/script`
      try {
        const updated = 'file' in start
          ? await api<Project>(`${scriptPath}/import?filename=${encodeURIComponent(start.file.name)}`, {
            method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: start.file,
          })
          : await api<Project>(scriptPath, json('POST', start))
        remember(updated)
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 401)) {
          const saved = await api<Project>(`/projects/${created.id}`).catch(() => null)
          if (saved) remember(saved)
        }
        throw cause
      }
      const notices = {
        import: '已导入剧本，可继续编辑。',
        outline: '已从大纲生成草稿，可继续编辑。',
      }
      notice.value = notices[start.mode]
    }
  })

  async function generateAgentDraft(current: Project) {
    if (current.versions.length) return
    try {
      remember(await api<Project>(`/projects/${current.id}/script/idea/resume`, json('POST', {})))
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        const saved = await api<Project>(`/projects/${current.id}`).catch(() => null)
        if (saved) remember(saved)
      }
      throw cause
    }
  }

  const resumeAgent = () => run(async () => {
    const current = project.value
    if (current?.mode === 'agent' && !current.archivedAt) await generateAgentDraft(current)
  })

  const createFromPrompt = () => run(async () => {
    const draft = homeDraft.value
    const sourceText = draft.mode === 'short-film' && draft.filmSource === 'import' ? draft.text : draft.text.trim()
    if (!sourceText.trim()) return
    const title = sourceText.trim().split(/\r\n|\r|\n/u, 1)[0].slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '')
    let created: Project
    if (draft.mode === 'short-film') {
      created = await api<Project>('/projects', json('POST', { title, shortFilm: { sourceMode: draft.filmSource, sourceText } }))
    } else {
      if (pendingStarter?.mode !== draft.mode || pendingStarter.prompt !== sourceText) {
        pendingStarter = { mode: draft.mode, prompt: sourceText, requestId: crypto.randomUUID() }
      }
      const { requestId } = pendingStarter
      created = await api<Project>('/projects', json('POST', draft.mode === 'agent'
        ? { title, agentStarter: { requestId, prompt: sourceText } }
        : { title, mediaStarter: { requestId, kind: draft.mode, prompt: sourceText } }))
    }
    pendingStarter = undefined
    remember(created)
    homeDraft.value = { ...draft, text: '', reference: draft.mode === 'short-film' ? undefined : draft.reference }
    page.value = projectLanding(created)
    if (created.shortFilm && draft.reference) created = await saveFilmReference(created, draft.reference)
    if (created.shortFilm?.sourceMode === 'idea' && activeTextModel.value) await requestFilmProposal(created)
    if (created.mode === 'agent') await generateAgentDraft(created)
    if (draft.mode === 'image' || draft.mode === 'video') {
      const shot = created.shots.find(shot => shot.id === created.starterShotId && !shot.archivedAt)
      if (shot && !created.manifests.some(manifest => manifest.shot.id === shot.id && manifest.generation?.kind === draft.mode)) {
        remember(await api<Project>(`/projects/${created.id}/shots/${shot.id}/manifests`, json('POST', { kind: draft.mode })))
      }
    }
  })

  async function saveFilmReference(current: Project, file: File) {
    const updated = await api<Project>(`/projects/${current.id}/media?purpose=short-film-reference&filename=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    })
    remember(updated)
    notice.value = '参考图已保存。'
    return updated
  }

  const uploadFilmReference = (file: File) => run(async () => {
    if (project.value?.shortFilm) await saveFilmReference(project.value, file)
  })

  async function requestFilmProposal(current: Project, instruction = '') {
    const projectPath = `/projects/${current.id}`
    const previous = pendingProposal
    const submission = previous?.projectId === current.id && previous.instruction === instruction && previous.revision === current.revision
      ? previous : { projectId: current.id, revision: current.revision, instruction, requestId: crypto.randomUUID() }
    pendingProposal = submission
    try {
      const updated = await api<Project>(`${projectPath}/short-film/proposal`, json('POST', {
        revision: current.revision, requestId: submission.requestId, ...(instruction ? { instruction } : {}),
      }))
      remember(updated)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        const updated = await api<Project>(projectPath).catch(() => null)
        if (updated) remember(updated)
      }
      throw cause
    }
    pendingProposal = undefined
    notice.value = '已用文本模型整理需求，可以修改或确认。'
  }

  const proposeFilm = (instruction?: string) => run(async () => {
    if (project.value?.shortFilm && !project.value.archivedAt && activeTextModel.value) {
      await requestFilmProposal(project.value, instruction)
    }
  })

  async function generateShortFilmDraft(current: Project) {
    const brief = current.shortFilm
    if (!brief?.confirmedAt || current.versions.length) return
    const projectPath = `/projects/${current.id}`
    const draftPath = current.source?.mode === 'outline' ? '/script/outline/resume' : '/script'
    const input = draftPath !== '/script' ? {}
      : brief.sourceMode === 'import' ? { mode: 'import', text: brief.sourceText }
        : { mode: 'outline', text: brief.synopsis, durationSeconds: brief.durationSeconds,
          ...(current.seriesEpisode ? { localOnly: true } : {}) }
    try {
      remember(await api<Project>(`${projectPath}${draftPath}`, json('POST', input)))
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        const saved = await api<Project>(projectPath).catch(() => null)
        if (saved) remember(saved)
      }
      throw cause
    }
    notice.value = brief.sourceMode === 'import' ? '已导入原稿，可以核对并确认。' : '剧本已生成，可以在本页编辑和确认。'
  }

  const saveShortFilm = (input: ShortFilmBriefInput) => run(async () => {
    const current = project.value
    if (!current?.shortFilm || current.archivedAt) return
    const projectPath = `/projects/${current.id}`
    let updated: Project
    try {
      updated = await api<Project>(`${projectPath}/short-film`, json('PATCH', input))
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        const saved = await api<Project>(projectPath).catch(() => null)
        if (saved) remember(saved)
      }
      throw cause
    }
    remember(updated)
    notice.value = input.confirm ? '已确认短片需求。' : '已保存短片需求。'
    if (input.confirm) await generateShortFilmDraft(updated)
  })

  const resumeShortFilm = () => run(async () => {
    if (project.value && !project.value.archivedAt) await generateShortFilmDraft(project.value)
  })

  const rewriteWithModel = () => run(async () => {
    const current = project.value
    const version = current?.versions.at(-1)
    if (!current || !version || current.archivedAt || !activeTextModel.value || current.source?.mode === 'import') return
    if (pendingRewrite?.projectId !== current.id || pendingRewrite.versionId !== version.id) {
      pendingRewrite = { projectId: current.id, versionId: version.id, requestId: crypto.randomUUID() }
    }
    const saved = await api<Project>(`/projects/${current.id}/script/with-model`, json('POST', {
      baseVersionId: version.id, requestId: pendingRewrite.requestId,
    }))
    if (!saved.versions.some(item => item.baseVersionId === version.id && item.generation?.source === 'provider')) {
      throw new ApiError(409, '文本模型仍在生成，请稍后继续查看。')
    }
    remember(saved)
    pendingRewrite = undefined
    notice.value = '已生成新的剧本版本，可以核对并确认。'
  })

  const mutate = (
    path: string,
    options: RequestInit,
    message?: string,
    { refreshOnFailure = false, nextPage }: { refreshOnFailure?: boolean; nextPage?: ProjectPage } = {},
  ) => run(async () => {
    if (!project.value) return
    const projectPath = `/projects/${project.value.id}`
    try {
      remember(await api<Project>(`${projectPath}${path}`, options))
      if (nextPage) page.value = nextPage
      if (message) notice.value = message
    } catch (cause) {
      if (refreshOnFailure && !(cause instanceof ApiError && cause.status === 401)) {
        // A failed workflow can still have saved its original input and completed steps.
        const refreshed = await api<Project>(projectPath).catch(() => null)
        if (refreshed) remember(refreshed)
      }
      throw cause
    }
  })

  function navigate(destination: StudioPage) {
    if (project.value?.archivedAt && ['short-film', 'agent', 'media-generation', 'script', 'assets', 'director', 'tasks'].includes(destination)) return
    page.value = needsFilmBrief(project.value) && isFilmProductionPage(destination) ? 'short-film' : destination
    error.value = ''
    notice.value = ''
  }

  return { user, projects, archivedProjects, project, page, activeTextModel, desktopModelSettings, busy, loading, error, notice, init, authenticate, signOut, updateProfile,
    openProject, refreshProject, createProject, homeDraft, createFromPrompt, resumeAgent, saveShortFilm, resumeShortFilm, rewriteWithModel, mutate, navigate,
    proposeFilm, uploadFilmReference, adoptProject,
    series, seriesItems, archivedSeries, loadSeries, openSeries, createSeries, saveSeries, archiveSeries, openSeriesEpisode, openEpisodeDirector, importSeriesAssets }
}
