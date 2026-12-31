/** A slug is always one part of the path, and one that cannot be is refused before the request. */
import { describe, expect, it } from 'vitest';

import { Scrift, type ScriftClient } from '../src/index.js';

type Call = (client: ScriftClient, slug: string) => Promise<unknown>;

const GET: [string, Call][] = [
  ['catalog.get', (client, slug) => client.catalog.get(slug)],
  ['svg.get', (client, slug) => client.svg.get(slug)],
];
const EVERY_METHOD: [string, Call][] = [
  ...GET,
  ['raster.getPng', (client, slug) => client.raster.getPng(slug)],
  ['raster.getWebp', (client, slug) => client.raster.getWebp(slug)],
  ['catalog.batch', (client, slug) => client.catalog.batch(['stripe', slug])],
];

const HALF_A_PAIR = '\ud800';

function recordingClient(): { client: ScriftClient; urls: string[] } {
  const urls: string[] = [];
  const client = new Scrift({
    apiKey: 'scrf_testkey123456',
    fetch: async (input) => {
      urls.push(String(input));
      return new Response('{}');
    },
  });
  return { client, urls };
}

function expectRefused(call: Call, slug: string): void {
  const { client, urls } = recordingClient();
  expect(() => void call(client, slug)).toThrow(TypeError);
  expect(urls).toEqual([]);
}

describe.each(EVERY_METHOD)('%s', (_name, call) => {
  it.each(['.', '..', HALF_A_PAIR, `a${HALF_A_PAIR}b`])(
    'refuses the slug %j with a TypeError and sends nothing',
    (slug) => expectRefused(call, slug),
  );
});

// The raster methods and batch refuse a blank slug in their own tests.
describe.each(GET)('%s', (_name, call) => {
  it.each(['', '   '])('refuses the blank slug %j with a TypeError and sends nothing', (slug) =>
    expectRefused(call, slug),
  );
});
