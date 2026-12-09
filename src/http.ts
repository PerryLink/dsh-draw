/**
 * The HTTP transport seam: engine calls go through one injectable
 * request function so tests can pin every wire interaction without network
 * I/O. The default implementation is Node's global `fetch` (undici) with a
 * per-call timeout fused onto the caller's cancellation signal.
 *
 * @module dsh-draw/http
 */

/** One transport request: URL, headers, optional body, and cancellation. */
export interface HttpRequest {
  /** HTTP method. */
  method: string
  /** Absolute target URL. */
  url: string
  /** Header map (values are raw secrets — never logged). */
  headers?: Readonly<Record<string, string>>
  /** Request body bytes; omitted for body-less requests. */
  body?: Uint8Array<ArrayBuffer>
  /** Caller cancellation; transport failures must observe it. */
  signal?: AbortSignal
  /**
   * Redirect handling (default `follow`). Credential-scoped downloads pass
   * `manual` so every hop can be checked before a header is attached.
   */
  redirect?: 'follow' | 'manual'
}

/** One transport response: status plus raw bytes. */
export interface HttpResponse {
  /** HTTP status code. */
  status: number
  /** Raw response body bytes. */
  body: Uint8Array
  /** Redirect target of a manual 3xx response, when the transport reports it. */
  location?: string
}

/** Machine-routable failure codes of the transport seam. */
export type HttpErrorCode = 'timeout' | 'aborted' | 'network' | 'invalid-response'

/**
 * A transport-level failure. `status` is absent for network/timeout failures;
 * `code` routes fallback and cooldown decisions.
 */
export class HttpError extends Error {
  /** Stable failure code. */
  readonly code: HttpErrorCode
  /** HTTP status when a response existed. */
  readonly status?: number
  /** @param code - stable failure code. @param message - display-safe message. @param options - optional status and cause. */
  constructor(code: HttpErrorCode, message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'HttpError'
    this.code = code
    if (options?.status !== undefined) this.status = options.status
  }
}

/** Transport face the engine and probe layers consume. */
export interface HttpTransport {
  /**
   * Perform one request and return the raw response. Never resolves with a
   * thrown engine business error; non-2xx statuses are ordinary results.
   *
   * @param request - method, URL, headers, body, and cancellation.
   * @returns status plus raw bytes.
   * @throws {@link HttpError} for timeouts, aborts, and network failures.
   */
  request(request: HttpRequest): Promise<HttpResponse>
}

/**
 * Whether two absolute URLs share an origin (scheme, host, and port). A
 * malformed candidate is never same-origin: callers use this to decide
 * whether a credential may be attached, so an unparsable URL fails closed.
 *
 * @param candidate - URL about to be requested.
 * @param baseUrl - origin the credential belongs to.
 * @returns true only when both URLs parse and their origins match.
 */
export function isSameOriginUrl(candidate: string, baseUrl: string): boolean {
  try {
    return new URL(candidate).origin === new URL(baseUrl).origin
  } catch {
    return false
  }
}

/** Maximum redirect hops one credential-scoped request follows. */
export const MAX_SCOPED_REDIRECTS = 5

/** One credential-scoped GET: a URL, the origin its headers belong to, and those headers. */
export interface ScopedRequest {
  /** Initial absolute target URL. */
  url: string
  /** Origin the credential belongs to (usually the engine `baseUrl`). */
  scopeUrl: string
  /** Headers carrying the credential; attached only while the current hop is same-origin. */
  headers?: Readonly<Record<string, string>>
  /** Caller cancellation. */
  signal?: AbortSignal
}

/**
 * Perform a GET that follows redirects manually, attaching the credential
 * headers only on hops that stay on the configured origin. Engine responses
 * commonly point at third-party CDNs, and a response-controlled URL must never
 * be able to carry the engine's API key off-origin — including through a
 * same-origin 302 that redirects elsewhere.
 *
 * @param transport - HTTP transport.
 * @param request - target, credential origin, headers, and cancellation.
 * @returns the final non-redirect response.
 * @throws {@link HttpError} when a redirect has no usable location or the chain is too long.
 */
