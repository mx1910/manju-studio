import { createHash } from 'node:crypto'
import { addAbortSignal, Readable } from 'node:stream'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { S3ClientConfig } from '@aws-sdk/client-s3'
import { readServerSecret } from './secrets.ts'

function value(name: string): string {
  const configured = process.env[name]
  if (!configured?.trim()) throw new Error(`缺少 ${name}，当前配置使用 S3 私有媒体存储。`)
  return configured
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

export function storageStatus(error: unknown): number | undefined {
  const response = error as { $metadata?: { httpStatusCode?: number } } | null
  return response?.$metadata?.httpStatusCode
}

function configureStorage() {
  const backend = process.env.MANJU_MEDIA_STORAGE?.trim() || 'postgres'
  if (backend === 'postgres') return null
  if (backend !== 's3') throw new Error('MANJU_MEDIA_STORAGE 必须为 postgres 或 s3。')

  const endpoint = URL.parse(value('MANJU_S3_ENDPOINT'))
  const localHttp = endpoint?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
  if (!endpoint || (endpoint.protocol !== 'https:' && !localHttp)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('MANJU_S3_ENDPOINT 必须使用 HTTPS。回环测试地址可以使用 HTTP。')
  }
  const bucket = value('MANJU_S3_BUCKET').trim()
  const region = value('MANJU_S3_REGION').trim()
  const accessKeyId = readServerSecret('MANJU_S3_ACCESS_KEY_ID')
  const secretAccessKey = readServerSecret('MANJU_S3_SECRET_ACCESS_KEY')
  if (!accessKeyId || !secretAccessKey) throw new Error('当前 S3 配置缺少服务端身份凭据。')
  const config: S3ClientConfig = {
    endpoint: endpoint.href,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  }
  const reader = new S3Client({ ...config, maxAttempts: 2 })
  const writer = new S3Client({ ...config, maxAttempts: 1 })
  const targetId = sha256(JSON.stringify([endpoint.href, bucket, region]))

  async function get(key: string, size: number, digest: string): Promise<Buffer> {
    const signal = AbortSignal.timeout(3000)
    const object = await reader.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: signal,
    })
    const body = object.Body
    if (!body || object.ContentLength !== size) {
      if (body && 'destroy' in body && typeof body.destroy === 'function') body.destroy()
      throw new Error('S3 媒体大小与登记值不一致。')
    }
    if (body instanceof Readable) addAbortSignal(signal, body)
    const bytes = Buffer.from(await body.transformToByteArray())
    if (bytes.length !== size || sha256(bytes) !== digest) throw new Error('S3 媒体哈希与登记值不一致。')
    return bytes
  }

  async function put(key: string, content: Buffer, mime: string, digest: string) {
    if (sha256(content) !== digest) throw new Error('待上传媒体与登记值不一致。')
    try {
      await writer.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: content,
        ContentType: mime,
        ContentLength: content.length,
        IfNoneMatch: '*',
        Metadata: { sha256: digest },
      }), { abortSignal: AbortSignal.timeout(8000) })
    } catch (error) {
      const status = storageStatus(error)
      if (status !== undefined && status !== 412) throw error
      // Some compatible servers close a duplicate PUT before the status reaches the client.
      // A replay is complete only if the existing object contains the expected bytes.
      try {
        await get(key, content.length, digest)
      } catch {
        throw error
      }
    }
  }

  return { targetId, put, get, close: () => { reader.destroy(); writer.destroy() } }
}

export const mediaStorage = configureStorage()
