import type { ErrorRequestHandler, RequestHandler } from 'express'
import { ZodError } from 'zod'

const configuredOrigin = process.env.MANJU_PUBLIC_ORIGIN?.trim()
export const publicOrigin = configuredOrigin ? URL.parse(configuredOrigin) : null
if (configuredOrigin && (!publicOrigin || publicOrigin.protocol !== 'https:' || publicOrigin.href !== `${publicOrigin.origin}/`)) {
  throw new Error('MANJU_PUBLIC_ORIGIN 必须是站点的 HTTPS 源地址。')
}

export class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const sameOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin')
  const allowed = publicOrigin?.origin ?? `${req.protocol}://${req.get('host')}`
  if (req.method !== 'GET' && req.method !== 'HEAD' && origin && origin !== allowed) {
    return next(new HttpError(403, '请求来源无效。'))
  }
  next()
}

export const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error)
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message })
  if (error instanceof ZodError) return res.status(400).json({ error: '请检查输入的内容和长度。' })
  if (error instanceof Error && 'status' in error) {
    if (error.status === 413) return res.status(413).json({ error: '提交内容超过大小限制。' })
    if (error.status === 415) return res.status(415).json({ error: '不支持所提交的文件或内容编码。' })
    if (error.status === 400) return res.status(400).json({ error: '请求内容无法读取。' })
  }
  console.error('API 请求失败', error instanceof Error ? error.name : 'unknown')
  return res.status(500).json({ error: '系统暂时无法完成操作，请稍后重试。' })
}
