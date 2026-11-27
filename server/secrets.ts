import { readFileSync } from 'node:fs'

type SecretName = 'MANJU_DATABASE_URL' | 'DEEPSEEK_API_KEY' | 'MANJU_AGNES_API_KEY' | 'MANJU_S3_ACCESS_KEY_ID' | 'MANJU_S3_SECRET_ACCESS_KEY'

export function readServerSecret(name: SecretName): string | undefined {
  const direct = process.env[name]?.trim()
  const fileVariable = `${name}_FILE`
  const file = process.env[fileVariable]?.trim()
  if (!file) return direct || undefined
  if (direct) throw new Error(`${name} 和 ${fileVariable} 只能配置其中一项。`)

  let secret: string
  try {
    secret = readFileSync(file, 'utf8').trim()
  } catch {
    throw new Error(`无法读取 ${fileVariable} 指定的服务端凭据文件。`)
  }
  if (!secret) throw new Error(`${fileVariable} 指定的服务端凭据文件为空。`)
  return secret
}
