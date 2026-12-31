/** Every fault of a request is a ScriftError, and a wrong option is a TypeError before any request. */
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  APIError,
  NotFoundError,
  Scrift,
  ScriftRateLimitError,
  type ScriftOptions,
} from '../src/index.js';
import { parseRetryAfter } from '../src/http.js';

const TEST_KEY = 'scrf_testkey123456';

const servers: Server[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

function client(options: Partial<ScriftOptions>) {
  return new Scrift({ apiKey: TEST_KEY, ...options });
}

function answering(body: BodyInit | null, init?: ResponseInit): typeof fetch {
  return async () => new Response(body, init);
}

/** The error a call ends with. */
async function fault(call: Promise<unknown>): Promise<APIError> {
  return call.then(
    () => expect.unreachable('the call succeeded'),
    (err: unknown) => err as APIError,
  );
}

/** Sends the headers and the start of a body, then waits or drops the connection. */
function half(status: number, then: 'stall' | 'drop'): RequestListener {
  return (_request, response) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': '100' });
    response.write('{"slug":', () => {
      if (then === 'drop') setTimeout(() => response.destroy(), 20);
    });
  };
}

describe('a 200 that is not a JSON object', () => {
  it.each(['<html>Sorry</html>', '', '[]', '"text"', '5', 'null'])(
    'is an APIError with its status and the cause: %j',
    async (body) => {
      const err = await fault(client({ fetch: answering(body) }).catalog.get('stripe'));
      expect(err).toBeInstanceOf(APIError);
      expect(err.statusCode).toBe(200);
      expect(err.cause).toBeInstanceOf(Error);
    },
  );
});

describe('a connection that fails', () => {
  it.each(['stall', 'drop'] as const)(
    'after the headers of a 200 (%s) is an APIError with the cause and no status',
    async (then) => {
      const baseUrl = await serve(half(200, then));
      const err = await fault(client({ baseUrl, timeoutMs: 300 }).catalog.get('stripe'));
      expect(err).toBeInstanceOf(APIError);
      expect(err.statusCode).toBeUndefined();
      expect(err.cause).toBeInstanceOf(Error);
      expect(err.message.includes('timed out')).toBe(then === 'stall');
    },
  );

  it.each(['stall', 'drop'] as const)(
    'after the headers of a 404 (%s) is still a NotFoundError, with the cause',
    async (then) => {
      const baseUrl = await serve(half(404, then));
      const err = await fault(client({ baseUrl, timeoutMs: 300 }).catalog.get('stripe'));
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.statusCode).toBe(404);
      expect(err.cause).toBeInstanceOf(Error);
    },
  );

  it('because there is no server keeps the cause', async () => {
    const baseUrl = await serve(() => {});
    servers.pop()?.close();
    const err = await fault(client({ baseUrl }).catalog.get('stripe'));
    expect(err).toBeInstanceOf(APIError);
    expect(err.cause).toBeInstanceOf(Error);
  });

  it('because no answer comes keeps the cause, an AbortError', async () => {
    const baseUrl = await serve(() => {});
    const err = await fault(client({ baseUrl, timeoutMs: 100 }).catalog.get('stripe'));
    expect(err.message).toContain('timed out');
    expect((err.cause as Error).name).toBe('AbortError');
  });
});

describe('a fetch that ignores the abort signal', () => {
  it.each([
    ['never answers', () => new Promise<Response>(() => {})],
    ['never ends the body', async () => new Response(new ReadableStream())],
  ])('and %s still times out', async (_name, fetch) => {
    const err = await fault(client({ fetch, timeoutMs: 50 }).svg.get('stripe'));
    expect(err).toBeInstanceOf(APIError);
    expect(err.message).toContain('timed out');
  });

  it('and returns no Response at all is an APIError', async () => {
    const fetch = (async () => undefined) as unknown as typeof globalThis.fetch;
    const err = await fault(client({ fetch }).svg.get('stripe'));
    expect(err).toBeInstanceOf(APIError);
    expect(err.cause).toBeInstanceOf(TypeError);
  });
});

