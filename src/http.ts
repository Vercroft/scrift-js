/**
 * HTTP transport layer.
 *
 * This is the ONLY place in the SDK that speaks HTTP. Resources delegate to
 * `HttpClient.request{Json,Text,ArrayBuffer}` and never touch `fetch`, headers,
 * retries, or error mapping themselves. docs/invariants.md holds the layer rules.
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
import type { ApiErrorBody, RateLimitInfo, ScriftOptions } from './types.js';
import { VERSION } from './version.js';

const DEFAULT_BASE_URL = 'https://api.scrift.app';
const DEFAULT_TIMEOUT_MS = 30_000;
const RETRY_AFTER_CAP_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
/** The longest delay a timer holds; a longer one fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export type HttpClientOptions = ScriftOptions;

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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

/** Put `rateLimit` on the answer, and on each service entry in it. */
function attachRateLimit(data: Record<string, unknown>, rateLimit: RateLimitInfo | null) {
  const out: Record<string, unknown> & { rateLimit: RateLimitInfo | null } = { ...data, rateLimit };
  if (rateLimit === null) return out;

  const stamp = (v: unknown) => (v !== null && typeof v === 'object' ? { ...v, rateLimit } : v);
  const { results, items, matches } = data;
  if (results && typeof results === 'object') {
    out.results = Object.fromEntries(
      Object.entries(results).map(([slug, v]) => [slug, Array.isArray(v) ? v : stamp(v)]),
    );
  } else if (Array.isArray(items)) {
    out.items = items.map(stamp);
  } else if (Array.isArray(matches)) {
    out.matches = matches.map(stamp);
  }
  return out;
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
    let end = baseUrl.length;
    while (baseUrl[end - 1] === '/') end -= 1;
    this.baseUrl = baseUrl.slice(0, end);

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
      const pending = this.fetchImpl(url, { ...init, signal: controller.signal });
      // A fetch that ignores the signal may still answer: nobody reads that body.
      controller.signal.addEventListener('abort', () => {
        void Promise.resolve(pending)
          .then(discardBody)
          .catch(() => {});
      });
      const response = await within(pending);
      if (mayRetry && response.status === 429) {
        discardBody(response);
        return { retryInMs: parseRetryAfter(response.headers.get('Retry-After')) };
      }
      if (!response.ok) {
        await raiseForStatus(response, within, url);
      }
      return {
        status: response.status,
        headers: response.headers,
        body: await within(read(response)),
      };
    } catch (err) {
      if (err instanceof ScriftError) throw err;
      let message = `Network request to ${url} failed: ${errorMessage(err)}`;
      if (controller.signal.aborted) {
        message = `Request to ${url} timed out after ${this.timeoutMs}ms`;
      } else if (isAbortError(err)) {
        message = `Request to ${url} timed out or was aborted in fetch`;
      }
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
  try {
    const data: unknown = JSON.parse(text);
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
    throw new TypeError('The JSON is not an object');
  } catch (cause) {
    throw new APIError('The answer is not the JSON of an object', { statusCode: status, cause });
  }
}

/** Cancel a body nobody will read, which frees the connection. */
function discardBody(response: Response): void {
  // A caller's own fetch may give a body without `cancel`, such as a Node stream.
  void response.body?.cancel?.()?.catch(() => {});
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
  // An HTTP date starts with one of the seven day names; Date.parse reads much else as a date.
  const dayName = /^(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\b/;
  const date = dayName.test(text) ? Date.parse(text) : Number.NaN;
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
  url = response.url,
): Promise<never> {
  const { status } = response;
  // A browser hides the status of a redirect: the type is all it shows.
  if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    discardBody(response);
    throw new APIError(`The API answered ${url} with a redirect, which is not followed`, {
      statusCode: status || undefined,
    });
  }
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
