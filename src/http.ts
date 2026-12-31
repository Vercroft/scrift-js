/**
 * HTTP transport layer.
 *
 * This is the ONLY place in the SDK that speaks HTTP. Resources delegate to
 * `HttpClient.request{Json,Text,ArrayBuffer}` and never touch `fetch`, headers,
 * retries, or error mapping themselves. The dependency direction is strict:
 *
 *     resources  ──►  http  ──►  errors
 *
 * Nothing upstream of `http.ts` imports it except `client.ts`, and nothing
 * downstream of it is imported by `http.ts` except `errors.ts` and `types.ts`.
 */

import { validateApiKey } from './api-key.js';
import {
  APIError,
  AuthenticationError,
  NotFoundError,
  ScriftRateLimitError,
  ScriftError,
  ValidationError,
} from './errors.js';
import type { ApiErrorBody, RateLimitInfo } from './types.js';
import { VERSION } from './version.js';

const DEFAULT_BASE_URL = 'https://api.scrift.app';
const DEFAULT_TIMEOUT_MS = 30_000;
const RETRY_AFTER_CAP_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
/** The longest delay a timer holds; a longer one fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface HttpClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Override default `Accept` header for this request. */
  accept?: string;
}

/** An answer with a success status, its body read. */
interface Answer<T> {
  status: number;
  headers: Headers;
  body: T;
}

/** Settles as `promise` does, unless the time for the request runs out first. */
type Within = <T>(promise: Promise<T>) => Promise<T>;

/**
 * Sleep helper. Exposed as a module-level binding so tests can stub it out
 * without having to monkey-patch `global.setTimeout`.
 */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse `X-RateLimit-*` headers into {@link RateLimitInfo}.
 * Header names are matched case-insensitively via the Fetch `Headers` API.
 */
export function parseRateLimitHeaders(headers: Headers): RateLimitInfo | null {
  const limit = headerInt(headers, 'x-ratelimit-limit');
  const remaining = headerInt(headers, 'x-ratelimit-remaining');
  const resetAt = headerInt(headers, 'x-ratelimit-reset');
  if (limit === null && remaining === null && resetAt === null) return null;
  return { limit, remaining, resetAt };
}

function headerInt(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function attachRateLimit(
  data: Record<string, unknown>,
  rateLimit: RateLimitInfo | null,
): Record<string, unknown> & { rateLimit: RateLimitInfo | null } {
  const withTop = { ...data, rateLimit } as Record<string, unknown> & {
    rateLimit: RateLimitInfo | null;
  };

  if (rateLimit === null) {
    return withTop;
  }

  if ('results' in data && data.results && typeof data.results === 'object') {
    const results = { ...(data.results as Record<string, unknown>) };
    for (const key of Object.keys(results)) {
      const v = results[key];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        results[key] = {
          ...(v as Record<string, unknown>),
          rateLimit,
        };
      }
    }
    return { ...withTop, results } as typeof withTop;
  }

  if ('items' in data && Array.isArray(data.items)) {
    return {
      ...withTop,
      items: (data.items as unknown[]).map((item) =>
        item !== null && typeof item === 'object'
          ? { ...(item as Record<string, unknown>), rateLimit }
          : item,
      ),
    } as typeof withTop;
  }

  if ('matches' in data && Array.isArray(data.matches)) {
    return {
      ...withTop,
      matches: (data.matches as unknown[]).map((item) =>
        item !== null && typeof item === 'object'
          ? { ...(item as Record<string, unknown>), rateLimit }
          : item,
      ),
    } as typeof withTop;
  }

  return withTop as Record<string, unknown> & {
    rateLimit: RateLimitInfo | null;
  };
}

export class HttpClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpClientOptions) {
    validateApiKey(options.apiKey);
    this.apiKey = options.apiKey;

