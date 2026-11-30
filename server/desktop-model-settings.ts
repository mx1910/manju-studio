import { randomUUID } from 'node:crypto'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Router } from 'express'
import { z } from 'zod'
import { maxGenerationUnits } from '../shared/domain.ts'
import type { DesktopModelDiscovery, DesktopModelKind, DesktopModelSettings, DesktopModelSettingsPatch, User } from '../shared/domain.ts'
import { normalizeModelKeyInput } from '../shared/model-address.ts'
import { imageModelActive, videoModelActive } from './agnes.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { desktopModelEnvironmentEnabled, fetchModelCatalog, isModelIdentifier, isOfficialAgnesBaseUrl, ModelCatalogUnavailable, normalizeModelBaseUrl } from './model-endpoint.ts'
import { textModelActive } from './text-model.ts'

const settingNames = {
  textKey: 'DEEPSEEK_API_KEY',
  textKeyFile: 'DEEPSEEK_API_KEY_FILE',
  textModel: 'DEEPSEEK_MODEL',
  agnesKey: 'MANJU_AGNES_API_KEY',
  agnesKeyFile: 'MANJU_AGNES_API_KEY_FILE',
  imageUnits: 'MANJU_AGNES_IMAGE_UNITS',
  videoFlashUnits: 'MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND',
  videoUnits: 'MANJU_AGNES_VIDEO_UNITS_PER_SECOND',
  textBaseUrl: 'MANJU_TEXT_BASE_URL',
  textSlotKey: 'MANJU_TEXT_KEY',
  textSlotModel: 'MANJU_TEXT_MODEL',
  imageBaseUrl: 'MANJU_IMAGE_BASE_URL',
  imageSlotKey: 'MANJU_IMAGE_KEY',
  imageSlotModel: 'MANJU_IMAGE_MODEL',
  videoBaseUrl: 'MANJU_VIDEO_BASE_URL',
  videoSlotKey: 'MANJU_VIDEO_KEY',
  videoSlotModel: 'MANJU_VIDEO_MODEL',
} as const
type SettingName = typeof settingNames[keyof typeof settingNames]
type Settings = Partial<Record<SettingName, string>>
const allowedNames = new Set<string>(Object.values(settingNames))
const fileKeys = new Set<SettingName>([settingNames.textKeyFile, settingNames.agnesKeyFile])
const modelKinds = ['text', 'image', 'video'] as const
const slotNames = {
  text: { baseUrl: settingNames.textBaseUrl, key: settingNames.textSlotKey, model: settingNames.textSlotModel },
  image: { baseUrl: settingNames.imageBaseUrl, key: settingNames.imageSlotKey, model: settingNames.imageSlotModel },
  video: { baseUrl: settingNames.videoBaseUrl, key: settingNames.videoSlotKey, model: settingNames.videoSlotModel },
}
const deepSeekBaseUrl = 'https://api.deepseek.com'
const agnesBaseUrl = 'https://apihub.agnes-ai.com/v1'
const agnesCatalog = {
  text: [{ id: 'agnes-2.5-flash', label: 'Agnes 2.5 Flash' }],
  image: [{ id: 'agnes-image-2.5-flash', label: 'Agnes Image 2.5 Flash' }],
  video: [
    { id: 'agnes-video-2.5-flash', label: 'Agnes Video 2.5 Flash' },
    { id: 'agnes-video-2.5', label: 'Agnes Video 2.5' },
  ],
}
const kindNames = { text: '文本', image: '图片', video: '视频' }
const maxSettingsBytes = 65_536

const key = z.string().max(1032).transform(normalizeModelKeyInput).pipe(z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/u))
const baseUrlInput = z.string().trim().max(2048).transform((value, context) => {
  const baseUrl = normalizeModelBaseUrl(value)
  if (baseUrl) return baseUrl
  context.addIssue({ code: 'custom', message: '模型服务地址无效。' })
  return z.NEVER
})
const modelInput = z.string().trim().refine(value => value === '' || isModelIdentifier(value))
const slotInput = z.strictObject({ baseUrl: baseUrlInput.optional(), key: key.nullable().optional(), model: modelInput.optional() })
const patchInput = z.strictObject({ text: slotInput.optional(), image: slotInput.optional(), video: slotInput.optional() })
const discoveryInput = z.strictObject({ kind: z.enum(modelKinds), baseUrl: baseUrlInput, key: key.optional() })
const allowanceInput = z.strictObject({ units: z.number().int().min(1).max(100_000) })
const configuredDirectory = process.env.MANJU_DESKTOP_SETTINGS_DIR?.trim()
const settingsDirectory = desktopModelEnvironmentEnabled && configuredDirectory
  ? resolve(configuredDirectory) : undefined
