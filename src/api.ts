export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, options)
  if (response.status === 204) return undefined as T
  if (!response.ok) {
    const detail: { error?: string } | null = await response.json().catch(() => null)
    throw new ApiError(response.status, detail?.error || '暂时无法完成请求。')
  }
  return await response.json() as T
}

export function json(method: 'POST' | 'PATCH', data: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
}