export async function requestWithinOrigin(transport: HttpTransport, request: ScopedRequest): Promise<HttpResponse> {
  let url = request.url
  for (let hop = 0; hop <= MAX_SCOPED_REDIRECTS; hop += 1) {
    const sameOrigin = isSameOriginUrl(url, request.scopeUrl)
    const response = await transport.request({
      method: 'GET',
      url,
      ...(sameOrigin && request.headers !== undefined ? { headers: request.headers } : {}),
      redirect: 'manual',
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
    if (response.status < 300 || response.status >= 400) return response
    if (response.location === undefined || response.location === '') {
      throw new HttpError('invalid-response', `HTTP ${response.status} redirect from ${url} has no location`, { status: response.status })
    }
    try {
      url = new URL(response.location, url).toString()
    } catch (cause) {
      throw new HttpError('invalid-response', `HTTP ${response.status} redirect from ${url} has an invalid location`, { cause })
    }
  }
  throw new HttpError('network', `redirect chain exceeded ${MAX_SCOPED_REDIRECTS} hops`)
}

/**
 * Fuse a caller signal with a per-call timeout into one signal and a disposer
 * that clears the timer when the call settles.
 *
 * @param signal - caller signal, or undefined.
 * @param timeoutMs - positive timeout.
 * @returns the fused signal plus its disposer.
 */
export function fusedSignal(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  if (signal === undefined) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new HttpError('timeout', `request exceeded ${timeoutMs} ms`)), timeoutMs)
    return { signal: controller.signal, dispose: () => clearTimeout(timer) }
  }
  if (signal.aborted) return { signal, dispose: () => undefined }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new HttpError('timeout', `request exceeded ${timeoutMs} ms`)), timeoutMs)
  const forward = () => { controller.abort(signal.reason) }
  signal.addEventListener('abort', forward, { once: true })
  const dispose = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', forward)
  }
  return { signal: controller.signal, dispose }
}

/** Map an undici/fetch rejection to an {@link HttpError} by its observable identity. */
function mapFetchFailure(signal: AbortSignal, error: unknown): HttpError {
  const reason = signal.reason
  if (signal.aborted && reason instanceof HttpError) return reason
  if (signal.aborted) return new HttpError('aborted', reason instanceof Error ? reason.message : 'request aborted', { cause: error })
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new HttpError('timeout', error.message, { cause: error })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new HttpError('network', message, { cause: error })
}

/**
 * The production transport: global `fetch` (undici under Node ≥ 22) with the
 * timeout fused onto the caller signal. The response body is read to bytes;
 * oversized or unreadable bodies surface as `invalid-response`.
 *
 * @param timeoutMs - per-call timeout.
 * @param maxBytes - response byte cap (the engine's image cap plus headroom).
 * @returns a transport ready for the router.
 */
export function defaultHttpTransport(timeoutMs: number, maxBytes: number): HttpTransport {
  return {
    async request(request: HttpRequest): Promise<HttpResponse> {
      const { signal, dispose } = fusedSignal(request.signal, timeoutMs)
      try {
        let response: Response
        try {
          response = await fetch(request.url, {
            method: request.method,
            ...(request.headers === undefined ? {} : { headers: request.headers }),
            ...(request.body === undefined ? {} : { body: request.body }),
            signal,
            redirect: request.redirect ?? 'follow',
          })
        } catch (error) {
          throw mapFetchFailure(signal, error)
        }
        let body: Uint8Array
        try {
          body = new Uint8Array(await response.arrayBuffer())
        } catch (error) {
          throw new HttpError('invalid-response', `failed to read response body: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
        if (body.byteLength > maxBytes) {
          throw new HttpError('invalid-response', `response body exceeds ${maxBytes} bytes`, { status: response.status })
        }
        const location = response.headers.get('location')
        return { status: response.status, body, ...(location === null ? {} : { location }) }
      } finally {
        dispose()
      }
    },
  }
}

/**
 * Decode a standard base64 string to bytes. A malformed string fails loud —
 * a provider change would otherwise silently corrupt an image.
 *
 * @param data - base64 payload without a data: prefix.
 * @returns decoded bytes.
 * @throws when the payload is not valid base64.
 */
export function decodeBase64(data: string): Uint8Array {
  if (data.length === 0) throw new HttpError('invalid-response', 'empty base64 image payload')
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}
