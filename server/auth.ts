import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import type { Request, RequestHandler, Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { User } from '../shared/domain.ts'
import { recordSecurityEvent } from './audit.ts'
import { pool, transaction } from './db.ts'
import { HttpError, publicOrigin } from './http.ts'

const cookieName = 'manju_session'
const maxAge = 7 * 24 * 60 * 60 * 1000
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
const randomSalt = () => randomBytes(16).toString('hex')
const dummySalt = randomSalt()
const passwordParameters = {
  'scrypt-v1': { N: 16_384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 },
  'scrypt-v2': { N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
}
const currentScheme = 'scrypt-v2' as const
type PasswordScheme = keyof typeof passwordParameters

const email = z.email().max(254).transform((value) => value.toLowerCase())
const loginInput = z.object({ email, password: z.string().min(1).max(128) })
const registerInput = loginInput.extend({
  displayName: z.string().trim().min(1).max(50),
  password: z.string().min(8).max(128),
})
interface UserRecord extends User { password_salt: string; password_hash: string; password_scheme: PasswordScheme }

function deriveKey(password: string, salt: string, scheme: PasswordScheme): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, passwordParameters[scheme], (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

function readSession(req: Request) {
  const match = req.get('cookie')?.match(/(?:^|;\s*)manju_session=([0-9a-f]{64})(?:;|$)/)
  return match ? hashToken(match[1]) : undefined
}

function cookieOptions(req: Request) {
  return { httpOnly: true, sameSite: 'strict' as const, secure: Boolean(publicOrigin) || req.secure, path: '/' }
}

async function lookupSession(req: Request) {
  const previousHash = readSession(req)
  if (!previousHash) return null
  const result = await pool.query<User>(
    `SELECT u.id, u.email, u.display_name AS "displayName"
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [previousHash],
  )
  return result.rows[0] ?? null
}

async function createSession(client: PoolClient, req: Request, userId: string) {
  const token = randomBytes(32).toString('hex')
  const previousHash = readSession(req)
  await client.query('DELETE FROM sessions WHERE expires_at <= now()')
  if (previousHash) await client.query('DELETE FROM sessions WHERE token_hash = $1', [previousHash])
  await client.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [
    hashToken(token), userId, new Date(Date.now() + maxAge),
  ])
  return token
}

function saveCookie(req: Request, res: Response, token: string) {
  res.cookie(cookieName, token, { ...cookieOptions(req), maxAge })
}

export const requireUser: RequestHandler = async (req, res, next) => {
  const user = await lookupSession(req)
  if (!user) throw new HttpError(401, '请先登录。')
  res.locals.user = user
  next()
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => { res.status(429).json({ error: '尝试次数过多，请稍后再试。' }) },
})

export const authRouter = Router()

authRouter.get('/session', async (req, res) => {
  res.json({ user: await lookupSession(req) })
})

authRouter.patch('/profile', requireUser, async (req, res) => {
  const { id } = res.locals.user as User
  const { displayName } = z.strictObject({
    displayName: z.string().trim().min(1).max(50).refine(value => !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value)),
  }).parse(req.body)
  const { rows: [user] } = await pool.query<User>(
    'UPDATE public.users SET display_name = $2 WHERE id = $1 RETURNING id, email, display_name AS "displayName"',
    [id, displayName],
  )
  if (!user) throw new HttpError(401, '请先登录。')
  res.json({ user })
})

authRouter.post('/register', authLimiter, async (req, res) => {
  const input = registerInput.parse(req.body)
  const user = { id: randomUUID(), email: input.email, displayName: input.displayName }
  const salt = randomSalt()
  const passwordHash = (await deriveKey(input.password, salt, currentScheme)).toString('hex')
  const token = await transaction(async (client) => {
    const result = await client.query(
      `INSERT INTO users (id, email, display_name, password_salt, password_hash, password_scheme)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (email) DO NOTHING`,
      [user.id, user.email, user.displayName, salt, passwordHash, currentScheme],
    )
    if (!result.rowCount) throw new HttpError(409, '此邮箱已注册，请直接登录。')
    await recordSecurityEvent(client, { action: 'auth.registered', accountId: user.id })
    return createSession(client, req, user.id)
  })
  saveCookie(req, res, token)
  res.status(201).json({ user })
})

authRouter.post('/login', authLimiter, async (req, res) => {
  const input = loginInput.parse(req.body)
  const result = await pool.query<UserRecord>(
    'SELECT id, email, display_name AS "displayName", password_salt, password_hash, password_scheme FROM users WHERE email = $1',
    [input.email],
  )
  const user = result.rows[0]
  const inputHash = await deriveKey(input.password, user?.password_salt ?? dummySalt, user?.password_scheme ?? currentScheme)
  const savedHash = user ? Buffer.from(user.password_hash, 'hex') : null
  if (!user || savedHash?.length !== inputHash.length || !timingSafeEqual(inputHash, savedHash)) {
    await recordSecurityEvent(pool, { action: 'auth.login_failed' })
    throw new HttpError(401, '邮箱或密码有误。')
  }
  const upgradedSalt = user.password_scheme !== currentScheme ? randomSalt() : undefined
  const upgradedHash = upgradedSalt ? await deriveKey(input.password, upgradedSalt, currentScheme) : undefined
  const token = await transaction(async (client) => {
    if (upgradedHash) {
      await client.query(
        `UPDATE users SET password_salt = $2, password_hash = $3, password_scheme = $4
          WHERE id = $1 AND password_hash = $5 AND password_scheme = $6`,
        [user.id, upgradedSalt, upgradedHash.toString('hex'), currentScheme, user.password_hash, user.password_scheme],
      )
    }
    await recordSecurityEvent(client, { action: 'auth.login_succeeded', accountId: user.id })
    return createSession(client, req, user.id)
  })
  saveCookie(req, res, token)
  res.json({ user: { id: user.id, email: user.email, displayName: user.displayName } })
})

authRouter.post('/logout', async (req, res) => {
  const tokenHash = readSession(req)
  if (tokenHash) {
    await transaction(async (client) => {
      const { rows: [session] } = await client.query<{ user_id: string }>(
        'DELETE FROM sessions WHERE token_hash = $1 RETURNING user_id', [tokenHash],
      )
      if (session) await recordSecurityEvent(client, { action: 'auth.logged_out', accountId: session.user_id })
    })
  }
  res.clearCookie(cookieName, cookieOptions(req))
  res.status(204).end()
})
