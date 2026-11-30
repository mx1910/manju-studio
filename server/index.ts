import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { startAgnesGenerationJobs } from './agnes-generation-jobs.ts'
import { agnesMediaRouter } from './agnes-media.ts'
import { startAssetImageWorker } from './asset-image-worker.ts'
import { authRouter, requireUser } from './auth.ts'
import { migrate, pool } from './db.ts'
import { desktopModelSettingsEnabled, desktopModelSettingsRouter } from './desktop-model-settings.ts'
import { startGenerationRecovery } from './generation-worker.ts'
import { handleError, sameOrigin } from './http.ts'
import { startLocalGenerationJobs } from './local-generation-jobs.ts'
import { enqueueExistingImages } from './media.ts'
import { mediaStorage } from './media-storage.ts'
import { startMediaTransfers } from './media-transfer.ts'
import { projectRouter } from './projects.ts'
import { seriesRouter } from './series.ts'
import { textModelId, textProvider } from './text-model.ts'

const app = express()
const host = process.env.MANJU_HOST || '127.0.0.1'
const port = Number(process.env.MANJU_PORT || 5173)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MANJU_PORT 必须是有效端口。')
const development = process.argv.includes('--dev')
if (development && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('Vite 开发模式仅监听本机回环地址。')
}

app.disable('x-powered-by')
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  res.set('X-Content-Type-Options', 'nosniff')
  next()
})
app.use('/api', sameOrigin, express.json({ limit: '512kb' }))
app.get('/api/health', async (_req, res) => {
  await pool.query('SELECT 1')
  res.json({ status: 'ok' })
})
app.use('/api/auth', authRouter)
app.get('/api/config', requireUser, (_req, res) => {
  res.json({ textProvider, ...(textModelId ? { textModel: textModelId } : {}), ...(desktopModelSettingsEnabled ? { desktopModelSettings: true } : {}) })
})
if (desktopModelSettingsEnabled) app.use('/api/desktop-settings/models', requireUser, desktopModelSettingsRouter)
app.use('/api/provider-media/agnes', agnesMediaRouter)
app.use('/api/projects', requireUser, projectRouter)
app.use('/api/series', requireUser, seriesRouter)
app.use('/api', (_req, res) => { res.status(404).json({ error: '接口不存在。' }) })
app.use(handleError)

if (development) {
  const { createServer } = await import('vite')
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'spa' })
  app.use(vite.middlewares)
} else {
  const dist = fileURLToPath(new URL('../dist/', import.meta.url))
  if (!existsSync(`${dist}index.html`)) throw new Error('缺少前端构建，请先运行 npm run build。')
  app.use(express.static(dist, { dotfiles: 'deny' }))
}

await migrate()
await enqueueExistingImages()
const stopTransfers = mediaStorage ? startMediaTransfers(mediaStorage) : null
const stopLocalGeneration = startLocalGenerationJobs()
const stopAgnesGeneration = startAgnesGenerationJobs()
const stopAssetImages = startAssetImageWorker()
const stopGenerationRecovery = startGenerationRecovery(Boolean(stopAgnesGeneration))
const server = app.listen(port, host)
server.once('listening', () => console.log(`片场工作台已启动 http://${host}:${port}`))
let stopping = false
const desktopControl = process.env.MANJU_DESKTOP_CONTROL === '1'

function shutdown() {
  if (stopping) return
  stopping = true
  if (desktopControl) process.stdin.pause()
  server.close(async () => {
    try {
      await Promise.all([stopLocalGeneration(), stopAgnesGeneration?.(), stopAssetImages(), stopGenerationRecovery(), stopTransfers?.()])
    } finally {
      mediaStorage?.close()
      await pool.end()
    }
  })
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, shutdown)
}
if (desktopControl) {
  process.stdin.once('end', shutdown)
  process.stdin.once('error', shutdown)
  process.stdin.resume()
}
