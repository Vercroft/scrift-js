# Changelog

All notable changes to `scrift-sdk` are documented here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-31

### Changed

- **Breaking:** Node.js 18, 20 and 22 are no longer supported; the minimum is Node.js 24 (`engines`: `>=24`).
- **Breaking:** no redirect is followed, so your API key goes to one host only. A redirect raises `APIError`. A
  `baseUrl` that starts with `http://` and is redirected to HTTPS now fails: use `https://`.
- **Breaking:** the constructor throws `TypeError` for a `baseUrl` that is not an `http` or `https` URL, and for a
  `timeoutMs` that is not above 0 and at most 2147483647.
- **Breaking:** a slug that is empty, only spaces, ".", ".." or not well-formed Unicode throws `TypeError` before the
  request, in every method that takes a slug.
- **Breaking:** an answer that is not the JSON it should be, and a connection that drops while the answer arrives,
  raise `APIError`, no longer a `SyntaxError` or a `TypeError`. The fault underneath is its `cause`, also for a
  timeout and when there is no connection.
- `timeoutMs` covers the whole answer, its body included, also with your own `fetch`.
- Releases go to npm with trusted publishing and are public only once a maintainer approves them there; each carries
  npm provenance, and comes with a CycloneDX SBOM attested against the published tarball.
- The copyright holder is Vercroft.

### Fixed

- API keys with "-" or "_" after the prefix are accepted. The API issues such keys, and the client refused most of
  them.
- A request no longer waits forever when the answer stops halfway.
- A `Retry-After` that is negative or not a finite number counts as absent: the client waits 1 second, and
  `retryAfter` is `null`. A fraction of a second is rounded up in `retryAfter`.

## [0.2.0] - 2026-04-12

### Added

- `client.raster.getPng()` and `client.raster.getWebp()` for PNG/WebP raster
  endpoints (returns `ArrayBuffer`).
- `RateLimitInfo` on all JSON response types (`rateLimit` field), parsed from
  `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`; nested
  catalog items inherit the parent response rate limit.
- `ScriftRateLimitError` with `retryAfter: number | null` (final HTTP 429 after
  the single automatic retry). `RateLimitError` remains a backward-compatible
  alias.
- `SvgVariant` and `ServiceColor` typed interfaces on `ServiceResponse`.
- Client-side validation on `catalog.batch()`, `catalog.list()`, and raster
  methods (`TypeError` with clear messages).
- ADR-0001 documenting the single 429 retry decision.
- GitHub Actions workflow `.github/workflows/publish.yml` for tag-based npm
  publishes (uses `NPM_TOKEN` secret).

### Changed

- Consistent exports from `src/index.ts` (resources, models, errors).
- Raised `vitest` coverage thresholds (lines/statements/functions ≥97%,
  branches ≥95%).

### Removed

- Legacy `sk_*`-style API key prefixes (explicitly rejected; use `scrf_*` or
  opaque legacy keys per current API).

## [0.1.0] - 2026-04-09

Initial release.

### Added

- `Scrift` / `ScriftClient` - main client class, constructed with
  `{ apiKey, baseUrl?, timeoutMs?, fetch? }`.
- `CatalogResource` with methods:
  - `get(slug)` - fetch a single brand
  - `list({ limit?, offset? })` - paginated listing
  - `batch(slugs)` - bulk lookup (up to 50 slugs)
  - `search(query, { limit? })` - name-based search
- `SvgResource` with `get(slug, { variant? })` returning raw SVG
  markup as a string.
- `BrandResource` with `get(domain)` for domain-to-brand resolution.
- Full TypeScript types for every response shape (`ServiceResponse`,
  `BrandResponse`, `BatchResponse`, `SearchResponse`,
  `CatalogListResponse`, `CssVars`, `SvgVariantOption`).
- Error hierarchy rooted at `ScriftError`, with subclasses:
  `AuthenticationError` (401), `NotFoundError` (404),
  `ValidationError` (422), `RateLimitError` / `ScriftRateLimitError` (429),
  `APIError` (other).
- `RateLimitError.retryAfter` / `ScriftRateLimitError.retryAfter` exposing the
  parsed `Retry-After` header.
- Automatic retry on HTTP 429 - exactly once, honoring `Retry-After`
  (both delta-seconds and HTTP-date forms), capped at 30 seconds.
- Per-request 30s timeout, implemented with `AbortController`.
- Zero runtime dependencies - ships as a single bundle with no
  `dependencies` block in `package.json`.
- Dual ESM + CJS builds with TypeScript declaration files.
- Works on Node.js 18+, browsers, Deno, Bun, Cloudflare Workers,
  Vercel Edge, and AWS Lambda.