const expectedHost = `127.0.0.1:${Number(process.env.MANJU_PORT || 5173)}`
const startupSettings = Object.fromEntries(Object.values(settingNames).map((name) => [name, process.env[name]])) as Settings

export const desktopModelSettingsEnabled = settingsDirectory !== undefined
export const desktopModelSettingsRouter = Router()

desktopModelSettingsRouter.use((req, _res, next) => {
  const origin = req.get('origin')
  if (!settingsDirectory || req.socket.remoteAddress !== '127.0.0.1' || req.socket.localAddress !== '127.0.0.1'
    || req.get('host') !== expectedHost || (origin !== undefined && origin !== `http://${expectedHost}`)) {
    throw new HttpError(404, '接口不存在。')
  }
  next()
})

function parseSettings(contents: string): Settings {
  const settings: Settings = {}
  for (const rawLine of contents.split(/\r\n|\r|\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const delimiter = line.indexOf('=')
    const name = line.slice(0, delimiter).trim().toUpperCase() as SettingName
    if (delimiter < 1 || !allowedNames.has(name) || Object.hasOwn(settings, name)) {
      throw new HttpError(422, '本机模型设置格式有误。')
    }
    const value = line.slice(delimiter + 1).trim()
    const quote = value[0]
    const unquoted = value.length >= 2 && (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value
    if (unquoted.includes('\0')) throw new HttpError(422, '本机模型设置格式有误。')
    settings[name] = unquoted
  }
  return settings
}

function decodeSettings(bytes: Buffer) {
  const prefix = bytes.subarray(0, 4).toString('hex')
  if (prefix === 'fffe0000' || prefix === '0000feff') {
    if (bytes.length % 4 !== 0) throw new HttpError(422, '本机模型设置文件的编码有误。')
    const characters: string[] = []
    for (let offset = 4; offset < bytes.length; offset += 4) {
      const point = prefix === 'fffe0000' ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset)
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw new HttpError(422, '本机模型设置文件的编码有误。')
      characters.push(String.fromCodePoint(point))
    }
    return characters.join('')
  }
  const encoding = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be' : 'utf-8'
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes) }
  catch { throw new HttpError(422, '本机模型设置文件的编码有误。') }
}

async function readSettings(directory: string): Promise<Settings> {
  const path = join(directory, 'studio.env')
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > maxSettingsBytes) throw new HttpError(422, '本机模型设置文件不可读取或过大。')
    const handle = await open(path, 'r')
    try {
      const bytes = Buffer.alloc(maxSettingsBytes + 1)
      let size = 0
      while (size < bytes.length) {
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size)
        if (!bytesRead) break
        size += bytesRead
      }
      if (size > maxSettingsBytes) throw new HttpError(422, '本机模型设置文件过大。')
      return parseSettings(decodeSettings(bytes.subarray(0, size)))
    } finally { await handle.close() }
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') return {}
    throw new HttpError(500, '暂时无法读取本机模型设置。')
  }
}