    const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    if (!isHttpUrl(baseUrl)) {
      throw new TypeError(`baseUrl must be an http or https URL, such as ${DEFAULT_BASE_URL}`);
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeoutMs !== 'number' || !(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
      throw new TypeError(`timeoutMs must be a number above 0 and at most ${MAX_TIMEOUT_MS}`);
    }
    this.timeoutMs = timeoutMs;

    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new ScriftError(
        'A global `fetch` implementation was not found. Upgrade to Node 24 or later ' +
          'or pass a `fetch` option to the Scrift constructor.',
      );
    }
    this.fetchImpl = fetchImpl.bind(globalThis);
  }

  /**
   * Execute a request and parse the response body as JSON.
   * Attaches {@link RateLimitInfo} from response headers to the returned object
   * (and nested service entries for batch/list/search).
   */
  async requestJson<T extends object>(
    options: RequestOptions,
  ): Promise<T & { rateLimit: RateLimitInfo | null }> {
    const { status, headers, body } = await this.send(options, (response) => response.text());
    return attachRateLimit(
      parseJsonObject(body, status),
      parseRateLimitHeaders(headers),
    ) as T & { rateLimit: RateLimitInfo | null };
  }

  /**
   * Execute a request and return the response body as a plain string.
   * Used by the SVG endpoint, which returns `image/svg+xml`.
   */
  async requestText(options: RequestOptions): Promise<string> {
    return (await this.send(options, (response) => response.text())).body;
  }

  /**
   * Execute a request and return the raw response body bytes.
   * Used by PNG/WebP raster endpoints.
   */
  async requestArrayBuffer(options: RequestOptions): Promise<ArrayBuffer> {
    return (await this.send(options, (response) => response.arrayBuffer())).body;
  }

  // ---------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const url = new URL(this.baseUrl + path);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private buildHeaders(hasBody: boolean, accept?: string): Headers {
    const headers = new Headers({
      'X-API-Key': this.apiKey,
      'User-Agent': `scrift-sdk/${VERSION}`,
      Accept:
        accept ??
        'application/json, image/svg+xml;q=0.9, image/png;q=0.8, image/webp;q=0.8, */*;q=0.1',
    });
    if (hasBody) {
      headers.set('Content-Type', 'application/json');
    }
    return headers;
  }

  private async send<T>(
    options: RequestOptions,
    read: (response: Response) => Promise<T>,
  ): Promise<Answer<T>> {
    const method = options.method ?? 'GET';
    const url = this.buildUrl(options.path, options.query);
    const hasBody = options.body !== undefined;

    const init: RequestInit = {
      method,
      headers: this.buildHeaders(hasBody, options.accept),
      // A redirect could take the API key to another host.
      redirect: 'manual',
    };
    if (hasBody) {
      init.body = JSON.stringify(options.body);
    }

    let outcome = await this.attempt(url, init, read, true);
    if ('retryInMs' in outcome) {
      await sleep(outcome.retryInMs);
      outcome = await this.attempt(url, init, read, false);
    }
    return outcome as Answer<T>;
  }

  /** One request and the reading of its answer, both within `timeoutMs`. */
  private async attempt<T>(
    url: string,
    init: RequestInit,
    read: (response: Response) => Promise<T>,
    mayRetry: boolean,
  ): Promise<Answer<T> | { retryInMs: number }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A caller's own fetch may ignore the signal, so the time limit does not rely on it.
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, this.timeoutMs);
    });
    const within: Within = (promise) => Promise.race([promise, deadline]);

    try {
      const response = await within(this.fetchImpl(url, { ...init, signal: controller.signal }));
      const retry = mayRetry && response.status === 429;
      // A browser hides the status of a redirect: the type is all it shows.
      const redirect =
        response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);

      if (retry || redirect) {
        // The body is of no use; cancelling it frees the connection.
        void response.body?.cancel().catch(() => {});
      }
      if (retry) {
        return { retryInMs: parseRetryAfter(response.headers.get('Retry-After')) };
      }
      if (redirect) {
        throw new APIError(`The API answered ${url} with a redirect, which is not followed`, {
          statusCode: response.status || undefined,
        });
      }
      if (!response.ok) {
        await raiseForStatus(response, within);
      }
      return {
        status: response.status,
        headers: response.headers,
        body: await within(read(response)),
      };
    } catch (err) {
      if (err instanceof ScriftError) throw err;
      const message =
        controller.signal.aborted || isAbortError(err)
          ? `Request to ${url} timed out after ${this.timeoutMs}ms`
          : `Network request to ${url} failed: ${errorMessage(err)}`;
      throw new APIError(message, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }
}

function isHttpUrl(text: string): boolean {
  try {
    return /^https?:$/.test(new URL(text).protocol);
  } catch {
    return false;
  }
}

function parseJsonObject(text: string, status: number): Record<string, unknown> {
  let cause: unknown;
  try {
    const data: unknown = JSON.parse(text);
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
    cause = new TypeError('The JSON is not an object');
  } catch (err) {
    cause = err;
  }
  throw new APIError('The answer is not the JSON of an object', { statusCode: status, cause });
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** The seconds `Retry-After` asks to wait, or null if it is absent or names none. */
function retryAfterSeconds(header: string | null): number | null {
  const text = header?.trim();
  if (!text) return null;

  const seconds = Number(text);
  if (!Number.isNaN(seconds)) {
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  // An HTTP date starts with a day name; Date.parse reads much else as a date.
  const date = /^[A-Za-z]{3}/.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isNaN(date) ? null : Math.max(0, (date - Date.now()) / 1000);
}

/**
 * Parse the `Retry-After` header into a delay in milliseconds.
 */
export function parseRetryAfter(header: string | null): number {
  const seconds = retryAfterSeconds(header);
  return seconds === null
    ? DEFAULT_RETRY_DELAY_MS
    : Math.min(seconds * 1000, RETRY_AFTER_CAP_MS);
}

export async function raiseForStatus(
  response: Response,
  within: Within = (promise) => promise,
): Promise<never> {
  const { status } = response;
  let errorCode: string | undefined;
  let message: string | undefined;
  let cause: unknown;

  try {
    const body = (await within(response.json())) as Partial<ApiErrorBody>;
    if (body && typeof body === 'object') {
      if (typeof body.error === 'string') errorCode = body.error;
      if (typeof body.message === 'string') message = body.message;
    }
  } catch (err) {
    // A body that is not JSON says nothing; one that could not be read is a fault to keep.
    if (!(err instanceof SyntaxError)) cause = err;
  }

  const finalMessage = message ?? `HTTP ${status} ${response.statusText}`.trim();
  const init = { statusCode: status, errorCode, cause };

  switch (status) {
    case 401:
      throw new AuthenticationError(finalMessage, init);
    case 404:
      throw new NotFoundError(finalMessage, init);
    case 422:
      throw new ValidationError(finalMessage, init);
    case 429: {
      const seconds = retryAfterSeconds(response.headers.get('Retry-After'));
      throw new ScriftRateLimitError(finalMessage, {
        ...init,
        retryAfter: seconds === null ? null : Math.ceil(seconds),
      });
    }
    default:
      throw new APIError(finalMessage, init);
  }
}
