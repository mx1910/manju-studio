import type { Project } from './domain.ts'

export function shortFilmRequiredAssetIds(project: Pick<Project, 'shortFilm' | 'approvedScriptId' | 'assetRequirements'>): (string | undefined)[] | undefined {
  const required = project.assetRequirements
  if (!required || required.scriptVersionId !== project.approvedScriptId) return undefined
  const ids = required.items.map(item => item.existingAssetId)
  const known = new Set(ids)
  return [...ids, ...(project.shortFilm?.additionalAssetIds ?? []).filter(id => !known.has(id))]
}
