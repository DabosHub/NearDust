/** Error raised for non-2xx responses. Network and timeout failures surface as native `Error`s. */
export class HttpRequestError extends Error {
  readonly status: number
  /** Parsed response body when the server sent JSON. */
  readonly body: unknown

  constructor(message: string, status: number, body: unknown = null) {
    super(message)
    this.name = 'HttpRequestError'
    this.status = status
    this.body = body
  }
}

interface FetchJsonInit extends Omit<RequestInit, 'signal'> {
  timeoutMs?: number
  signal?: AbortSignal
}

function detailFrom(body: unknown): string | null {
  const message = (body as { message?: unknown } | null)?.message
  return typeof message === 'string' && message.trim() ? message.trim() : null
}

/** `fetch` wrapper with a timeout that returns parsed JSON and throws `HttpRequestError` on non-2xx responses. */
export async function fetchJson<T>(url: string, init: FetchJsonInit = {}): Promise<T> {
  const { timeoutMs = 15_000, signal, ...rest } = init
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort)

  try {
    const response = await fetch(url, { ...rest, signal: controller.signal })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (!response.ok) {
      throw new HttpRequestError(detailFrom(body) ?? `Request failed with status ${response.status}`, response.status, body)
    }
    return body as T
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

/** Returns `true` when the error came from an aborted or timed-out request. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