describe("a caller's own fetch", () => {
  it('whose body has no cancel is still retried after a 429', async () => {
    const limited = Object.defineProperty(
      new Response(null, { status: 429, headers: { 'Retry-After': '0' } }),
      'body',
      // As with a fetch whose body is a Node stream.
      { value: {} },
    );
    const answers = [limited, new Response('<svg/>')];
    const fetch = async () => answers.shift() as Response;
    await expect(client({ fetch }).svg.get('stripe')).resolves.toBe('<svg/>');
  });

  it('that answers after the time limit has its body cancelled', async () => {
    const cancel = vi.fn();
    const fetch = () =>
      new Promise<Response>((resolve) =>
        setTimeout(() => resolve(new Response(new ReadableStream({ cancel }))), 100),
      );
    await fault(client({ fetch, timeoutMs: 20 }).svg.get('stripe'));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });

  it('that gives up by itself is not reported as our time limit', async () => {
    const fetch = async () => {
      throw new DOMException('too slow', 'TimeoutError');
    };
    const err = await fault(client({ fetch }).svg.get('stripe'));
    expect(err.message).toContain('timed out');
    expect(err.message).not.toContain('30000ms');
  });
});

describe('a redirect', () => {
  it('is not followed, so the key reaches no other host', async () => {
    const reached: unknown[] = [];
    const other = await serve((request, response) => {
      reached.push(request.headers['x-api-key']);
      response.end('{}');
    });
    const baseUrl = await serve((_request, response) => {
      response.writeHead(302, { Location: `${other}/v1/catalog/stripe` }).end();
    });
    const err = await fault(client({ baseUrl }).catalog.get('stripe'));
    expect(err).toBeInstanceOf(APIError);
    expect(err.statusCode).toBe(302);
    expect(reached).toEqual([]);
  });

  it('whose status a browser hides is an APIError that says so', async () => {
    const hidden = Object.defineProperties(new Response(null), {
      type: { value: 'opaqueredirect' },
      status: { value: 0 },
      ok: { value: false },
    });
    const err = await fault(client({ fetch: async () => hidden }).catalog.get('stripe'));
    expect(err).toBeInstanceOf(APIError);
    expect(err.message).toContain('redirect');
    expect(err.statusCode).toBeUndefined();
  });
});

describe('Retry-After', () => {
  function limited(header: string) {
    const calls: number[] = [];
    const fetch: typeof globalThis.fetch = async () => {
      calls.push(Date.now());
      return new Response('{}', { status: 429, headers: { 'Retry-After': header } });
    };
    return { calls, fetch };
  }

  async function run(header: string) {
    vi.useFakeTimers();
    const { calls, fetch } = limited(header);
    const ended = fault(client({ fetch }).catalog.get('stripe'));
    await vi.runAllTimersAsync();
    const err = (await ended) as unknown as ScriftRateLimitError;
    return { err, waited: (calls[1] ?? 0) - (calls[0] ?? 0) };
  }

  it.each(['-1', '-5'])('%s counts as absent: 1 second, retryAfter null', async (header) => {
    expect(parseRetryAfter(header)).toBe(1000);
    const { err, waited } = await run(header);
    expect(waited).toBe(1000);
    expect(err.retryAfter).toBeNull();
  });

  it.each(['after 5', 'foo 1'])('%s is no date: 1 second, retryAfter null', async (header) => {
    const { err, waited } = await run(header);
    expect(waited).toBe(1000);
    expect(err.retryAfter).toBeNull();
    // A past date means no wait, so this one is still read as a date.
    expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT')).toBe(0);
  });

  it('0.2 waits 200 ms and is read as 1 second', async () => {
    const { err, waited } = await run('0.2');
    expect(waited).toBe(200);
    expect(err.retryAfter).toBe(1);
  });
});

describe('a wrong option', () => {
  it.each(['nope', 'localhost:3000', ''])('baseUrl %j is a TypeError', (baseUrl) => {
    expect(() => client({ baseUrl })).toThrow(TypeError);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, 0, -1])(
    'timeoutMs %s is a TypeError that names what is allowed',
    (timeoutMs) => {
      expect(() => client({ timeoutMs })).toThrow(TypeError);
      expect(() => client({ timeoutMs })).toThrow('above 0 and at most 2147483647');
    },
  );
});
