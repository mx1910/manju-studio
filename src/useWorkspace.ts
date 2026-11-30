import { shallowRef } from 'vue'
import { ApiConnectionError, ApiError, api, json } from './api'
import type { Project, ProjectSummary, ShortFilmBriefInput, ShortFilmSeed, User } from '../shared/domain'
import { threeShotIdea, threeShotScript } from '../shared/three-shot-example'

export type WorkspaceSection = 'skills' | 'dramas' | 'canvases' | 'works' | 'asset-library'
export type WorkspacePage = 'home' | WorkspaceSection | 'previsualization'
export type ProjectPage = 'short-film' | 'agent' | 'media-generation' | 'overview' | 'script' | 'assets' | 'director' | 'tasks'
export type StudioPage = WorkspacePage | ProjectPage | 'model-settings'
export type HomePromptDraft = { mode: 'short-film' | 'agent' | 'image' | 'video'; text: string; filmSource: ShortFilmSeed['sourceMode'] }
export type CreativeStarter = 'idea' | 'short-film' | 'blank'
export type TextProvider = 'deepseek' | 'local-template'
export type Credentials = { email: string; password: string; displayName?: string }
export type ProjectExample = 'script' | 'idea'
export type ProjectStart = ProjectExample
  | { mode: 'outline'; text: string; durationSeconds: number }
  | { mode: 'import'; text: string }
  | { mode: 'import'; file: File }

export function useWorkspace() {
  const user = shallowRef<User | null>(null)
  const projects = shallowRef<ProjectSummary[]>([])
  const archivedProjects = shallowRef<ProjectSummary[]>([])
  const project = shallowRef<Project | null>(null)
  const page = shallowRef<StudioPage>('home')
  const textProvider = shallowRef<TextProvider>('local-template')
  const desktopModelSettings = shallowRef(false)
  const loading = shallowRef(true)
  const busy = shallowRef(false)
  const error = shallowRef('')
  const notice = shallowRef('')
  const homeDraft = shallowRef<HomePromptDraft>({ mode: 'agent', text: '', filmSource: 'idea' })
  let pendingStarter: { mode: HomePromptDraft['mode']; prompt: string; requestId: string } | undefined

  function reset() {
    user.value = null
    projects.value = []
    archivedProjects.value = []
    project.value = null
    page.value = 'home'
    textProvider.value = 'local-template'
    desktopModelSettings.value = false
    homeDraft.value = { mode: 'agent', text: '', filmSource: 'idea' }
    pendingStarter = undefined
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
      api<{ textProvider: TextProvider; desktopModelSettings?: boolean }>('/config'),
    ])
    projects.value = list
    archivedProjects.value = archived
    textProvider.value = config.textProvider
    desktopModelSettings.value = config.desktopModelSettings === true
  }

  async function init() {
    loading.value = true
    await run(async () => {
      const session = await api<{ user: User | null }>('/auth/session')
      user.value = session.user
      if (session.user) await loadProjects()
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
    const { id, title, revision, createdAt, updatedAt, archivedAt, mode } = updated
    const summary = { id, title, revision, createdAt, updatedAt, ...(archivedAt ? { archivedAt } : {}), ...(mode ? { mode } : {}) }
    const active = projects.value.filter((item) => item.id !== id)
    const archived = archivedProjects.value.filter((item) => item.id !== id)
    projects.value = archivedAt ? active : [summary, ...active]
    archivedProjects.value = archivedAt ? [summary, ...archived] : archived
  }

  const openProject = (id: string, destination?: ProjectPage) => run(async () => {
    const opened = await api<Project>(`/projects/${id}`)
    project.value = opened
    page.value = opened.archivedAt ? 'overview' : (destination ?? projectLanding(opened))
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
          : await api<Project>(scriptPath, json('POST', start.mode === 'outline' ? { ...start, localOnly: true } : start))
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
    homeDraft.value = { ...draft, text: '' }
    page.value = projectLanding(created)
    if (created.mode === 'agent') await generateAgentDraft(created)
    if (draft.mode === 'image' || draft.mode === 'video') {
      const shot = created.shots.find(shot => shot.id === created.starterShotId && !shot.archivedAt)
      if (shot && !created.manifests.some(manifest => manifest.shot.id === shot.id && manifest.generation?.kind === draft.mode)) {
        remember(await api<Project>(`/projects/${created.id}/shots/${shot.id}/manifests`, json('POST', { kind: draft.mode })))
      }
    }
  })

  async function generateShortFilmDraft(current: Project) {
    const brief = current.shortFilm
    if (!brief?.confirmedAt || current.versions.length) return
    const projectPath = `/projects/${current.id}`
    const draftPath = current.source?.mode === 'outline' ? '/script/outline/resume' : '/script'
    const input = draftPath !== '/script' ? {}
      : brief.sourceMode === 'import' ? { mode: 'import', text: brief.sourceText }
        : { mode: 'outline', text: brief.synopsis, durationSeconds: brief.durationSeconds, localOnly: true }
    try {
      remember(await api<Project>(`${projectPath}${draftPath}`, json('POST', input)))
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        const saved = await api<Project>(projectPath).catch(() => null)
        if (saved) remember(saved)
      }
      throw cause
    }
    notice.value = brief.sourceMode === 'import' ? '已保留剧本原稿，可在编剧台确认。' : '已生成单集剧本草稿，可在编剧台确认。'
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

  const mutate = (
    path: string,
    options: RequestInit,
    message?: string,
    { refreshOnFailure = false }: { refreshOnFailure?: boolean } = {},
  ) => run(async () => {
    if (!project.value) return
    const projectPath = `/projects/${project.value.id}`
    try {
      remember(await api<Project>(`${projectPath}${path}`, options))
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
    page.value = destination
    error.value = ''
    notice.value = ''
  }

  return { user, projects, archivedProjects, project, page, textProvider, desktopModelSettings, busy, loading, error, notice, init, authenticate, signOut, updateProfile,
    openProject, refreshProject, createProject, homeDraft, createFromPrompt, resumeAgent, saveShortFilm, resumeShortFilm, mutate, navigate }
}
