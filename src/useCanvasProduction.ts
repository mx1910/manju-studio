import { onBeforeUnmount, shallowRef, watch } from 'vue'
import type { CanvasProductionItem, Project } from '../shared/domain'
import { ApiError, api } from './api'

export function useCanvasProduction(project: () => Pick<Project, 'id' | 'approvedScriptId' | 'revision' | 'shotRevisionIds'>, preserveOnRefresh = false) {
  const production = shallowRef<CanvasProductionItem[]>()
  const productionError = shallowRef('')
  let pending: AbortController | undefined
  let loadedScope: string | undefined

  async function refreshProduction() {
    pending?.abort()
    pending = undefined
    productionError.value = ''
    const { id, approvedScriptId: versionId, shotRevisionIds } = project()
    const scope = versionId ? JSON.stringify([id, versionId, shotRevisionIds]) : undefined
    if (!preserveOnRefresh || loadedScope !== scope) production.value = undefined
    if (!versionId) return

    const request = new AbortController()
    pending = request
    try {
      const result = await api<{ versionId: string; items: CanvasProductionItem[] }>(
        `/projects/${encodeURIComponent(id)}/canvas/${encodeURIComponent(versionId)}/production`,
        { signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]) },
      )
      if (pending !== request) return
      if (result.versionId !== versionId) throw new ApiError(409, '制作数据与当前剧本版本不一致。')
      loadedScope = scope
      production.value = result.items
    } catch (cause) {
      if (pending === request && !request.signal.aborted) {
        productionError.value = cause instanceof ApiError ? cause.message : '暂时无法读取正式结果。'
      }
    } finally {
      if (pending === request) pending = undefined
    }
  }

  watch([() => project().id, () => project().approvedScriptId, () => project().revision], refreshProduction, { immediate: true })
  onBeforeUnmount(() => pending?.abort())
  return { production, productionError, refreshProduction }
}
