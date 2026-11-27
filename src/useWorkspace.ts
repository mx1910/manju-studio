import { shallowRef } from 'vue'
import { ApiConnectionError, ApiError, api, json } from './api'
import type { Project, ProjectSummary, User } from '../shared/domain'
import { threeShotIdea, threeShotScript } from '../shared/three-shot-example'

export type StudioPage = 'home' | 'overview' | 'script' | 'assets' | 'director' | 'tasks' | 'model-settings'
export type TextProvider = 'deepseek' | 'local-template'
export type Credentials = { email: string; password: string; displayName?: string }
export type ProjectExample = 'script' | 'idea'
export type ProjectStart = ProjectExample
  | { mode: 'idea'; text: string }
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

  function reset() {
    user.value = null
    projects.value = []
    archivedProjects.value = []
    project.value = null
    page.value = 'home'
    textProvider.value = 'local-template'
    desktopModelSettings.value = false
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
    const { id, title, revision, createdAt, updatedAt, archivedAt } = updated
    const summary = { id, title, revision, createdAt, updatedAt, ...(archivedAt ? { archivedAt } : {}) }
    const active = projects.value.filter((item) => item.id !== id)
    const archived = archivedProjects.value.filter((item) => item.id !== id)
    projects.value = archivedAt ? active : [summary, ...active]
    archivedProjects.value = archivedAt ? [summary, ...archived] : archived
  }

  const openProject = (id: string, destination: StudioPage = 'overview') => run(async () => {
    project.value = await api<Project>(`/projects/${id}`)
    page.value = project.value.archivedAt ? 'overview' : destination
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
        idea: '已生成剧本草稿，可继续编辑。',
      }
      notice.value = notices[start.mode]
    }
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
    if (project.value?.archivedAt && destination !== 'home' && destination !== 'overview' && destination !== 'model-settings') return
    page.value = destination
    error.value = ''
    notice.value = ''
  }

  return { user, projects, archivedProjects, project, page, textProvider, desktopModelSettings, busy, loading, error, notice, init, authenticate, signOut, updateProfile,
    openProject, createProject, mutate, navigate }
}
