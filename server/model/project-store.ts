import type { PoolClient, QueryResult } from 'pg'
import type { ProjectStarterMode, ProjectSummary } from '../../shared/domain.ts'
import type { ProjectState } from './read-project.ts'
import { writeProjectState } from './write-project.ts'

export interface ProjectRow {
  id: string
  title: string
  revision: number
  created_at: Date
  updated_at: Date
  archived_at?: Date | null
  is_short_film?: boolean
  is_series?: boolean
  starter_mode?: ProjectStarterMode | null
}

export function projectSummary(row: ProjectRow): ProjectSummary {
  const mode = row.is_series ? 'series' : row.is_short_film ? 'short-film' : row.starter_mode
  return {
    id: row.id,
    title: row.title,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {}),
    ...(mode ? { mode } : {}),
  }
}

function legacyProject(data: Partial<ProjectState> = {}): ProjectState {
  return {
    source: data.source ?? null,
    versions: data.versions ?? [],
    approvedScriptId: data.approvedScriptId ?? null,
    assets: data.assets ?? [],
    media: data.media ?? [],
    shots: data.shots ?? [],
    manifests: data.manifests ?? [],
    shotPreviews: data.shotPreviews ?? [],
  }
}

export async function provisionProject(
  client: PoolClient,
  projectId: string,
  ownerId: string,
  title: string,
  createdAt: Date,
) {
  await client.query('INSERT INTO manju_domain.accounts (id) VALUES ($1) ON CONFLICT DO NOTHING', [ownerId])
  await client.query(
    `INSERT INTO manju_domain.workspaces (id, title)
       SELECT id, display_name || '的工作区' FROM public.users WHERE id = $1 ON CONFLICT DO NOTHING`,
    [ownerId],
  )
  await client.query(
    `INSERT INTO manju_domain.workspace_members (workspace_id, account_id, role)
       VALUES ($1, $1, 'owner') ON CONFLICT DO NOTHING`,
    [ownerId],
  )
  await client.query(
    'INSERT INTO manju_domain.projects (id, workspace_id, title, created_at) VALUES ($1, $2, $3, $4)',
    [projectId, ownerId, title, createdAt],
  )
  await client.query(
    `INSERT INTO manju_domain.episodes (project_id, id, ordinal, title) VALUES ($1, $1, 1, '第 1 集')`,
    [projectId],
  )
}

type LegacyRow = ProjectRow & { owner_id: string; data: Partial<ProjectState> }

export async function migrateProjectStates(client: PoolClient) {
  await client.query('LOCK TABLE public.projects IN ACCESS EXCLUSIVE MODE')
  await client.query(`
    ALTER TABLE public.shot_previews ADD COLUMN created_at timestamptz, ADD COLUMN sha256 text, ADD COLUMN ordinal integer;
    INSERT INTO manju_domain.accounts (id) SELECT id FROM public.users;
    INSERT INTO manju_domain.workspaces (id, title) SELECT id, display_name || '的工作区' FROM public.users;
    INSERT INTO manju_domain.workspace_members (workspace_id, account_id, role)
      SELECT id, id, 'owner' FROM public.users;
  `)

  let last: string | null = null
  while (true) {
    const page: QueryResult<LegacyRow> = await client.query<LegacyRow>(
      `SELECT id, owner_id, title, revision, created_at, updated_at, data
         FROM public.projects WHERE ($1::uuid IS NULL OR id > $1)
        ORDER BY id LIMIT 50`,
      [last],
    )
    if (!page.rows.length) break
    for (const row of page.rows) {
      await provisionProject(client, row.id, row.owner_id, row.title, row.created_at)
      const next = legacyProject(row.data)
      await writeProjectState(client, row.id, row.owner_id, legacyProject(), next, true)
      for (const [index, preview] of next.shotPreviews.entries()) {
        const match = await client.query(
          `UPDATE public.shot_previews SET created_at = $5, sha256 = $6, ordinal = $7
            WHERE project_id = $1 AND id = $2 AND shot_id = $3 AND revision = $4
              AND encode(sha256(content), 'hex') = $6`,
          [row.id, preview.id, preview.shotId, preview.revision, preview.createdAt, preview.sha256, index + 1],
        )
        if (!match.rowCount) throw new Error(`历史镜头预览校验失败，项目 ${row.id}，预览 ${preview.id}`)
      }
    }
    last = page.rows.at(-1)!.id
  }

  await client.query(`
    ALTER TABLE public.shot_previews
      ALTER COLUMN created_at SET NOT NULL,
      ALTER COLUMN sha256 SET NOT NULL,
      ALTER COLUMN ordinal SET NOT NULL,
      ADD CONSTRAINT shot_previews_sha256_format CHECK (sha256 ~ '^[a-f0-9]{64}$'),
      ADD CONSTRAINT shot_previews_ordinal_positive CHECK (ordinal > 0),
      ADD CONSTRAINT shot_previews_project_ordinal UNIQUE (project_id, ordinal);
    ALTER TABLE public.projects
      ADD CONSTRAINT projects_domain_fk FOREIGN KEY (id) REFERENCES manju_domain.projects(id)
      DEFERRABLE INITIALLY DEFERRED;
    CREATE FUNCTION public.protect_legacy_project_data() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project data is now managed by the relational model';
    END;
    $$;
    CREATE TRIGGER project_data_read_only BEFORE UPDATE OF data ON public.projects
      FOR EACH ROW WHEN (OLD.data IS DISTINCT FROM NEW.data) EXECUTE FUNCTION public.protect_legacy_project_data();
  `)
}
