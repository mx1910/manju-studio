import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ScriptVersion, StoryEvent, StoryEventInput, StorySnapshot } from '../shared/domain.ts'
import { deriveSceneWorldState } from '../shared/world-state.ts'
import { recordProjectEvent } from './audit.ts'
import { canonicalJson } from './canonical-json.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import type { ProjectState } from './model/read-project.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const safeText = z.string().max(1000).refine((value) => !/[\0\uD800-\uDFFF]/u.test(value))
const requiredText = safeText.refine((value) => Boolean(value.trim()))
const target = { scriptVersionId: uuid, sceneId: uuid, subjectAssetId: uuid, requestId: uuid }
export const storyEventInput = z.discriminatedUnion('kind', [
  z.strictObject({ ...target, kind: z.literal('costume'), change: z.strictObject({ lookAssetId: uuid, lookVersionId: uuid }) }),
  z.strictObject({ ...target, kind: z.literal('prop_holder'), change: z.strictObject({ holderCharacterId: uuid.nullable() }) }),
  z.strictObject({
    ...target, kind: z.literal('position'),
    change: z.strictObject({ position: z.enum(['left', 'center', 'right']), detail: safeText.optional() }),
  }),
  z.strictObject({ ...target, kind: z.literal('environment'), change: z.strictObject({ description: requiredText }) }),
  z.strictObject({ ...target, kind: z.literal('note'), change: z.strictObject({ text: requiredText }) }),
])
export const storySnapshotInput = z.strictObject({ versionId: uuid, sceneId: uuid })

function eventScene(record: ProjectState, scriptVersionId: string, sceneId: string) {
  const version = record.versions.find(({ id }) => id === scriptVersionId)
  if (!version || !version.scenes.some(({ id }) => id === sceneId)) {
    throw new HttpError(404, '找不到这个剧本版本的场次。')
  }
  return version
}

function validateEventAssets(record: ProjectState, input: StoryEventInput) {
  const subject = record.assets.find(({ id }) => id === input.subjectAssetId)
  if (!subject) throw new HttpError(404, '找不到剧情事件的资产。')
  if (subject.archivedAt) throw new HttpError(409, '请先恢复资产，再记录剧情变化。')
  const requiredType = { costume: 'character', position: 'character', prop_holder: 'prop', environment: 'location', note: null }[input.kind]
  if (requiredType && subject.type !== requiredType) throw new HttpError(422, '剧情事件与所选资产类型不匹配。')

  if (input.kind === 'costume') {
    const { lookAssetId, lookVersionId } = input.change
    const look = record.assets.find(({ id }) => id === lookAssetId)
    if (!look || look.archivedAt || look.type !== 'look' || look.characterId !== subject.id
      || !look.versions.some(({ id, approvedAt, approved }) => id === lookVersionId && (approvedAt || approved))) {
      throw new HttpError(422, '换装必须选择此角色已批准的外观版本。')
    }
  }
  if (input.kind === 'prop_holder') {
    const { holderCharacterId } = input.change
    if (holderCharacterId && !record.assets.some((asset) => asset.id === holderCharacterId && asset.type === 'character' && !asset.archivedAt)) {
      throw new HttpError(422, '道具持有人必须是本项目中的角色。')
    }
  }
}

export async function confirmStoryEvent(
  client: PoolClient, projectId: string, accountId: string, record: ProjectState, input: StoryEventInput,
) {
  eventScene(record, input.scriptVersionId, input.sceneId)
  if (record.approvedScriptId !== input.scriptVersionId) throw new HttpError(409, '请从当前正式剧本确认剧情事件。')

  const scope = [projectId, input.scriptVersionId]
  const { rows: [existing] } = await client.query<{ scene_id: string; subject_asset_id: string; kind: string; change: object }>(`
    SELECT scene_id, subject_asset_id, kind, change FROM manju_domain.story_events
    WHERE (project_id, episode_id, script_version_id, request_id) = ($1, $1, $2, $3)
  `, [...scope, input.requestId])
  if (existing) {
    if (existing.scene_id === input.sceneId && existing.subject_asset_id === input.subjectAssetId
      && existing.kind === input.kind && canonicalJson(existing.change) === canonicalJson(input.change)) return false
    throw new HttpError(409, '此确认记录已用于另一条剧情事件。')
  }
  validateEventAssets(record, input)

  const { rows: [event] } = await client.query<{ sequence: number }>(`
    INSERT INTO manju_domain.story_events
      (project_id, episode_id, script_version_id, sequence, scene_id, subject_asset_id, kind, change, approved_by, request_id)
    SELECT $1, $1, $2, COALESCE(MAX(sequence), 0) + 1, $3, $4, $5, $6::jsonb, $7, $8
    FROM manju_domain.story_events WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2)
    RETURNING sequence
  `, [...scope, input.sceneId, input.subjectAssetId, input.kind, input.change, accountId, input.requestId])
  await recordProjectEvent(client, projectId, accountId, {
    action: 'story.event_confirmed', subjectId: input.subjectAssetId,
    facts: { scriptVersionId: input.scriptVersionId, sceneId: input.sceneId, kind: input.kind, sequence: event.sequence },
  })
  return true
}

// Caller holds the project lock, so the scene and the applicable confirmed events are one consistent read.
export async function persistStorySnapshot(
  client: PoolClient, projectId: string, version: ScriptVersion, sceneId: string, events: StoryEvent[],
): Promise<StorySnapshot> {
  const { throughSequence, appliedSequences, state } = deriveSceneWorldState(version, sceneId, events)
  const snapshot = { scriptVersionId: version.id, sceneId, throughSequence, appliedSequences, state }
  const sha256 = createHash('sha256').update(canonicalJson(snapshot)).digest('hex')
  const scope = [projectId, version.id, sceneId, sha256]
  const { rows: [created] } = await client.query<{ id: string }>(`
    INSERT INTO manju_domain.state_snapshots
      (project_id, episode_id, script_version_id, scene_id, sha256, id, through_sequence, applied_sequences, state)
    VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (project_id, episode_id, script_version_id, scene_id, sha256) WHERE scene_id IS NOT NULL DO NOTHING
    RETURNING id
  `, [...scope, randomUUID(), throughSequence, appliedSequences, state])
  if (created) return { id: created.id, ...snapshot, sha256 }

  const { rows: [existing] } = await client.query<{ id: string }>(`
    SELECT id FROM manju_domain.state_snapshots
    WHERE (project_id, episode_id, script_version_id, scene_id, sha256) = ($1, $1, $2, $3, $4)
  `, scope)
  if (!existing) throw new Error('World-state snapshot was not persisted')
  return { id: existing.id, ...snapshot, sha256 }
}

export async function snapshotStoryScene(projectId: string, accountId: string, versionId: string, sceneId: string) {
  return transaction(async (client) => {
    const { rowCount } = await client.query(
      'SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE', [projectId, accountId],
    )
    if (!rowCount) throw new HttpError(404, '找不到这个项目。')
    const record = await readProjectState(client, projectId)
    const version = eventScene(record, versionId, sceneId)
    const approved = await client.query(`
      SELECT 1 FROM manju_domain.script_approvals
      WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2)
    `, [projectId, version.id])
    if (!approved.rowCount) throw new HttpError(409, '剧本版本尚未批准，无法保存剧情状态。')
    return persistStorySnapshot(client, projectId, version, sceneId, record.storyEvents ?? [])
  })
}
