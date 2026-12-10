import type { ScriptVersion, ShotManifest, ShotRuleFinding } from '../shared/domain.ts'
import { assetRequirementKey, extractAssetRequirements } from './asset-requirement-roles.ts'

function checkSource(manifest: ShotManifest, version: ScriptVersion | undefined, findings: ShotRuleFinding[]) {
  const { shot, source } = manifest
  if (!version || version.id !== source.scriptVersionId || version.id !== shot.scriptVersionId) {
    findings.push({ code: 'source_version_missing', severity: 'error', message: '找不到镜头锁定的剧本版本。' })
    return
  }

  const scene = version.scenes.find(({ id }) => id === source.sceneId)
  if (!scene || scene.id !== shot.sceneId) {
    findings.push({ code: 'source_scene_mismatch', severity: 'error', message: '生产清单引用的场次与镜头不一致。' })
    return
  }
  const expected = shot.sourceRange ?? scene
  if (!Number.isSafeInteger(source.start) || !Number.isSafeInteger(source.end)
    || source.start < Math.max(0, scene.start) || source.end > Math.min(scene.end, version.text.length)
    || source.start >= source.end || expected.start !== source.start || expected.end !== source.end
    || source.title !== scene.title || version.text.slice(source.start, source.end) !== source.text) {
    findings.push({ code: 'source_slice_mismatch', severity: 'error', message: '生产清单的原文范围或内容与锁定的剧本不一致。' })
  }

  const characters = new Set(manifest.assets.filter(({ type }) => type === 'character').map(({ type, name }) => assetRequirementKey(type, name)))
  const locations = new Set(manifest.assets.filter(({ type }) => type === 'location').map(({ type, name }) => assetRequirementKey(type, name)))
  for (const { type, name } of extractAssetRequirements({ versionId: version.id, scenes: [scene] }).items) {
    const key = assetRequirementKey(type, name)
    if (type === 'character' && !characters.has(key)) {
      findings.push({ code: 'character_missing', severity: 'warning', message: `此场次的角色「${name}」未绑定到镜头。` })
    }
    if (type === 'location' && !locations.has(key)) {
      findings.push({ code: 'location_missing', severity: 'warning', message: `此场次的地点「${name}」未绑定为主场景。` })
    }
  }
}

function pinnedWorldState(manifest: ShotManifest, findings: ShotRuleFinding[]) {
  const { shot, stateSnapshot } = manifest
  if (!stateSnapshot) {
    findings.push(manifest.schemaVersion === 1
      ? { code: 'state_snapshot_missing', severity: 'error', message: '生产清单缺少锁定的剧情快照。' }
      : { code: 'legacy_state_unpinned', severity: 'warning', message: '旧清单需要重新编译才能核对剧情状态。' })
    return
  }
  if (stateSnapshot.scriptVersionId !== shot.scriptVersionId || stateSnapshot.sceneId !== shot.sceneId) {
    findings.push({ code: 'state_snapshot_mismatch', severity: 'error', message: '剧情快照的剧本版本或场次与镜头不一致。' })
    return
  }
  return stateSnapshot.state
}

export function checkShotContinuity(
  manifest: ShotManifest, sourceVersion: ScriptVersion | undefined, approvedAssetKeys: Set<string>,
): ShotRuleFinding[] {
  const findings: ShotRuleFinding[] = []
  checkSource(manifest, sourceVersion, findings)
  const state = pinnedWorldState(manifest, findings)

  const characters = new Set(manifest.assets.filter(({ type }) => type === 'character').map(({ id }) => id))
  const looks = new Map(manifest.assets.filter(({ type }) => type === 'look').map((asset) => [asset.characterId, asset]))
  const assetKeys = new Set(manifest.assets.map(({ id, version }) => `${id}/${version.id}`))
  const pinnedMedia = new Map(manifest.referenceMedia?.map((media) => [media.mediaId, media]))
  const references = [...manifest.shot.bindings, ...(manifest.projectStyle ? [manifest.projectStyle] : [])]
  for (const { assetId, versionId } of references) {
    if (!assetKeys.has(`${assetId}/${versionId}`)) {
      findings.push({ code: 'asset_snapshot_missing', severity: 'error', message: '生产清单缺少绑定的确切资产版本。', assetId })
    }
  }

  for (const asset of manifest.assets) {
    const { id: assetId, name, type, constraints, version } = asset
    if (!approvedAssetKeys.has(`${assetId}/${version.id}`)) {
      findings.push({ code: 'asset_version_unapproved', severity: 'error', message: `资产「${name}」的锁定版本缺少审批记录。`, assetId })
    }
    if (type === 'look' && (!asset.characterId || !characters.has(asset.characterId))) {
      findings.push({ code: 'look_character_unbound', severity: 'error', message: `外观「${name}」缺少所属角色的绑定。`, assetId })
    }
    if (manifest.schemaVersion === 1) {
      const assetMedia = new Map(asset.media?.map((media) => [media.id, media]))
      const viewMediaIds = version.profile?.referenceViews?.map(({ mediaId }) => mediaId) ?? []
      const requiredMedia = new Set([...(version.mediaIds ?? []), ...viewMediaIds])
      const incomplete = [...requiredMedia].some((id) => {
        const assetReference = assetMedia.get(id)
        const pinnedReference = pinnedMedia.get(id)
        return !assetReference || !pinnedReference || assetReference.mime !== pinnedReference.mime || assetReference.size !== pinnedReference.size
      })
      if (incomplete) {
        findings.push({ code: 'asset_reference_unpinned', severity: 'error', message: `资产「${name}」的参考图缺少完整的锁定记录。`, assetId })
      }
    }
    if (type === 'character') {
      const expected = state?.costumes[assetId]
      const look = looks.get(assetId)
      if (expected && (look?.id !== expected.lookAssetId || look.version.id !== expected.lookVersionId)) {
        findings.push({ code: 'costume_mismatch', severity: 'error', message: `角色「${name}」的外观与剧情快照不一致。`, assetId })
      }
    }
    if (type === 'prop') {
      const holder = constraints?.kind === 'prop' ? constraints.holderCharacterId ?? null : null
      const expected = state?.propHolders[assetId]
      if (expected !== undefined && holder !== expected) {
        findings.push({ code: 'prop_holder_mismatch', severity: 'error', message: `道具「${name}」的持有人与剧情快照不一致。`, assetId })
      } else if (holder && !characters.has(holder)) {
        findings.push({ code: 'prop_holder_unbound', severity: 'error', message: `道具「${name}」的持有人未绑定到镜头。`, assetId })
      }
    }
  }
  return findings
}
