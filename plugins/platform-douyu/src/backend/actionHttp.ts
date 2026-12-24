/** Small shared bounds for Douyu gift HTTP actions. Never expose an upstream error. */
export const MAX_RESPONSE_BYTES = 65_536
export const MAX_LARGE_RESPONSE_BYTES = 512 * 1_024
export const MAX_TIMEOUT_MS = 15_000

export const cancelled = () => new DOMException('Douyu action cancelled.', 'AbortError')
export const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null

/** Also bounds providers and requests that do not themselves observe abort. */
export function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(cancelled())
    }
    if (signal.aborted) {
      void operation.catch(() => {})
      reject(cancelled())
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) reject(cancelled())
        else resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

export function cancelBody(response: Response): void {
  void response.body?.cancel().catch(() => {})
}
