import { randomUUID } from 'node:crypto'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join, parse, resolve } from 'node:path'
import { Router } from 'express'
import { z } from 'zod'
import { maxGenerationUnits } from '../shared/domain.ts'
import type { DesktopModelSettings, User } from '../shared/domain.ts'
import { agnesConfig } from './agnes.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { textProvider } from './text-model.ts'

const settingNames = {
  textKey: 'DEEPSEEK_API_KEY',
  textKeyFile: 'DEEPSEEK_API_KEY_FILE',
  textModel: 'DEEPSEEK_MODEL',
  agnesKey: 'MANJU_AGNES_API_KEY',
  agnesKeyFile: 'MANJU_AGNES_API_KEY_FILE',
  imageUnits: 'MANJU_AGNES_IMAGE_UNITS',
  videoFlashUnits: 'MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND',
  videoUnits: 'MANJU_AGNES_VIDEO_UNITS_PER_SECOND',
} as const
type SettingName = typeof settingNames[keyof typeof settingNames]
type Settings = Partial<Record<SettingName, string>>
const allowedNames = new Set<string>(Object.values(settingNames))
const fileKeys = new Set<SettingName>([settingNames.textKeyFile, settingNames.agnesKeyFile])
const unitKeys = [settingNames.imageUnits, settingNames.videoFlashUnits, settingNames.videoUnits] as const
const maxSettingsBytes = 65_536

const key = z.string().trim().min(1).max(1024).regex(/^[\x21-\x7e]+$/u).nullable()
const textModel = z.enum(['deepseek-flash', 'deepseek-v4-pro'])
const units = z.number().int().min(1).max(maxGenerationUnits).nullable()
const patchInput = z.strictObject({
  text: z.strictObject({ key: key.optional(), model: textModel.optional() }).optional(),
  agnes: z.strictObject({
    key: key.optional(), imageUnits: units.optional(), videoFlashUnits: units.optional(), videoUnits: units.optional(),
  }).optional(),
})
const allowanceInput = z.strictObject({ units: z.number().int().min(1).max(100_000) })
const configuredDirectory = process.env.MANJU_DESKTOP_SETTINGS_DIR?.trim()
const settingsDirectory = process.env.MANJU_DESKTOP_CONTROL === '1' && process.env.MANJU_HOST === '127.0.0.1'
  && configuredDirectory && isAbsolute(configuredDirectory)
  && (process.platform !== 'win32' || /^[a-z]:[\\/]$/iu.test(parse(configuredDirectory).root))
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

function state(directory: string, settings: Settings, availableUnits: string): DesktopModelSettings {
  const model = textModel.safeParse(settings[settingNames.textModel]?.trim())
  return {
    text: {
      keyConfigured: Boolean(settings[settingNames.textKey]?.trim() || settings[settingNames.textKeyFile]?.trim()),
      active: textProvider === 'deepseek',
      model: model.success ? model.data : 'deepseek-flash',
    },
    agnes: {
      keyConfigured: Boolean(settings[settingNames.agnesKey]?.trim() || settings[settingNames.agnesKeyFile]?.trim()),
      active: Boolean(agnesConfig && (agnesConfig.imageUnits || agnesConfig.videoFlashUnitsPerSecond || agnesConfig.videoUnitsPerSecond)),
      imageUnits: readUnits(settings[settingNames.imageUnits]),
      videoFlashUnits: readUnits(settings[settingNames.videoFlashUnits]),
      videoUnits: readUnits(settings[settingNames.videoUnits]),
    },
    availableUnits,
    restartRequired: Object.values(settingNames).some((name) =>
      normalizedValue(directory, name, settings) !== normalizedValue(directory, name, startupSettings)),
  }
}

function applyPatch(current: Settings, patch: z.infer<typeof patchInput>): Settings {
  const next = { ...current }
  if (patch.text?.key !== undefined) {
    delete next[settingNames.textKeyFile]
    if (patch.text.key === null) delete next[settingNames.textKey]
    else next[settingNames.textKey] = patch.text.key
  }
  if (patch.text?.model !== undefined) next[settingNames.textModel] = patch.text.model
  if (patch.agnes?.key !== undefined) {
    delete next[settingNames.agnesKeyFile]
    if (patch.agnes.key === null) delete next[settingNames.agnesKey]
    else next[settingNames.agnesKey] = patch.agnes.key
  }
  for (const field of ['imageUnits', 'videoFlashUnits', 'videoUnits'] as const) {
    const value = patch.agnes?.[field]
    if (value === null) delete next[settingNames[field]]
    else if (value !== undefined) next[settingNames[field]] = String(value)
  }
  if (next[settingNames.agnesKey]?.trim() || next[settingNames.agnesKeyFile]?.trim()) {
    if (unitKeys.some((name) => next[name]?.trim() && readUnits(next[name]) === null)) {
      throw new HttpError(422, '请检查 Agnes 的生成额度设置。')
    }
  }
  return next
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

desktopModelSettingsRouter.patch('/', async (req, res) => {
  const directory = requireDirectory()
  const input = patchInput.parse(req.body)
  const { id } = res.locals.user as User
  const result = pendingPatch.then(async () => {
    const [current, allowance] = await Promise.all([readSettings(directory), availableAllowance(id)])
    const next = applyPatch(current, input)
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
