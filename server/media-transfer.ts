import { transaction } from './db.ts'

const POLL_MS = 1_000
const MAX_RETRY_MS = 60_000

interface MediaTransferStorage {
  readonly targetId: string
  put(key: string, content: Buffer, mime: string, sha256: string): Promise<void>
}

interface PendingTransfer {
  project_id: string
  media_id: string
  object_key: string
  attempts: number
  mime: string
  content: Buffer
  sha256: string
}

async function deliverNext(storage: MediaTransferStorage): Promise<'empty' | 'stored' | 'retry'> {
  return transaction(async (client) => {
    await client.query("SET LOCAL statement_timeout = '5s'")
    const { rows: [item] } = await client.query<PendingTransfer>(`
      SELECT transfer.project_id, transfer.media_id, transfer.object_key, transfer.attempts,
             bytes.mime, bytes.content, metadata.sha256
      FROM public.project_media_transfers transfer
      JOIN public.project_media bytes ON bytes.project_id = transfer.project_id AND bytes.id = transfer.media_id
      JOIN manju_domain.media_files metadata ON metadata.project_id = transfer.project_id AND metadata.id = transfer.media_id
      WHERE transfer.target_id = $1 AND transfer.status = 'pending' AND transfer.next_attempt_at <= now()
      ORDER BY transfer.next_attempt_at, transfer.project_id, transfer.media_id
      LIMIT 1 FOR UPDATE OF transfer SKIP LOCKED`, [storage.targetId])
    if (!item) return 'empty'

    try {
      // The adapter bounds request time and repeated puts of the same bytes are safe.
      await storage.put(item.object_key, item.content, item.mime, item.sha256)
    } catch {
      const retryMs = Math.min(MAX_RETRY_MS, POLL_MS * (2 ** Math.min(item.attempts, 6)))
      await client.query(`
        UPDATE public.project_media_transfers
        SET attempts = attempts + 1, next_attempt_at = clock_timestamp() + ($4::integer * interval '1 millisecond')
        WHERE project_id = $1 AND media_id = $2 AND target_id = $3`, [item.project_id, item.media_id, storage.targetId, retryMs])
      return 'retry'
    }

    await client.query(`
      UPDATE public.project_media_transfers
      SET status = 'stored', attempts = attempts + 1, stored_at = clock_timestamp()
      WHERE project_id = $1 AND media_id = $2 AND target_id = $3`, [item.project_id, item.media_id, storage.targetId])
    return 'stored'
  })
}

export function startMediaTransfers(storage: MediaTransferStorage): () => Promise<void> {
  let stopping = false
  let queueWarningLogged = false
  let lastStorageWarning = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined

  async function tick() {
    let delay = POLL_MS
    try {
      const result = await deliverNext(storage)
      if (result !== 'empty') delay = 0
      if (result === 'retry' && Date.now() - lastStorageWarning >= MAX_RETRY_MS) {
        lastStorageWarning = Date.now()
        console.warn('私有媒体暂未写入对象存储，稍后重试。')
      }
      queueWarningLogged = false
    } catch {
      if (!queueWarningLogged) console.warn('项目媒体传输队列暂时不可用。')
      queueWarningLogged = true
    }
    schedule(delay)
  }

  function schedule(delay: number) {
    if (stopping) return
    timer = setTimeout(() => {
      timer = undefined
      active = tick()
    }, delay)
    timer.unref()
  }

  schedule(0)
  return async () => {
    stopping = true
    if (timer) clearTimeout(timer)
    await active
  }
}