async function saveSettings(directory: string, settings: Settings) {
  const lines = Object.values(settingNames).flatMap((name) => {
    const value = settings[name]
    return value === undefined ? [] : [`${name}="${value}"`]
  })
  const contents = lines.length ? `${lines.join('\n')}\n` : ''
  if (Buffer.byteLength(contents) > maxSettingsBytes) throw new HttpError(422, '本机模型设置文件过大。')
  const temporary = join(directory, `.studio.env.${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(contents, 'utf-8')
      await handle.sync()
    } finally { await handle.close() }
    await rename(temporary, join(directory, 'studio.env'))
  } catch {
    throw new HttpError(500, '暂时无法保存本机模型设置。')
  } finally { await unlink(temporary).catch(() => undefined) }
}

function readUnits(value: string | undefined): number | null {
  const normalized = value?.trim()
  if (!normalized || !/^[1-9]\d*$/u.test(normalized)) return null
  const amount = Number(normalized)
  return Number.isSafeInteger(amount) && amount <= maxGenerationUnits ? amount : null
}

function normalizedValue(directory: string, name: SettingName, settings: Settings) {
  const value = settings[name]?.trim() || undefined
  if (value && fileKeys.has(name)) return resolve(directory, value)
  if (name === settingNames.textModel) return value ?? 'deepseek-flash'
  return value
}

function hasExplicitSlot(settings: Settings, kind: DesktopModelKind) {
  return Object.values(slotNames[kind]).some(name => settings[name] !== undefined)
}

function effectiveSlot(settings: Settings, kind: DesktopModelKind) {
  if (hasExplicitSlot(settings, kind)) {
    const names = slotNames[kind]
    const model = settings[names.model]?.trim() ?? ''
    return {
      baseUrl: normalizeModelBaseUrl(settings[names.baseUrl] ?? '') ?? '',
      key: settings[names.key]?.trim() || undefined,
      keyFile: undefined,
      model: isModelIdentifier(model) ? model : '',
    }
  }
  if (kind === 'text') {
    const model = settings[settingNames.textModel]?.trim() || 'deepseek-flash'
    return {
      baseUrl: deepSeekBaseUrl, model: isModelIdentifier(model) ? model : 'deepseek-flash',
      key: settings[settingNames.textKey]?.trim() || undefined,
      keyFile: settings[settingNames.textKeyFile]?.trim() || undefined,
    }
  }
  return {
    baseUrl: agnesBaseUrl,
    model: kind === 'image' ? agnesCatalog.image[0].id
      : readUnits(settings[settingNames.videoUnits]) ? agnesCatalog.video[1].id : agnesCatalog.video[0].id,
    key: settings[settingNames.agnesKey]?.trim() || undefined,
    keyFile: settings[settingNames.agnesKeyFile]?.trim() || undefined,
  }
}

async function readSlotKey(directory: string, slot: ReturnType<typeof effectiveSlot>) {
  if (!slot.keyFile) {
    if (!slot.key) return
    const parsed = key.safeParse(slot.key)
    if (!parsed.success) throw new HttpError(422, '本机模型密钥格式有误，请重新填写。')
    return parsed.data
  }
  if (slot.key) throw new HttpError(422, '本机模型密钥存在重复配置，请重新填写。')
  try {
    const handle = await open(resolve(directory, slot.keyFile), 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 4096) throw new Error('Invalid secret file')
      const bytes = Buffer.alloc(4097)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      if (bytesRead > 4096) throw new Error('Secret file grew')
      return key.parse(decodeSettings(bytes.subarray(0, bytesRead)).replace(/^\uFEFF/u, ''))
    } finally { await handle.close() }
  } catch {
    throw new HttpError(422, '无法读取之前保存的 API Key，请重新填写。')
  }
}

function sameOrigin(left: string, right: string) {
  const origin = URL.parse(left)?.origin
  return origin !== undefined && origin === URL.parse(right)?.origin
}

function state(directory: string, settings: Settings, availableUnits: string): DesktopModelSettings {
  function slotState(kind: DesktopModelKind, running: boolean) {
    const saved = effectiveSlot(settings, kind)
    const startup = effectiveSlot(startupSettings, kind)
    const keyFile = (value: string | undefined) => value ? resolve(directory, value) : undefined
    const active = running && saved.baseUrl === startup.baseUrl && saved.model === startup.model
      && saved.key === startup.key && keyFile(saved.keyFile) === keyFile(startup.keyFile)
    return { baseUrl: saved.baseUrl, model: saved.model, keyConfigured: Boolean(saved.key || saved.keyFile), active }
  }
  return {
    text: slotState('text', textModelActive),
    image: slotState('image', imageModelActive),
    video: slotState('video', videoModelActive),
    availableUnits,
    restartRequired: Object.values(settingNames).some((name) =>
      normalizedValue(directory, name, settings) !== normalizedValue(directory, name, startupSettings)),
  }
}

async function applyPatch(directory: string, current: Settings, patch: DesktopModelSettingsPatch): Promise<Settings> {
  const next = { ...current }
  for (const kind of modelKinds) {
    const changes = patch[kind]
    if (!changes || Object.keys(changes).length === 0) continue
    const previous = effectiveSlot(current, kind)
    const baseUrl = changes.baseUrl ?? previous.baseUrl
    if (!baseUrl) throw new HttpError(422, `请填写有效的${kindNames[kind]}模型 URL。`)
    if (changes.key === undefined && (previous.key || previous.keyFile) && !sameOrigin(previous.baseUrl, baseUrl)) {
      throw new HttpError(422, `更换${kindNames[kind]}模型的服务地址后，请填写该地址对应的 API Key 或清除旧密钥。`)
    }
    const model = changes.model ?? (baseUrl === previous.baseUrl ? previous.model : '')
    if (model && kind !== 'text' && isOfficialAgnesBaseUrl(baseUrl) && !agnesCatalog[kind].some(option => option.id === model)) {
      throw new HttpError(422, `请为 Agnes ${kindNames[kind]}服务选择片场支持的模型。`)
    }
    const names = slotNames[kind]
    next[names.baseUrl] = baseUrl
    next[names.model] = model
    next[names.key] = (changes.key === undefined ? await readSlotKey(directory, previous) : changes.key) ?? ''
    if (kind === 'text') {
      delete next[settingNames.textKey]
      delete next[settingNames.textKeyFile]
    } else if (hasExplicitSlot(next, 'image') && hasExplicitSlot(next, 'video')) {
      delete next[settingNames.agnesKey]
      delete next[settingNames.agnesKeyFile]
    }
  }
  return next
}

async function discoverModels(
  directory: string, { kind, baseUrl, key: suppliedKey }: z.infer<typeof discoveryInput>,
): Promise<DesktopModelDiscovery> {
  const saved = effectiveSlot(await readSettings(directory), kind)
  const credential = suppliedKey ?? (sameOrigin(saved.baseUrl, baseUrl) ? await readSlotKey(directory, saved) : undefined)
  if (!credential) throw new HttpError(422, '请填写这个服务地址对应的 API Key，再识别模型。')
  const catalog = isOfficialAgnesBaseUrl(baseUrl) ? agnesCatalog[kind] : undefined
  try {
    const result = await fetchModelCatalog(baseUrl, credential, kind)
    const compatible = catalog && kind !== 'text'
      ? result.models.filter(model => catalog.some(option => option.id === model.id)) : result.models
    // The provider's successful list is authoritative for this key. A built-in
    // list would give a misleading connection result if this key sees no models.
    return { baseUrl: result.baseUrl, models: compatible, source: 'remote' }
  } catch (error) {
    if (!catalog || !(error instanceof ModelCatalogUnavailable)) throw error
  }
  return { baseUrl, models: catalog, source: 'built-in' }
}

async function availableAllowance(userId: string) {
  const { rows: [balance] } = await pool.query<{ available: string }>(
    'SELECT available_units::text AS available FROM manju_domain.generation_budgets WHERE account_id = $1', [userId],
  )
  return balance?.available ?? '0'
}

async function grantAllowance(userId: string, amount: number) {
  return transaction(async (client) => {
    const account = await client.query('SELECT id FROM public.users WHERE id = $1 FOR KEY SHARE', [userId])
    if (!account.rowCount) throw new HttpError(401, '请先登录。')
    await client.query('INSERT INTO manju_domain.accounts (id) VALUES ($1) ON CONFLICT DO NOTHING', [userId])
    const { rows: [balance] } = await client.query<{ available: string }>(`
      INSERT INTO manju_domain.generation_budgets AS budget (account_id, available_units)
      VALUES ($1, $2::bigint)
      ON CONFLICT (account_id) DO UPDATE SET available_units = budget.available_units + EXCLUDED.available_units
      WHERE budget.available_units <= 9223372036854775807::bigint - budget.held_units - EXCLUDED.available_units
      RETURNING available_units::text AS available
    `, [userId, amount])
    if (!balance) throw new HttpError(409, '增加后会超过账户生成额度上限。')
    return balance.available
  })
}

function requireDirectory() {
  if (!settingsDirectory) throw new HttpError(404, '接口不存在。')
  return settingsDirectory
}

let pendingPatch = Promise.resolve()

desktopModelSettingsRouter.get('/', async (_req, res) => {
  const directory = requireDirectory()
  const { id } = res.locals.user as User
  const [settings, allowance] = await Promise.all([readSettings(directory), availableAllowance(id)])
  res.json(state(directory, settings, allowance))
})

desktopModelSettingsRouter.post('/discover', async (req, res) => {
  const directory = requireDirectory()
  res.json(await discoverModels(directory, discoveryInput.parse(req.body)))
})

desktopModelSettingsRouter.patch('/', async (req, res) => {
  const directory = requireDirectory()
  const input = patchInput.parse(req.body)
  const { id } = res.locals.user as User
  const result = pendingPatch.then(async () => {
    const [current, allowance] = await Promise.all([readSettings(directory), availableAllowance(id)])
    const next = await applyPatch(directory, current, input)
    const response = state(directory, next, allowance)
    if (Object.values(settingNames).some((name) => next[name] !== current[name])) await saveSettings(directory, next)
    return response
  })
  pendingPatch = result.then(() => undefined, () => undefined)
  res.json(await result)
})

desktopModelSettingsRouter.post('/allowance', async (req, res) => {
  const directory = requireDirectory()
  const { units: amount } = allowanceInput.parse(req.body)
  const { id } = res.locals.user as User
  const settings = await readSettings(directory)
  const response = state(directory, settings, '0')
  response.availableUnits = await grantAllowance(id, amount)
  res.json(response)
})
