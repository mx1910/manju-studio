import { randomUUID } from 'node:crypto'
import type { ScriptVersion, ShortFilmBrief } from '../shared/domain.ts'
import { understandCreativeIntent, intentWorkflowTimeoutMs } from './creative-intent.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'

/** The approved text is immutable. Concurrent requests claim its analysis before calling the provider. */
export async function ensureShortFilmAssetIntent(projectId: string, accountId: string, brief: ShortFilmBrief, version: ScriptVersion) {
  if (brief.assetIntent?.scriptVersionId === version.id) return
  const lease = randomUUID()
  const claim = await pool.query(`
    INSERT INTO manju_domain.short_film_asset_intents AS cache (project_id, episode_id, script_version_id, lease_id, lease_until)
    SELECT project_id, episode_id, script_version_id, $3, clock_timestamp() + $4 * interval '1 millisecond'
    FROM manju_domain.episode_script_selections
    WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2)
    ON CONFLICT (project_id, episode_id, script_version_id) DO UPDATE
    SET lease_id = EXCLUDED.lease_id, lease_until = EXCLUDED.lease_until
    WHERE cache.intent IS NULL AND cache.lease_until < clock_timestamp()
  `, [projectId, version.id, lease, intentWorkflowTimeoutMs + 30_000])
  if (!claim.rowCount) {
    const ready = await pool.query(`
      SELECT 1 FROM manju_domain.short_film_asset_intents JOIN manju_domain.episode_script_selections
      USING (project_id, episode_id, script_version_id)
      WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2) AND intent IS NOT NULL
    `, [projectId, version.id])
    if (ready.rowCount) return
    throw new HttpError(409, '资产解读正在进行或正式剧本已切换，请稍后刷新。')
  }
  try {
    const { intent } = await understandCreativeIntent({
      operation: '从当前正式剧本识别实际出场主体、固定设施和独立道具，供逐场资产设计使用。当前正式剧本是创作者最新批准的版本。识别动作和画面里实际出场的主体，包括无对白、无角色标签的主体。识别从动作交接、携带或持续跟踪的实体。逐字引用当前剧本作为依据。原需求只用于理解人物指代与生活情境；如它与当前剧本冲突，按当前剧本。只出现在旧需求中的人物和道具不算出场。',
      source: version.text,
      context: { authorIntent: brief.creativeIntent, synopsis: brief.synopsis, visualStyle: brief.visualStyle },
    })
    await transaction(async client => {
      const active = await client.query(`
        UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp()
        WHERE id = $1 AND owner_id = $2 AND archived_at IS NULL
      `, [projectId, accountId])
      if (!active.rowCount) throw new HttpError(409, '作品已变化，请刷新后再生成资产。')
      const saved = await client.query(`
        UPDATE manju_domain.short_film_asset_intents cache
        SET intent = $4::jsonb, lease_id = NULL, lease_until = NULL
        FROM manju_domain.episode_script_selections selected
        WHERE (cache.project_id, cache.episode_id, cache.script_version_id) = (selected.project_id, selected.episode_id, selected.script_version_id)
          AND (cache.project_id, cache.script_version_id, cache.lease_id) = ($1, $2, $3)
      `, [projectId, version.id, lease, JSON.stringify(intent)])
      if (!saved.rowCount) throw new HttpError(409, '正式剧本或资产解读任务已变化，请刷新后重试。')
    })
  } catch (error) {
    await pool.query('DELETE FROM manju_domain.short_film_asset_intents WHERE project_id = $1 AND script_version_id = $2 AND lease_id = $3',
      [projectId, version.id, lease])
    throw error
  }
}
