import { readFile } from 'node:fs/promises'
import pg from 'pg'
import type { PoolClient } from 'pg'
import { migrateProjectStates } from './model/project-store.ts'
import { readServerSecret } from './secrets.ts'

const connectionString = readServerSecret('MANJU_DATABASE_URL')
if (!connectionString) throw new Error('缺少 PostgreSQL 连接配置。Windows 可使用 scripts/start-local.ps1 启动。')
const databaseUrl = URL.parse(connectionString)
if (!databaseUrl || !['postgresql:', 'postgres:'].includes(databaseUrl.protocol)) {
  throw new Error('PostgreSQL 连接配置必须是有效的 PostgreSQL URI。')
}

export const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 })
pool.on('error', () => console.error('PostgreSQL 连接中断。'))

export async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await run(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function applyMigration(client: PoolClient, name: string, run: () => Promise<void>) {
  const migrated = await client.query('SELECT 1 FROM public.schema_migrations WHERE name = $1', [name])
  if (migrated.rowCount) return
  await run()
  await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1)', [name])
}

export async function migrate() {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(1646028713)')
    await client.query('SET LOCAL search_path = public, pg_catalog')
    await client.query(schema)
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `)
    await applyMigration(client, '002-project-domain', async () => {
      const domain = await readFile(new URL('./model/domain.sql', import.meta.url), 'utf8')
      await client.query(domain)
      await client.query('SET LOCAL search_path = public, pg_catalog')
      await migrateProjectStates(client)
    })
    await applyMigration(client, '004-generation-runtime', async () => {
      const runtime = await readFile(new URL('./model/generation-runtime.sql', import.meta.url), 'utf8')
      await client.query(runtime)
    })
    await applyMigration(client, '007-security-audit', async () => {
      const audit = await readFile(new URL('./model/security-audit.sql', import.meta.url), 'utf8')
      await client.query(audit)
    })
    await applyMigration(client, '008-script-original-files', async () => {
      const originals = await readFile(new URL('./model/script-originals.sql', import.meta.url), 'utf8')
      await client.query(originals)
    })
    await applyMigration(client, '009-script-analysis', async () => {
      const analysis = await readFile(new URL('./model/script-analysis.sql', import.meta.url), 'utf8')
      await client.query(analysis)
    })
    await applyMigration(client, '010-script-idea', async () => {
      const idea = await readFile(new URL('./model/script-idea.sql', import.meta.url), 'utf8')
      await client.query(idea)
    })
    await applyMigration(client, '011-script-outline', async () => {
      const outline = await readFile(new URL('./model/script-outline.sql', import.meta.url), 'utf8')
      await client.query(outline)
    })
    await applyMigration(client, '012-script-suggestions', async () => {
      const suggestions = await readFile(new URL('./model/script-suggestions.sql', import.meta.url), 'utf8')
      await client.query(suggestions)
    })
    await applyMigration(client, '013-shot-source-ranges', async () => {
      const shots = await readFile(new URL('./model/shot-source-ranges.sql', import.meta.url), 'utf8')
      await client.query(shots)
    })
    await applyMigration(client, '014-asset-studio-characters-locations', async () => {
      const assets = await readFile(new URL('./model/asset-studio-characters-locations.sql', import.meta.url), 'utf8')
      await client.query(assets)
    })
    await applyMigration(client, '015-asset-studio-supporting-profiles', async () => {
      const profiles = await readFile(new URL('./model/asset-studio-supporting-profiles.sql', import.meta.url), 'utf8')
      await client.query(profiles)
    })
    await applyMigration(client, '016-asset-version-locks', async () => {
      const locks = await readFile(new URL('./model/asset-version-locks.sql', import.meta.url), 'utf8')
      await client.query(locks)
    })
    await applyMigration(client, '017-asset-archival', async () => {
      const archive = await readFile(new URL('./model/asset-archival.sql', import.meta.url), 'utf8')
      await client.query(archive)
    })
    await applyMigration(client, '018-shot-management', async () => {
      const shots = await readFile(new URL('./model/shot-management.sql', import.meta.url), 'utf8')
      await client.query(shots)
    })
    await applyMigration(client, '019-project-styles-and-binding-policy', async () => {
      const styles = await readFile(new URL('./model/project-styles-and-binding-policy.sql', import.meta.url), 'utf8')
      await client.query(styles)
    })
    await applyMigration(client, '020-shot-spatial-constraints', async () => {
      const spatial = await readFile(new URL('./model/shot-spatial-constraints.sql', import.meta.url), 'utf8')
      await client.query(spatial)
    })
    await applyMigration(client, '021-story-world', async () => {
      const world = await readFile(new URL('./model/story-world.sql', import.meta.url), 'utf8')
      await client.query(world)
    })
    await applyMigration(client, '022-director-canvases', async () => {
      const canvases = await readFile(new URL('./model/director-canvases.sql', import.meta.url), 'utf8')
      await client.query(canvases)
    })
    await applyMigration(client, '023-shot-continuity-review', async () => {
      const review = await readFile(new URL('./model/shot-continuity-review.sql', import.meta.url), 'utf8')
      await client.query(review)
    })
    await applyMigration(client, '024-image-job-approvals', async () => {
      const approvals = await readFile(new URL('./model/image-job-approvals.sql', import.meta.url), 'utf8')
      await client.query(approvals)
    })
    await applyMigration(client, '025-generation-job-approvals', async () => {
      await client.query('ALTER TABLE manju_domain.image_job_approvals RENAME TO generation_job_approvals')
    })
    await applyMigration(client, '026-generated-video-files', async () => {
      const videos = await readFile(new URL('./model/generated-video-files.sql', import.meta.url), 'utf8')
      await client.query(videos)
    })
    await applyMigration(client, '027-generation-job-recovery', async () => {
      const recovery = await readFile(new URL('./model/generation-job-recovery.sql', import.meta.url), 'utf8')
      await client.query(recovery)
    })
    await applyMigration(client, '028-shot-candidate-review-links', async () => {
      const reviews = await readFile(new URL('./model/shot-candidate-review-links.sql', import.meta.url), 'utf8')
      await client.query(reviews)
    })
    await applyMigration(client, '029-generation-image-edits', async () => {
      const edits = await readFile(new URL('./model/generation-image-edits.sql', import.meta.url), 'utf8')
      await client.query(edits)
    })
    await applyMigration(client, '030-shot-candidate-selections', async () => {
      const selections = await readFile(new URL('./model/shot-candidate-selections.sql', import.meta.url), 'utf8')
      await client.query(selections)
    })
    await applyMigration(client, '031-generation-job-listing', async () => {
      await client.query(`
        CREATE INDEX generation_jobs_project_listing_idx
        ON manju_domain.generation_jobs (project_id, created_at DESC, id DESC)
      `)
    })
    await applyMigration(client, '032-project-archival', async () => {
      const archive = await readFile(new URL('./model/project-archival.sql', import.meta.url), 'utf8')
      await client.query(archive)
    })
    await applyMigration(client, '033-generation-provider-receipts', async () => {
      const receipts = await readFile(new URL('./model/generation-provider-receipts.sql', import.meta.url), 'utf8')
      await client.query(receipts)
    })
    await applyMigration(client, '034-short-film-briefs', async () => {
      const briefs = await readFile(new URL('./model/short-film-briefs.sql', import.meta.url), 'utf8')
      await client.query(briefs)
    })
    await applyMigration(client, '035-asset-image-jobs', async () => {
      const images = await readFile(new URL('./model/asset-image-jobs.sql', import.meta.url), 'utf8')
      await client.query(images)
    })
    await applyMigration(client, '036-project-starters', async () => {
      const starters = await readFile(new URL('./model/project-starters.sql', import.meta.url), 'utf8')
      await client.query(starters)
    })
    await applyMigration(client, '037-drama-series', async () => {
      const series = await readFile(new URL('./model/drama-series.sql', import.meta.url), 'utf8')
      await client.query(series)
    })
    await applyMigration(client, '038-script-text-generation', async () => {
      const generation = await readFile(new URL('./model/script-text-generation.sql', import.meta.url), 'utf8')
      await client.query(generation)
    })
    await applyMigration(client, '039-short-film-visual-brief', async () => {
      const brief = await readFile(new URL('./model/short-film-visual-brief.sql', import.meta.url), 'utf8')
      await client.query(brief)
    })
    await applyMigration(client, '040-short-film-proposals', async () => {
      const proposals = await readFile(new URL('./model/short-film-proposals.sql', import.meta.url), 'utf8')
      await client.query(proposals)
    })
    await applyMigration(client, '041-short-film-checkpoints', async () => {
      const checkpoints = await readFile(new URL('./model/short-film-checkpoints.sql', import.meta.url), 'utf8')
      await client.query(checkpoints)
    })
    await applyMigration(client, '042-asset-image-batches', async () => {
      await client.query(await readFile(new URL('./model/asset-image-batches.sql', import.meta.url), 'utf8'))
    })
    await applyMigration(client, '043-short-film-additional-assets', async () => {
      await client.query(await readFile(new URL('./model/short-film-additional-assets.sql', import.meta.url), 'utf8'))
    })
    await applyMigration(client, '044-short-film-creative-intent', async () => {
      await client.query('ALTER TABLE manju_domain.short_film_briefs ADD COLUMN creative_intent jsonb')
    })
    await applyMigration(client, '045-agnes-hosted-keyframes', async () => {
      await client.query(`
        ALTER TABLE public.project_media ADD COLUMN agnes_image_url text, ADD COLUMN agnes_image_base_url text,
        ADD CHECK ((agnes_image_url IS NULL) = (agnes_image_base_url IS NULL))
      `)
    })
    await applyMigration(client, '046-short-film-asset-intents', async () => {
      await client.query(`
        CREATE TABLE manju_domain.short_film_asset_intents (
          project_id uuid NOT NULL REFERENCES manju_domain.short_film_briefs(project_id) ON DELETE CASCADE,
          episode_id uuid NOT NULL CHECK (episode_id = project_id), script_version_id uuid NOT NULL,
          intent jsonb, lease_id uuid, lease_until timestamptz,
          PRIMARY KEY (project_id, episode_id, script_version_id),
          FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES manju_domain.script_versions,
          CHECK ((intent IS NULL AND lease_id IS NOT NULL AND lease_until IS NOT NULL) OR
                 (intent IS NOT NULL AND lease_id IS NULL AND lease_until IS NULL))
        )
      `)
    })
  })
}
