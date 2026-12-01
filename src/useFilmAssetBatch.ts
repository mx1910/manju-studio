import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import type { AssetImageBatchInput, AssetImageBatchView } from '../shared/asset-image-batch'
import type { Project } from '../shared/domain'
import { ApiError, api, json } from './api'

export function useFilmAssetBatch(
  project: () => Project, enabled: () => boolean, onProject: (updated: Project) => void,
) {
  const view = shallowRef<AssetImageBatchView>()
  const pending = shallowRef<AssetImageBatchInput>()
  const submitting = shallowRef(false)
  const loadError = shallowRef('')
  const actionError = shallowRef('')
  const endpoint = computed(() => `/projects/${project().id}/short-film/reference-images`)
  const scope = computed(() => {
    const versionId = project().approvedScriptId
    return enabled() && versionId ? `${endpoint.value}?versionId=${encodeURIComponent(versionId)}` : ''
  })
  const storageKey = () => `manju:asset-image-batch:${scope.value}`
  let timer: number | undefined
  let request: AbortController | undefined

  function remember(input?: AssetImageBatchInput) {
    pending.value = input
    try {
      if (input) sessionStorage.setItem(storageKey(), JSON.stringify(input))
      else sessionStorage.removeItem(storageKey())
    } catch { /* The pending confirmation is also kept in memory. */ }
  }

  function restorePending(): AssetImageBatchInput | undefined {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey()) ?? 'null') as AssetImageBatchInput | null
      if (saved && saved.versionId === project().approvedScriptId && typeof saved.requestId === 'string'
        && typeof saved.planHash === 'string' && Number.isSafeInteger(saved.expectedUnits) && saved.expectedUnits >= 0) return saved
    } catch { /* A missing or outdated session record can be ignored. */ }
  }

  function stop() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
  }

  function schedule() {
    clearTimeout(timer)
    if (loadError.value || view.value?.items.some(item => ['adopt', 'waiting', 'queued', 'running', 'uncertain'].includes(item.state))) {
      timer = window.setTimeout(() => void refresh(), loadError.value ? 8_000 : 3_000)
    }
  }

  async function acceptView(result: AssetImageBatchView, active: AbortController) {
    if (active !== request || result.versionId !== project().approvedScriptId) return
    view.value = result
    const assets = new Map(project().assets.map(asset => [asset.id, asset]))
    const media = new Set(project().media.map(image => image.id))
    const refreshNeeded = result.items.some(item => {
      const asset = assets.get(item.assetId)
      const approved = asset?.versions.find(version => version.id === asset.approvedVersionId)
      return (item.state === 'approved') !== Boolean(approved?.mediaIds?.some(id => media.has(id)))
    })
    if (refreshNeeded) {
      const updated = await api<Project>(`/projects/${project().id}`, {
        cache: 'no-store', signal: AbortSignal.any([active.signal, AbortSignal.timeout(12_000)]),
      })
      if (active === request) onProject(updated)
    }
  }

  async function refresh() {
    if (!scope.value || submitting.value) return
    stop()
    const active = new AbortController()
    request = active
    let keepPolling = true
    try {
      const result = await api<AssetImageBatchView>(scope.value, {
        cache: 'no-store', signal: AbortSignal.any([active.signal, AbortSignal.timeout(12_000)]),
      })
      if (active !== request) return
      loadError.value = ''
      await acceptView(result, active)
    } catch (cause) {
      if (active !== request) return
      loadError.value = cause instanceof ApiError ? cause.message : '无法刷新资产进度，请重试。'
      keepPolling = !(cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status))
    } finally {
      if (active === request) {
        request = undefined
        if (keepPolling) schedule()
      }
    }
  }

  async function submit() {
    if (!scope.value || submitting.value) return
    let input = pending.value
    if (!input) {
      const offer = view.value
      if (!offer?.canSubmit || loadError.value || offer.versionId !== project().approvedScriptId) return
      input = { versionId: offer.versionId, planHash: offer.planHash, expectedUnits: offer.estimatedUnits, requestId: crypto.randomUUID() }
      remember(input)
    }
    stop()
    const active = new AbortController()
    request = active
    submitting.value = true
    actionError.value = ''
    try {
      const result = await api<AssetImageBatchView>(endpoint.value, {
        ...json('POST', input), signal: AbortSignal.any([active.signal, AbortSignal.timeout(20_000)]),
      })
      if (active !== request) return
      if (result.versionId !== input.versionId) throw new Error('剧本版本不一致')
      remember()
      view.value = result
    } catch (cause) {
      if (active !== request) return
      if (cause instanceof ApiError && cause.status < 500 && cause.status !== 429) {
        remember()
        actionError.value = cause.message
      } else {
        actionError.value = '尚未收到提交回执，请核对上次提交。重试会沿用同一笔请求。'
      }
    } finally {
      if (active === request) {
        request = undefined
        submitting.value = false
        void refresh()
      }
    }
  }

  watch(scope, () => {
    stop()
    view.value = undefined
    submitting.value = false
    actionError.value = ''
    loadError.value = ''
    pending.value = scope.value ? restorePending() : undefined
    void refresh()
  }, { immediate: true })
  watch(() => project().revision, () => void refresh())
  onBeforeUnmount(stop)
  return { view, pending, submitting, loadError, actionError, refresh, submit }
}
