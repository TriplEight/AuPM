// proxy/src/app.test.ts
//
// CAUTION: the facilitator client used here is a stub (see
// stubFacilitatorClient below). No test in this file performs a network
// call — env vars are set before the app modules are imported so that
// proxy/src/config.ts resolves PAY_TO/CAIP2_NETWORK/USDC_ASA_ID from them.
//
// CAUTION: this file also gets its own SQLite file via SQLITE_PATH, set
// before the dynamic import of ./db.js below (same trick as
// proxy/src/claims/ledger.test.ts). Without per-file isolation, vitest's
// parallel test files race on the same physical database and writes from
// one file can be wiped by another file's beforeEach mid-test.

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402-avm/core/http'
import type { FacilitatorClient } from '@x402-avm/core/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { signEnvelope, type VerificationKey, verifyEnvelope } from './attest/dsse.js'
import { createRateLimiter } from './attest/ratelimit.js'

// A real 64-byte sha512 digest, base64 encoded.
//
// CAUTION: never use a short placeholder such as 'sha512-abc' here. That
// decodes to 2 bytes, and integrityToHex now rejects anything that is not
// exactly 64 bytes, so the row stops being priceable and a paid route
// quietly returns free. A fixture that does not look like real data stops
// testing the real path.
const REVIEWED_INTEGRITY =
  'sha512-uMabji0PUK/GUkT4djAnOhdLs5wT7SYAFg85uVAC7RjEn3rHxVZkSM7STlycrgrv9tJioRWIV9l213uMAlOdiQ=='

const FAKE_APP_ADDRESS = 'FAKEADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const FEE_PAYER = 'FEEPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

process.env.PAY_TO_ADDRESS = FAKE_APP_ADDRESS
process.env.NETWORK = 'mainnet'
// Reserved for documentation examples (RFC 2606); never a real, owned
// domain. Q13 removed the placeholder default in proxy/src/config.ts, so
// every test that imports it now sets these explicitly.
process.env.AUPM_ISSUER_URL = 'https://aupm-verify.invalid'
process.env.AUPM_KEY_VALID_FROM = '2026-01-01T00:00:00Z'
// A 32-byte hex seed, not a real key — only the free attestation paths
// (single-attest, zero-coverage lockfile) ever reach getAttestationSigningKey()
// in this file; every paid path is blocked by the (stub, always-invalid)
// facilitator before signing would run.
process.env.ATTEST_SIGNING_KEY = 'fc982b5f02591ece632fde9d22879692daafd28398f928369c5f1c1f9ff0fd3a'
process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-app-test-${randomUUID()}.db`)

const db = (await import('./db.js')).default
const { setStatus } = await import('./status.js')
const { createApp } = await import('./app.js')
const { buildHttpServer } = await import('./x402/server.js')
const { OG_DESCRIPTION } = await import('./x402/routes.js')
const { CAIP2_NETWORK, USDC_ASA_ID, TAG, getAttestationSigningKey } = await import('./config.js')

function stubFacilitatorClient(): FacilitatorClient {
  return {
    getSupported: async () => ({
      kinds: [
        { x402Version: 2, scheme: 'exact', network: CAIP2_NETWORK, extra: { feePayer: FEE_PAYER } },
      ],
      extensions: [],
      signers: {},
    }),
    verify: async () => ({ isValid: false, invalidReason: 'stub facilitator: never valid' }),
    settle: async () => ({
      success: false,
      errorReason: 'stub facilitator: never settles',
      transaction: '',
      network: CAIP2_NETWORK,
    }),
  }
}

const { getAccrualsForTxid } = await import('./claims/ledger.js')

const { httpServer } = buildHttpServer(stubFacilitatorClient(), FEE_PAYER)
const app = createApp(httpServer)

function stubSuccessFacilitatorClient(transaction = 'INTEGRATION-TX-1'): FacilitatorClient {
  return {
    getSupported: async () => ({
      kinds: [
        { x402Version: 2, scheme: 'exact', network: CAIP2_NETWORK, extra: { feePayer: FEE_PAYER } },
      ],
      extensions: [],
      signers: {},
    }),
    verify: async () => ({ isValid: true }),
    settle: async () => ({
      success: true,
      transaction,
      network: CAIP2_NETWORK,
    }),
  }
}

beforeEach(() => {
  db.exec('DELETE FROM audit_status')
})

describe('front page', () => {
  const ISSUER_URL = 'https://aupm-verify.invalid'

  test('GET / serves HTML with the og tags', async () => {
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=UTF-8')
    const html = await res.text()
    expect(html).toContain('<title>')
    expect(html).toContain('<meta property="og:site_name" content="AuPM">')
    expect(html).toContain('<meta property="og:title" content="')
    expect(html).toContain(
      `<meta property="og:image" content="${ISSUER_URL}/.well-known/aupm-og.png">`,
    )
    expect(html).toContain(`<meta property="og:url" content="${ISSUER_URL}/">`)
    expect(html).toContain(`<link rel="icon" href="${ISSUER_URL}/favicon.ico" sizes="48x48">`)
    expect(html).toContain(
      `<link rel="icon" type="image/svg+xml" href="${ISSUER_URL}/.well-known/aupm-icon.svg">`,
    )
    expect(html).toContain(
      `<link rel="apple-touch-icon" href="${ISSUER_URL}/.well-known/aupm-apple-touch-icon.png">`,
    )
    expect(html).toContain(`<a href="${ISSUER_URL}/.well-known/aupm-keys.json">`)
    expect(html).toContain('https://github.com/TriplEight/AuPM#readme')
  })

  test('og:description equals OG_DESCRIPTION', async () => {
    const html = await (await app.request('/')).text()
    const match = html.match(/<meta property="og:description" content="([^"]*)">/)
    expect(match).not.toBeNull()
    const unescaped = (match?.[1] ?? '').replaceAll('&amp;', '&').replaceAll('&#39;', "'")
    expect(unescaped).toBe(OG_DESCRIPTION)
  })

  test('HEAD / returns 200 text/html', async () => {
    const res = await app.request('/', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
  })

  test('GET /.well-known/aupm-og.png serves PNG bytes', async () => {
    const res = await app.request('/.well-known/aupm-og.png')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('public, max-age=86400')
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  })

  test.each([
    ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
    ['/.well-known/aupm-icon.svg', 'icon.svg', 'image/svg+xml'],
    ['/.well-known/aupm-apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
  ])('GET %s serves the icon bytes for free', async (route, file, contentType) => {
    const spy = vi.spyOn(globalThis, 'fetch')
    try {
      const res = await app.request(route)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe(contentType)
      expect(res.headers.get('cache-control')).toBe('public, max-age=86400')
      const expected = readFileSync(new URL(`./assets/${file}`, import.meta.url))
      expect(Buffer.from(await res.arrayBuffer()).equals(expected)).toBe(true)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  test('HEAD /favicon.ico returns 200 and does not call npm', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    try {
      const res = await app.request('/favicon.ico', { method: 'HEAD' })
      expect(res.status).toBe(200)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  test('GET /maintainer/<name> is served by the proxy, not npm', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    try {
      const res = await app.request('/maintainer/alice.eth')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('alice.eth')
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  test.each(['/ms', '/lodash'])('%s still passes through to npm', async (path) => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    try {
      const res = await app.request(path)
      expect(res.status).toBe(200)
      expect(String(spy.mock.calls[0]?.[0])).toBe(`https://registry.npmjs.org${path}`)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('x402 gate', () => {
  test('non-tarball request: proxied without 402 check', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/lodash')
    expect(res.status).not.toBe(402)
  })

  test('unreviewed tarball path: returns 200 and sends no payment header', async () => {
    const res = await app.request('/lodash/-/lodash-4.17.21.tgz')
    expect(res.status).not.toBe(402)
    expect(res.headers.get('X-AuPM-Tier')).toBe('UNREVIEWED')
  })

  // Npm install can never pay a 402, so a reviewed
  // tarball is free unless the request opts in with X-AuPM-Donate: 1.
  test('unreviewed tarball path with X-AuPM-Donate: 1: still returns 200', async () => {
    const res = await app.request('/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'X-AuPM-Donate': '1' },
    })
    expect(res.status).not.toBe(402)
  })

  test('reviewed tarball path, no donate header: returns 200, tier and donate hint', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/lodash/-/lodash-4.17.21.tgz')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-AuPM-Tier')).toBe('COMMUNITY_REVIEWED')
    expect(res.headers.get('X-AuPM-Donate-Hint')).toBe('10000')
  })

  // Any header value other than the exact string "1" does not opt in
  // ("X-AuPM-Donate: 0 ... gets a free partial
  // attestation" — the tarball route applies the identical rule).
  test('reviewed tarball path, X-AuPM-Donate: 0: returns 200, not 402', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'X-AuPM-Donate': '0' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-AuPM-Donate-Hint')).toBe('10000')
  })

  test('reviewed tarball path, X-AuPM-Donate: 1: returns 402', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'X-AuPM-Donate': '1' },
    })
    expect(res.status).toBe(402)
  })

  // Defect pin, driven through the real app (Hono -> x402 route matcher ->
  // onProtectedRequest hook -> proxy.ts passthrough): the route matcher in
  // @x402-avm/core collapses a duplicate slash and strips a trailing slash
  // before testing TARBALL_ROUTE_KEY, but normalizeTarballPath used to do
  // neither. A `//` before `/-/` produced the bogus name "lodash/", which
  // read UNREVIEWED and bypassed the paywall (served the tarball, 200, for
  // free). A trailing `/` made isTarballPath return false, so the hook never
  // ran and an unreviewed package was charged (402). Every spelling below
  // must land on the same side as the canonical path.
  describe.each([
    ['canonical', '/lodash/-/lodash-4.17.21.tgz'],
    ['duplicate slash before /-/', '/lodash//-/lodash-4.17.21.tgz'],
    ['duplicate slash after /-/', '/lodash/-//lodash-4.17.21.tgz'],
    ['trailing slash', '/lodash/-/lodash-4.17.21.tgz/'],
    ['leading double slash', '//lodash/-/lodash-4.17.21.tgz'],
  ])('unscoped tarball path spelling: %s (reviewed)', (_label, path) => {
    test('X-AuPM-Donate: 1: 402, never 200, never tarball bytes', async () => {
      setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
      const res = await app.request(path, { headers: { 'X-AuPM-Donate': '1' } })
      expect(res.status).toBe(402)
    })

    test('no donate header: 200, never 402 (free tier grant)', async () => {
      setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
      const res = await app.request(path)
      expect(res.status).not.toBe(402)
    })
  })

  // Companion negative control, real (unreviewed) package: same spellings
  // must never return 402, driven through a real upstream response.
  describe.each([
    ['canonical', '/ms/-/ms-2.1.3.tgz'],
    ['duplicate slash before /-/', '/ms//-/ms-2.1.3.tgz'],
    ['duplicate slash after /-/', '/ms/-//ms-2.1.3.tgz'],
    ['leading double slash', '//ms/-/ms-2.1.3.tgz'],
  ])('unscoped tarball path spelling: %s (unreviewed)', (_label, path) => {
    test('200, no payment header, never 402', async () => {
      const res = await app.request(path)
      expect(res.status).toBe(200)
      expect(res.status).not.toBe(402)
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    })
  })

  // Trailing slash, unreviewed: proxy.ts's npm passthrough forwards the raw
  // (untrimmed) path upstream, so this legitimately 404s at the registry —
  // that literal URL is not a real npm tarball resource. The invariant this
  // defect broke is narrower: the free-tier hook must classify it as a
  // tarball path and grant access before the payment gate ever runs, so it
  // is never charged (never 402), regardless of what the registry then
  // does with it.
  test('unscoped tarball path, trailing slash (unreviewed): never 402, no payment header', async () => {
    const res = await app.request('/ms/-/ms-2.1.3.tgz/')
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('402 body carries the asset id, the fee payer, and the tag', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'X-AuPM-Donate': '1' },
    })
    expect(res.status).toBe(402)
    // x402Version 2 puts the PaymentRequired payload in the PAYMENT-REQUIRED
    // header (base64), not the JSON body — the JSON body is `{}`. Verified by
    // reading @x402-avm/core's createHTTPPaymentRequiredResponse().
    const header = res.headers.get('PAYMENT-REQUIRED')
    expect(header).toBeTruthy()
    const paymentRequired = decodePaymentRequiredHeader(header as string) as unknown as {
      accepts: Array<{ extra?: { asset?: string; feePayer?: string; tag?: string } }>
      extensions?: Record<string, { info?: { name?: string; logo?: string } }>
    }
    const option = paymentRequired.accepts[0]
    expect(option?.extra?.asset).toBe(USDC_ASA_ID)
    expect(option?.extra?.feePayer).toBe(FEE_PAYER)
    expect(option?.extra?.tag).toBe(TAG)
    // The facilitator reads the merchant card name and logo from this extension.
    const merchant = paymentRequired.extensions?.['x402-merchant']?.info
    expect(merchant?.name).toBe('AuPM')
    expect(merchant?.logo).toBe('https://aupm-verify.invalid/.well-known/aupm-apple-touch-icon.png')
  })

  test('reviewed scoped package tarball, X-AuPM-Donate: 1: returns 402', async () => {
    setStatus('@scope/pkg', '1.0.0', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/@scope/pkg/-/pkg-1.0.0.tgz', {
      headers: { 'X-AuPM-Donate': '1' },
    })
    expect(res.status).toBe(402)
  })

  test('reviewed scoped package tarball, no donate header: returns 200 (free tier grant)', async () => {
    setStatus('@scope/pkg', '1.0.0', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/@scope/pkg/-/pkg-1.0.0.tgz')
    expect(res.status).not.toBe(402)
    expect(res.headers.get('X-AuPM-Tier')).toBe('COMMUNITY_REVIEWED')
    expect(res.headers.get('X-AuPM-Donate-Hint')).toBe('10000')
  })

  // Paywall-bypass regression, driven through the *real* app (the x402
  // gate's onProtectedRequest hook, proxy/src/x402/tarball.ts's path parser,
  // and the SQLite status store together) — every accepted encoding of a
  // reviewed scoped package's tarball path must return 402. WARNING: never
  // relax this; a defect here hands a reviewed tarball out for free
  // (mcp/src/tools/install.ts requests the %2F-encoded form).
  describe.each([
    ['literal slash', '/@scope/pkg/-/pkg-1.0.0.tgz'],
    ['%40-encoded scope only', '/%40scope/pkg/-/pkg-1.0.0.tgz'],
    ['%2F-encoded separator only', '/@scope%2Fpkg/-/pkg-1.0.0.tgz'],
    ['%2f-encoded separator only (lowercase)', '/@scope%2fpkg/-/pkg-1.0.0.tgz'],
    ['both encoded', '/%40scope%2Fpkg/-/pkg-1.0.0.tgz'],
    ['the /-/ separator itself also encoded', '/%40scope%2Fpkg%2F-%2Fpkg-1.0.0.tgz'],
    // Defect pin: duplicate-slash / trailing-slash spellings, each combined
    // with an already-covered percent-encoding, must still return 402.
    ['duplicate slash before /-/', '/@scope/pkg//-/pkg-1.0.0.tgz'],
    ['duplicate slash after /-/', '/@scope/pkg/-//pkg-1.0.0.tgz'],
    ['trailing slash', '/@scope/pkg/-/pkg-1.0.0.tgz/'],
    ['leading double slash', '//@scope/pkg/-/pkg-1.0.0.tgz'],
    ['duplicate slash combined with %40 scope encoding', '/%40scope/pkg//-/pkg-1.0.0.tgz'],
    ['trailing slash combined with %2F separator encoding', '/@scope%2Fpkg/-/pkg-1.0.0.tgz/'],
  ])('scoped tarball path encoding: %s (reviewed)', (_label, path) => {
    test('X-AuPM-Donate: 1: 402, regardless of encoding', async () => {
      setStatus('@scope/pkg', '1.0.0', 'COMMUNITY_REVIEWED', null, null)
      const res = await app.request(path, { headers: { 'X-AuPM-Donate': '1' } })
      expect(res.status).toBe(402)
    })

    test('no donate header: 200, regardless of encoding (free tier grant)', async () => {
      setStatus('@scope/pkg', '1.0.0', 'COMMUNITY_REVIEWED', null, null)
      const res = await app.request(path)
      expect(res.status).not.toBe(402)
    })
  })

  // Companion case, same encodings, for a real published (unreviewed)
  // package's tarball — a real request/response pair so "200" is asserted
  // against an actual upstream response, not just "not 402".
  describe.each([
    ['literal slash', '/@babel/core/-/core-7.25.2.tgz'],
    ['%40-encoded scope only', '/%40babel/core/-/core-7.25.2.tgz'],
    ['%2F-encoded separator only', '/@babel%2Fcore/-/core-7.25.2.tgz'],
    ['%2f-encoded separator only (lowercase)', '/@babel%2fcore/-/core-7.25.2.tgz'],
    ['both encoded', '/%40babel%2Fcore/-/core-7.25.2.tgz'],
    ['the /-/ separator itself also encoded', '/%40babel%2Fcore%2F-%2Fcore-7.25.2.tgz'],
    // Defect pin: same duplicate-slash spellings, combined with an
    // already-covered percent-encoding, for a real unreviewed package —
    // must never return 402. (Trailing-slash variants are covered
    // separately below: proxy.ts forwards the raw path upstream, so a
    // literal trailing slash legitimately 404s at the registry.)
    ['duplicate slash before /-/', '/@babel/core//-/core-7.25.2.tgz'],
    ['duplicate slash after /-/', '/@babel/core/-//core-7.25.2.tgz'],
    ['leading double slash', '//@babel/core/-/core-7.25.2.tgz'],
    ['duplicate slash combined with %40 scope encoding', '/%40babel/core//-/core-7.25.2.tgz'],
  ])('scoped tarball path encoding: %s (unreviewed)', (_label, path) => {
    test('200, no payment header, regardless of encoding', async () => {
      const res = await app.request(path)
      expect(res.status).toBe(200)
      expect(res.status).not.toBe(402)
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    })
  })

  // Trailing slash, scoped + unreviewed: same narrower invariant as the
  // unscoped case above — never charged (never 402), even though the raw
  // trailing-slash URL legitimately 404s at the real npm registry.
  describe.each([
    ['trailing slash', '/@babel/core/-/core-7.25.2.tgz/'],
    ['trailing slash combined with %2F separator encoding', '/@babel%2Fcore/-/core-7.25.2.tgz/'],
  ])('scoped tarball path encoding: %s (unreviewed)', (_label, path) => {
    test('never 402, no payment header', async () => {
      const res = await app.request(path)
      expect(res.status).not.toBe(402)
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    })
  })

  // Defect pin (H1, invariant-4 variant 4): TARBALL_ROUTE_KEY compiles to
  // `^\/.*?\/-\/.*?$`, case-insensitive, with no `.tgz` suffix required —
  // strictly wider than the old isTarballPath, which required a
  // case-sensitive `.tgz` suffix. Any path in that gap (an uppercase or
  // mixed-case suffix, `/-/readme`, no extension at all) was a route the
  // gate protected but the free-tier hook could never recognise, so an
  // unreviewed package charged (402). Fixed via isTarballRouteScope: a path
  // inside the route's scope but not shaped like a resolvable tarball
  // filename now defaults to free, never to a charge.
  describe.each([
    ['lowercase .tgz', '/chalk/-/chalk-5.3.0.tgz'],
    ['uppercase .TGZ', '/chalk/-/chalk-5.3.0.TGZ'],
    ['mixed-case .Tgz', '/chalk/-/chalk-5.3.0.Tgz'],
    ['no filename after /-/', '/chalk/-/readme'],
    ['no filename at all, trailing /-/', '/chalk/-/'],
    ['no extension', '/chalk/-/chalk-5.3.0'],
  ])('tarball route scope, unreviewed package, %s', (_label, path) => {
    test('never 402, no payment header', async () => {
      const res = await app.request(path)
      expect(res.status).not.toBe(402)
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    })
  })

  // Companion positive control: every spelling covered above, plus the
  // uppercase-suffix spelling this defect introduced, still returns 402 for
  // a reviewed package. WARNING: never relax this — a defect here hands a
  // reviewed tarball out for free under a different-case suffix.
  describe.each([
    ['lowercase .tgz', '/chalk/-/chalk-5.3.0.tgz'],
    ['uppercase .TGZ', '/chalk/-/chalk-5.3.0.TGZ'],
    ['mixed-case .Tgz', '/chalk/-/chalk-5.3.0.Tgz'],
  ])('tarball route scope, reviewed package, %s', (_label, path) => {
    test('X-AuPM-Donate: 1: 402, regardless of suffix case', async () => {
      setStatus('chalk', '5.3.0', 'COMMUNITY_REVIEWED', null, null)
      const res = await app.request(path, { headers: { 'X-AuPM-Donate': '1' } })
      expect(res.status).toBe(402)
    })

    test('no donate header: 200, regardless of suffix case (free tier grant)', async () => {
      setStatus('chalk', '5.3.0', 'COMMUNITY_REVIEWED', null, null)
      const res = await app.request(path)
      expect(res.status).not.toBe(402)
    })
  })

  // `/-/readme` and the no-extension spelling can never resolve to a
  // specific version, so they stay free even when the package name has a
  // reviewed row at some other version — there is nothing here to
  // positively identify as that reviewed tarball.
  test('reviewed package, /-/readme: still never 402 (nothing to resolve)', async () => {
    setStatus('chalk', '5.3.0', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/chalk/-/readme')
    expect(res.status).not.toBe(402)
  })

  test('/api/v1/status is free and unauthenticated regardless of tier', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/api/v1/status/lodash/4.17.21')
    expect(res.status).toBe(200)
  })

  // A zero-coverage lockfile (no reviewed packages) is free by design (the
  // attestation-signing work item's lockfile pre-middleware answers it
  // before the payment gate ever runs) — so this reaches the gate with a
  // lockfile that has one reviewed package instead, to keep testing what it
  // always tested: the gate fires before the real handler runs.
  test('POST /v1/attest/lockfile: 402 before the real handler runs (nonzero coverage)', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': {
            version: '2.1.3',
            resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    })
    expect(res.status).toBe(402)
  })

  // The lockfile route prices at 1,000 microUSDC x N
  // reviewed entries — a DynamicPrice function, resolved against the exact
  // same LockfileAnalysis the pre-middleware already computed (never a
  // second parse). N is `summary.reviewed`, not `summary.total`.
  test('POST /v1/attest/lockfile: PAYMENT-REQUIRED amount is 1,000 x N for N reviewed entries', async () => {
    setStatus('pkg-a', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    setStatus('pkg-b', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    setStatus('pkg-c', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/pkg-a': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-a/-/pkg-a-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
          'node_modules/pkg-b': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-b/-/pkg-b-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
          'node_modules/pkg-c': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-c/-/pkg-c-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    })
    expect(res.status).toBe(402)
    const header = res.headers.get('PAYMENT-REQUIRED')
    const paymentRequired = decodePaymentRequiredHeader(header as string) as unknown as {
      accepts: Array<{ amount?: string; asset?: string }>
    }
    expect(paymentRequired.accepts[0]?.amount).toBe('30000')
    expect(paymentRequired.accepts[0]?.asset).toBe(USDC_ASA_ID)
  })

  // L13a: a pnpm-lock.yaml prices exactly like the equivalent package-lock.
  function pnpmLockWith(entries: string[]) {
    const packages = entries.map(
      (name) => `  ${name}@1.0.0:\n    resolution: {integrity: ${REVIEWED_INTEGRITY}}\n`,
    )
    return `lockfileVersion: '9.0'\npackages:\n${packages.join('\n')}`
  }

  test('POST /v1/attest/lockfile: a pnpm lockfile with 3 reviewed entries quotes 3,000', async () => {
    for (const name of ['pkg-a', 'pkg-b', 'pkg-c']) {
      setStatus(name, '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    }
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/yaml' },
      body: pnpmLockWith(['pkg-a', 'pkg-b', 'pkg-c', 'pkg-d']),
    })
    expect(res.status).toBe(402)
    const paymentRequired = decodePaymentRequiredHeader(
      res.headers.get('PAYMENT-REQUIRED') as string,
    ) as unknown as { accepts: Array<{ amount?: string }> }
    expect(paymentRequired.accepts[0]?.amount).toBe('30000')
  })

  test('POST /v1/attest/lockfile: a pnpm lockfile with 0 reviewed entries is a free 200', async () => {
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'text/yaml' },
      body: pnpmLockWith(['pkg-a']),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  // An INTEGRITY_MISMATCH or UNRESOLVABLE entry is never
  // charged — N counts only COMMUNITY_REVIEWED entries whose integrity
  // matches, never the tree's total entry count.
  test('POST /v1/attest/lockfile: an INTEGRITY_MISMATCH and an UNRESOLVABLE entry are never charged', async () => {
    setStatus('pkg-a', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    setStatus('pkg-b', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    setStatus('pkg-c', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    setStatus('pkg-mismatch', '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/pkg-a': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-a/-/pkg-a-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
          'node_modules/pkg-b': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-b/-/pkg-b-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
          'node_modules/pkg-c': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-c/-/pkg-c-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
          // Reviewed, but the lockfile's own integrity disagrees with the
          // stored known-good value: INTEGRITY_MISMATCH, never charged.
          'node_modules/pkg-mismatch': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/pkg-mismatch/-/pkg-mismatch-1.0.0.tgz',
            integrity: `sha512-${'B'.repeat(86)}==`,
          },
          // Not resolved from the npm registry: UNRESOLVABLE, never charged.
          'node_modules/pkg-unresolvable': {
            version: '1.0.0',
            resolved: 'git+https://github.com/example/pkg-unresolvable.git',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    })
    expect(res.status).toBe(402)
    const header = res.headers.get('PAYMENT-REQUIRED')
    const paymentRequired = decodePaymentRequiredHeader(header as string) as unknown as {
      accepts: Array<{ amount?: string }>
    }
    expect(paymentRequired.accepts[0]?.amount).toBe('30000')
  })

  // Defect this pins: the free-path limiter only guarded the zero-coverage
  // and partial branches, never the priced one — a caller with one reviewed
  // entry could spend server CPU (a parse, roughly 500 status lookups, and
  // a signature) on every request at no cost. A second,
  // per-IP limiter now runs before the body is even read, on every lockfile
  // request, paid or free.
  test('POST /v1/attest/lockfile: a priced request under the per-request cap still reaches the 402 gate', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const { httpServer: cappedHttpServer } = buildHttpServer(stubFacilitatorClient(), FEE_PAYER)
    const cappedApp = createApp(cappedHttpServer, {
      lockfileRequestRateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }),
    })

    const res = await cappedApp.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': {
            version: '2.1.3',
            resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    })

    expect(res.status).toBe(402)
  })

  test('POST /v1/attest/lockfile: over the per-request cap, 429 before the payment gate runs', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const { httpServer: cappedHttpServer } = buildHttpServer(stubFacilitatorClient(), FEE_PAYER)
    const cappedApp = createApp(cappedHttpServer, {
      lockfileRequestRateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }),
    })
    const lockfileBody = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/ms': {
          version: '2.1.3',
          resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
          integrity: REVIEWED_INTEGRITY,
        },
      },
    })
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: lockfileBody,
    }

    const first = await cappedApp.request('/v1/attest/lockfile', init)
    expect(first.status).toBe(402)

    const second = await cappedApp.request('/v1/attest/lockfile', init)
    expect(second.status).toBe(429)
    // The payment gate never ran on the rejected request: no
    // PAYMENT-REQUIRED header, the tell-tale sign of the 402 path.
    expect(second.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('GET /v1/attest: 402 before the real handler runs (reviewed, with stored integrity)', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('/v1/attest?name=ms&version=2.1.3')
    expect(res.status).toBe(402)
  })

  // X-AuPM-Donate: 0 opts into the free partial attestation before the payment gate runs — the gate must never see
  // this request, on either attestation route.
  test('POST /v1/attest/lockfile, X-AuPM-Donate: 0: 200 partial, never 402', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-AuPM-Donate': '0' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': {
            version: '2.1.3',
            resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    })
    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('GET /v1/attest, X-AuPM-Donate: 0: 200 partial, never 402', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'X-AuPM-Donate': '0' },
    })
    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('GET /v1/attest: UNREVIEWED never returns 402, and sends no payment header', async () => {
    const res = await app.request('/v1/attest?name=ms&version=2.1.3')
    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('GET /v1/attest: a reviewed row with no stored integrity is free, never 402 (honesty rule)', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('/v1/attest?name=ms&version=2.1.3')
    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
  })
})

// Drives a real settlement through the whole app (not the middleware alone):
// this is the wiring test for claimsLedgerMiddleware and createClaimsRouter
// (see proxy/src/app.ts). The facilitator stub here reports every payload
// valid and always settles — no real Algorand signature is built; only
// @x402-avm/core's own header codecs and this file's stub run.
describe('claims ledger, wired into the real app', () => {
  test('a settled paid request writes an accrual, and the earnings route reports it for free', async () => {
    // auditor_addr is a plain Algorand address — a different fact from the
    // reviewer's GitHub login (the 7th argument). Defect pin: the ledger
    // must key on `github:<login>` (from `reviewer`), never on this address
    // — writing the accrual under the address would strand the auditor's
    // share under an identity no lookup, including the earnings endpoint
    // below, can ever find.
    setStatus(
      'ms',
      '2.1.3',
      'COMMUNITY_REVIEWED',
      'ONCHAIN_ATTESTING_ADDR',
      null,
      REVIEWED_INTEGRITY,
      'alice',
    )

    const { httpServer: paidHttpServer } = buildHttpServer(
      stubSuccessFacilitatorClient(),
      FEE_PAYER,
    )
    const paidApp = createApp(paidHttpServer)

    // Unpaid request: 402, carrying the real payment requirements.
    const unpaidRes = await paidApp.request('/v1/attest?name=ms&version=2.1.3')
    expect(unpaidRes.status).toBe(402)
    const requiredHeader = unpaidRes.headers.get('PAYMENT-REQUIRED')
    const paymentRequired = decodePaymentRequiredHeader(requiredHeader as string) as unknown as {
      accepts: Array<Record<string, unknown>>
    }
    const accepted = paymentRequired.accepts[0]

    // Retry with a PAYMENT-SIGNATURE header built from those exact
    // requirements, so findMatchingRequirements accepts it.
    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted,
      payload: {},
    } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0])

    const paidRes = await paidApp.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'PAYMENT-SIGNATURE': paymentSignature },
    })
    expect(paidRes.status).toBe(200)
    expect(paidRes.headers.get('PAYMENT-RESPONSE')).toBeTruthy()

    const accruals = getAccrualsForTxid('INTEGRATION-TX-1')
    const reviewerRow = accruals.find((row) => row.role === 'reviewer')
    expect(reviewerRow?.identity).toBe('github:alice')
    expect(reviewerRow?.amount_micro).toBe(4000)

    const earningsRes = await paidApp.request('/api/v1/earnings/github/alice')
    expect(earningsRes.status).toBe(200)
    const earnings = (await earningsRes.json()) as {
      roles: Array<{ role: string; accruedMicro: number }>
    }
    const reviewerEarnings = earnings.roles.find((r) => r.role === 'reviewer')
    expect(reviewerEarnings?.accruedMicro).toBeGreaterThanOrEqual(400)
  })

  // A settled lockfile payment for N
  // reviewed packages ledgers each package's own full 200/50/400/100/250
  // role shares (MainNet) — never a cross-package split — and the accrual
  // sum across all packages equals the exact amount charged.
  test('a settled paid lockfile request accrues 200/50/400/100/250 per reviewed package', async () => {
    setStatus('pkg-a', '1.0.0', 'COMMUNITY_REVIEWED', 'ADDR_A', null, REVIEWED_INTEGRITY, 'alice')
    setStatus('pkg-b', '1.0.0', 'COMMUNITY_REVIEWED', 'ADDR_B', null, REVIEWED_INTEGRITY, 'bob')
    setStatus('pkg-c', '1.0.0', 'COMMUNITY_REVIEWED', 'ADDR_C', null, REVIEWED_INTEGRITY, 'carol')

    const lockfileBody = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/pkg-a': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/pkg-a/-/pkg-a-1.0.0.tgz',
          integrity: REVIEWED_INTEGRITY,
        },
        'node_modules/pkg-b': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/pkg-b/-/pkg-b-1.0.0.tgz',
          integrity: REVIEWED_INTEGRITY,
        },
        'node_modules/pkg-c': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/pkg-c/-/pkg-c-1.0.0.tgz',
          integrity: REVIEWED_INTEGRITY,
        },
      },
    })

    const { httpServer: paidHttpServer } = buildHttpServer(
      stubSuccessFacilitatorClient('INTEGRATION-TX-LOCKFILE'),
      FEE_PAYER,
    )
    const paidApp = createApp(paidHttpServer)

    const unpaidRes = await paidApp.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: lockfileBody,
    })
    expect(unpaidRes.status).toBe(402)
    const requiredHeader = unpaidRes.headers.get('PAYMENT-REQUIRED')
    const paymentRequired = decodePaymentRequiredHeader(requiredHeader as string) as unknown as {
      accepts: Array<Record<string, unknown>>
    }
    const accepted = paymentRequired.accepts[0]
    expect(accepted?.amount).toBe('30000')

    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted,
      payload: {},
    } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0])

    const paidRes = await paidApp.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'PAYMENT-SIGNATURE': paymentSignature,
      },
      body: lockfileBody,
    })
    expect(paidRes.status).toBe(200)
    expect(paidRes.headers.get('PAYMENT-RESPONSE')).toBeTruthy()

    const accruals = getAccrualsForTxid('INTEGRATION-TX-LOCKFILE')
    expect(accruals).toHaveLength(15) // 5 rows x 3 packages
    expect(accruals.reduce((sum, row) => sum + row.amount_micro, 0)).toBe(30000)

    for (const [pkg, login] of [
      ['pkg-a', 'alice'],
      ['pkg-b', 'bob'],
      ['pkg-c', 'carol'],
    ] as const) {
      const pkgRows = accruals.filter((row) => row.pkg === pkg)
      const byRole = Object.fromEntries(pkgRows.map((row) => [row.role, row]))
      expect(byRole.reviewer?.amount_micro).toBe(4000)
      expect(byRole.reviewer?.identity).toBe(`github:${login}`)
      expect(byRole.contributor?.amount_micro).toBe(1000)
      expect(byRole.contributor?.identity).toBe('treasury')
      expect(byRole.maintainer?.amount_micro).toBe(2500)
      expect(byRole.maintainer?.identity).toBe('treasury')
      expect(byRole.treasury?.amount_micro).toBe(2000)
      expect(byRole.treasury?.treasury_kind).toBe('cut')
      expect(byRole.ops?.amount_micro).toBe(500)
      expect(byRole.ops?.identity).toBe('ops')
    }
  })

  // Defect pin: the paid tarball route never set `attribution`, so
  // claimsLedgerMiddleware wrote no accrual for any tarball payment —
  // tarball revenue accrued on chain with no record of who was owed it.
  test('a settled paid tarball request writes a tarball accrual', async () => {
    setStatus(
      'lodash',
      '4.17.21',
      'COMMUNITY_REVIEWED',
      'ONCHAIN_ATTESTING_ADDR',
      null,
      REVIEWED_INTEGRITY,
      'carol',
    )

    const { httpServer: paidHttpServer } = buildHttpServer(
      stubSuccessFacilitatorClient('INTEGRATION-TX-TARBALL'),
      FEE_PAYER,
    )
    const paidApp = createApp(paidHttpServer)

    // Opt in to payment — without X-AuPM-Donate: 1, the free-tier hook would
    // grant access here instead of returning 402.
    const unpaidRes = await paidApp.request('/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'X-AuPM-Donate': '1' },
    })
    expect(unpaidRes.status).toBe(402)
    const requiredHeader = unpaidRes.headers.get('PAYMENT-REQUIRED')
    const paymentRequired = decodePaymentRequiredHeader(requiredHeader as string) as unknown as {
      accepts: Array<Record<string, unknown>>
    }
    const accepted = paymentRequired.accepts[0]

    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted,
      payload: {},
    } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0])

    // The retry must also carry X-AuPM-Donate: 1 — the hook runs on every
    // request, so without it here the free-tier grant would short-circuit
    // the payment flow and no PAYMENT-RESPONSE header would ever be set.
    const paidRes = await paidApp.request('/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'PAYMENT-SIGNATURE': paymentSignature, 'X-AuPM-Donate': '1' },
    })
    expect(paidRes.status).toBe(200)
    expect(paidRes.headers.get('PAYMENT-RESPONSE')).toBeTruthy()

    const accruals = getAccrualsForTxid('INTEGRATION-TX-TARBALL')
    expect(accruals.length).toBeGreaterThan(0)
    expect(accruals.every((row) => row.route === 'tarball')).toBe(true)
    const reviewerRow = accruals.find((row) => row.role === 'reviewer')
    expect(reviewerRow?.identity).toBe('github:carol')
    expect(reviewerRow?.amount_micro).toBe(4000)
  })

  test('GET /api/v1/earnings/github/:login: 200, never 402, no payment header', async () => {
    const res = await app.request('/api/v1/earnings/github/nobody')
    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })
})

// GET /.well-known/aupm-keys.json publishes the attestation public key so a
// third party can verify a DSSE envelope offline, without holding the key
// out of band (see proxy/src/attest/keys.ts). Registered before the
// payment gate in app.ts, so it must never require payment.
describe('.well-known/aupm-keys.json', () => {
  test('200, never 402, no payment header, body carries exactly the four published fields', async () => {
    const res = await app.request('/.well-known/aupm-keys.json')
    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()

    const body = (await res.json()) as Array<Record<string, unknown>>
    expect(body).toHaveLength(1)
    // biome-ignore lint/style/noNonNullAssertion: length asserted above
    const entry = body[0]!
    expect(Object.keys(entry).sort()).toEqual(['keyid', 'publicKey', 'validFrom', 'validUntil'])

    const configuredKey = await getAttestationSigningKey()
    expect(entry.keyid).toBe(configuredKey.keyid)
  })

  test('sets content-type and a cache header', async () => {
    const res = await app.request('/.well-known/aupm-keys.json')
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('cache-control')).toBeTruthy()
  })

  test('never leaks the seed or the configured ATTEST_SIGNING_KEY value', async () => {
    const res = await app.request('/.well-known/aupm-keys.json')
    const serialized = await res.text()
    const configuredKey = await getAttestationSigningKey()

    expect(serialized).not.toContain(process.env.ATTEST_SIGNING_KEY as string)
    expect(serialized).not.toContain(Buffer.from(configuredKey.seed).toString('base64'))
    expect(serialized).not.toContain(Buffer.from(configuredKey.seed).toString('hex'))
  })

  test('no signing key configured: a clear error, never a placeholder key', async () => {
    const { httpServer: noKeyHttpServer } = buildHttpServer(stubFacilitatorClient(), FEE_PAYER)
    const noKeyApp = createApp(noKeyHttpServer, {
      getSigningKey: async () => {
        throw new Error('ATTEST_SIGNING_KEY is not set: cannot sign attestations')
      },
    })

    const res = await noKeyApp.request('/.well-known/aupm-keys.json')
    expect(res.status).toBeGreaterThanOrEqual(500)
    const body = (await res.json()) as { error?: string }
    expect(typeof body.error).toBe('string')
    expect((body.error as string).length).toBeGreaterThan(0)
  })

  test('a thrown error never returns its message to the client, only logs it', async () => {
    const leakyPath = '/var/lib/aupm/proxy.sqlite'
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { httpServer: leakyHttpServer } = buildHttpServer(stubFacilitatorClient(), FEE_PAYER)
      const leakyApp = createApp(leakyHttpServer, {
        getSigningKey: async () => {
          throw new Error(`cannot open database file ${leakyPath}`)
        },
      })

      const res = await leakyApp.request('/.well-known/aupm-keys.json')
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string }
      expect(body).toEqual({ error: 'internal error' })
      const serialized = JSON.stringify(body)
      expect(serialized).not.toContain(leakyPath)

      expect(consoleError).toHaveBeenCalled()
      const logged = consoleError.mock.calls.flat().map(String).join(' ')
      expect(logged).toContain(leakyPath)
    } finally {
      consoleError.mockRestore()
    }
  })

  test('round trip: an envelope signed by the proxy verifies against only the fetched keys', async () => {
    const signingKey = await getAttestationSigningKey()
    const payload = new TextEncoder().encode(JSON.stringify({ hello: 'aupm' }))
    const envelope = await signEnvelope(payload, 'application/vnd.aupm.test+json', signingKey)

    const res = await app.request('/.well-known/aupm-keys.json')
    expect(res.status).toBe(200)
    const fetchedKeys = (await res.json()) as VerificationKey[]

    const verified = await verifyEnvelope(envelope, fetchedKeys)
    expect(verified).toBe(true)
  })
})
describe('discovery routes', () => {
  const ISSUER_ORIGIN = 'https://aupm-verify.invalid'
  const donateHeaders: Record<string, string>[] = [{}, { 'X-AuPM-Donate': '1' }]

  test.each(donateHeaders)('both routes answer 200 and never reach npm (%j)', async (headers) => {
    const spy = vi.spyOn(globalThis, 'fetch')
    const descriptor = await app.request('/.well-known/x402', { headers })
    const llms = await app.request('/llms.txt', { headers })
    expect(descriptor.status).toBe(200)
    expect(descriptor.headers.get('content-type')).toContain('application/json')
    expect(llms.status).toBe(200)
    expect(llms.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  test('descriptor resources equal the paid route table', async () => {
    const { buildRoutes, LOCKFILE_ROUTE_KEY, SINGLE_ATTEST_ROUTE_KEY } = await import(
      './x402/routes.js'
    )
    const { BASE_DONATION_MICRO } = await import('./x402/multiplier.js')
    const routes = buildRoutes(FEE_PAYER)
    const body = (await (await app.request('/.well-known/x402')).json()) as {
      resources: Record<string, unknown>[]
      tags: string[]
    }
    expect(body.tags).toContain(TAG)
    const expected = ([LOCKFILE_ROUTE_KEY, SINGLE_ATTEST_ROUTE_KEY] as const).map((key) => {
      const [method, route] = key.split(' ')
      const accepts = routes[key].accepts as unknown as {
        network: string
        payTo: string
        extra: { asset: string }
      }
      return {
        url: `${ISSUER_ORIGIN}${route}`,
        method,
        network: accepts.network,
        asset: accepts.extra.asset,
        amount: String(BASE_DONATION_MICRO),
        payTo: accepts.payTo,
      }
    })
    const actual = body.resources.map(({ url, method, network, asset, amount, payTo }) => ({
      url,
      method,
      network,
      asset,
      amount,
      payTo,
    }))
    expect(actual).toEqual(expected)
    const keys = [LOCKFILE_ROUTE_KEY, SINGLE_ATTEST_ROUTE_KEY] as const
    keys.forEach((key, index) => {
      expect(body.resources[index]?.description).toContain(routes[key].description as string)
    })
    expect(body.resources[0]?.description).toContain('10,000 µUSDC per reviewed entry')
    expect(body.resources[0]?.description).toContain('0 reviewed entries: free')
  })

  test('llms.txt carries the split disclosure and the one price text', async () => {
    const { PRICE_TEXT, MIN_PRICE_TEXT, SPLIT_DISCLOSURE } = await import('./x402/routes.js')
    const text = await (await app.request('/llms.txt')).text()
    const { LOCKFILE_MAX_BYTES, LOCKFILE_MAX_ENTRIES } = await import('./attest/lockfile.js')
    expect(text.split(SPLIT_DISCLOSURE)).toHaveLength(2)
    expect(text).toContain(PRICE_TEXT)
    expect(text).toContain(`${ISSUER_ORIGIN}/.well-known/x402`)
    expect(text).toContain(`${ISSUER_ORIGIN}/.well-known/aupm-keys.json`)
    expect(text).toContain('GET /v1/attest?name=@babel/core&version=7.25.2')
    for (const required of [
      '/api/v1/status/',
      'X-AuPM-Donate: 0',
      'X-AuPM-Donate: 1',
      '--donate',
      'AUPM_DONOR_MNEMONIC',
      `${LOCKFILE_MAX_BYTES / (1024 * 1024)} MiB`,
      `${LOCKFILE_MAX_ENTRIES.toLocaleString('en-US')} entries`,
    ]) {
      expect(text).toContain(required)
    }
    const prices = text.match(/\$\d+\.\d+/g) ?? []
    expect(new Set(prices)).toEqual(new Set([PRICE_TEXT, MIN_PRICE_TEXT]))
  })

  test('front page links both discovery documents', async () => {
    const html = await (await app.request('/')).text()
    expect(html).toContain(
      `<link rel="alternate" type="text/markdown" href="${ISSUER_ORIGIN}/llms.txt">`,
    )
    expect(html).toContain(
      `<link rel="alternate" type="application/json" href="${ISSUER_ORIGIN}/.well-known/x402">`,
    )
  })
})

describe('x402 resource URL', () => {
  const ISSUER_ORIGIN = 'https://aupm-verify.invalid'

  function resourceUrl(res: Response): string {
    expect(res.status).toBe(402)
    const header = res.headers.get('PAYMENT-REQUIRED')
    const decoded = decodePaymentRequiredHeader(header as string) as unknown as {
      resource: { url: string }
    }
    return decoded.resource.url
  }

  test('lockfile route: resource URL uses the issuer origin for an http:// request', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('http://aupm-verify.invalid/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': {
            version: '2.1.3',
            resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    })
    expect(resourceUrl(res)).toBe(`${ISSUER_ORIGIN}/v1/attest/lockfile`)
  })

  test('single attest route: resource URL keeps the query and uses the issuer origin', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    const res = await app.request('http://internal.invalid:8080/v1/attest?name=ms&version=2.1.3')
    expect(resourceUrl(res)).toBe(`${ISSUER_ORIGIN}/v1/attest?name=ms&version=2.1.3`)
  })

  test('tarball route: resource URL uses the issuer origin', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request('http://aupm-verify.invalid/lodash/-/lodash-4.17.21.tgz', {
      headers: { 'X-AuPM-Donate': '1' },
    })
    expect(resourceUrl(res)).toBe(`${ISSUER_ORIGIN}/lodash/-/lodash-4.17.21.tgz`)
  })
})

describe('unmatched AuPM paths', () => {
  test('GET /v1/attest/lockfile answers 405 with Allow: POST', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    try {
      const res = await app.request('/v1/attest/lockfile')
      expect(res.status).toBe(405)
      expect(res.headers.get('Allow')).toBe('POST')
      const body = (await res.json()) as { error: string; message: string }
      expect(body.error).toBe('method not allowed')
      expect(body.message).toContain('package-lock.json')
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  test.each(['/v1/nope', '/api/nope', '/v1/attest/nope', '/api/v1/nope'])(
    '%s answers AuPM JSON 404 and never reaches npm',
    async (path) => {
      const spy = vi.spyOn(globalThis, 'fetch')
      try {
        const res = await app.request(path)
        expect(res.status).toBe(404)
        expect(res.headers.get('content-type')).toContain('application/json')
        expect(await res.json()).toEqual({ error: 'not found' })
        expect(spy).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
      }
    },
  )

  test('a packument still passes through to npm', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    try {
      const res = await app.request('/ms')
      expect(res.status).toBe(200)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})
// An empty request gets the 402 challenge for one
// reviewed package. Every other invalid request still gets 400 first.
describe('empty attestation request (402 first)', () => {
  type Challenge = {
    accepts: Array<{ amount?: string; asset?: string; extra?: Record<string, string> }>
    extensions?: Record<string, { info?: { name?: string } }>
  }

  const emptyRequests = [
    ['POST /v1/attest/lockfile', '/v1/attest/lockfile', { method: 'POST' }],
    ['GET /v1/attest', '/v1/attest', {}],
  ] as const

  test.each(emptyRequests)(
    '%s with no input: 402 for one reviewed package',
    async (_n, url, init) => {
      const res = await app.request(url, init)
      expect(res.status).toBe(402)
      const challenge = decodePaymentRequiredHeader(
        res.headers.get('PAYMENT-REQUIRED') as string,
      ) as unknown as Challenge
      const option = challenge.accepts[0]
      expect(option?.amount).toBe('10000')
      expect(option?.asset).toBe(USDC_ASA_ID)
      expect(option?.extra?.asset).toBe(USDC_ASA_ID)
      expect(option?.extra?.feePayer).toBe(FEE_PAYER)
      expect(option?.extra?.tag).toBe(TAG)
      expect(challenge.extensions?.['x402-merchant']?.info?.name).toBe('AuPM')
    },
  )

  test.each(['{}', '  {} ', '\n', '{\r\n\t}', ' \t\r\n'])(
    'POST /v1/attest/lockfile with body %j: 402 for one reviewed package',
    async (body) => {
      const res = await app.request('/v1/attest/lockfile', { method: 'POST', body })
      expect(res.status).toBe(402)
      const challenge = decodePaymentRequiredHeader(
        res.headers.get('PAYMENT-REQUIRED') as string,
      ) as unknown as Challenge
      const option = challenge.accepts[0]
      expect(option?.amount).toBe('10000')
      expect(option?.extra?.asset).toBe(USDC_ASA_ID)
      expect(option?.extra?.feePayer).toBe(FEE_PAYER)
      expect(option?.extra?.tag).toBe(TAG)
      expect(challenge.extensions?.['x402-merchant']?.info?.name).toBe('AuPM')
    },
  )

  test('POST /v1/attest/lockfile with body {} and X-AuPM-Donate: 0: 400, never 402', async () => {
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      body: '{}',
      headers: { 'X-AuPM-Donate': '0' },
    })
    expect(res.status).toBe(400)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test.each(['null', '[]', '{"lockfileVersion":1}', '{"a":1}', '{} x', '{'])(
    'POST /v1/attest/lockfile with body %j: 400, never 402',
    async (body) => {
      const res = await app.request('/v1/attest/lockfile', { method: 'POST', body })
      expect(res.status).toBe(400)
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    },
  )

  test('POST /v1/attest/lockfile paid retry with body {}: 400 and never settled', async () => {
    const settle = vi.fn(stubSuccessFacilitatorClient().settle)
    const client = { ...stubSuccessFacilitatorClient(), settle }
    const { httpServer: paidHttpServer } = buildHttpServer(client, FEE_PAYER)
    const paidApp = createApp(paidHttpServer)
    const url = '/v1/attest/lockfile'

    const unpaid = await paidApp.request(url, { method: 'POST', body: '{}' })
    expect(unpaid.status).toBe(402)
    const challenge = decodePaymentRequiredHeader(
      unpaid.headers.get('PAYMENT-REQUIRED') as string,
    ) as unknown as Challenge
    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: challenge.accepts[0],
      payload: {},
    } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0])

    const paid = await paidApp.request(url, {
      method: 'POST',
      body: '{}',
      headers: { 'PAYMENT-SIGNATURE': paymentSignature },
    })
    expect(paid.status).toBe(400)
    expect(settle).not.toHaveBeenCalled()
  })

  test.each(emptyRequests)('%s with X-AuPM-Donate: 0: 400, never 402', async (_n, url, init) => {
    const res = await app.request(url, { ...init, headers: { 'X-AuPM-Donate': '0' } })
    expect(res.status).toBe(400)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('a non-empty malformed lockfile body: 400, never 402', async () => {
    const res = await app.request('/v1/attest/lockfile', { method: 'POST', body: '{ not json' })
    expect(res.status).toBe(400)
  })

  test.each(['?name=ms', '?version=2.1.3'])('GET /v1/attest%s: 400, never 402', async (query) => {
    const res = await app.request(`/v1/attest${query}`)
    expect(res.status).toBe(400)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('a zero-coverage lockfile stays free', async () => {
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      body: JSON.stringify({ lockfileVersion: 3, packages: {} }),
    })
    expect(res.status).toBe(200)
  })

  test.each(emptyRequests)('%s paid retry: 400 and never settled', async (_n, url, init) => {
    const settle = vi.fn(stubSuccessFacilitatorClient().settle)
    const client = { ...stubSuccessFacilitatorClient(), settle }
    const { httpServer: paidHttpServer } = buildHttpServer(client, FEE_PAYER)
    const paidApp = createApp(paidHttpServer)

    const unpaid = await paidApp.request(url, init)
    expect(unpaid.status).toBe(402)
    const challenge = decodePaymentRequiredHeader(
      unpaid.headers.get('PAYMENT-REQUIRED') as string,
    ) as unknown as Challenge
    const paymentSignature = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: challenge.accepts[0],
      payload: {},
    } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0])

    const paid = await paidApp.request(url, {
      ...init,
      headers: { 'PAYMENT-SIGNATURE': paymentSignature },
    })
    expect(paid.status).toBe(400)
    expect(settle).not.toHaveBeenCalled()
  })
})

// L17a: a yarn classic yarn.lock on the lockfile route.
describe('POST /v1/attest/lockfile with a yarn classic yarn.lock', () => {
  const URL_PATH = '/v1/attest/lockfile'
  const YARN_HEADER = '# yarn lockfile v1\n\n'

  function yarnBlock(name: string, integrity: string, resolvedHost = 'registry.yarnpkg.com') {
    return (
      `${name}@^1.0.0:\n  version "1.0.0"\n` +
      `  resolved "https://${resolvedHost}/${name}/-/${name}-1.0.0.tgz#abc"\n` +
      `  integrity ${integrity}\n`
    )
  }

  function yarnLock(blocks: string[]) {
    return `${YARN_HEADER}${blocks.join('\n')}`
  }

  function post(body: string, headers: Record<string, string> = {}, application = app) {
    return application.request(URL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', ...headers },
      body,
    })
  }

  function review(...names: string[]) {
    for (const name of names) {
      setStatus(name, '1.0.0', 'COMMUNITY_REVIEWED', null, null, REVIEWED_INTEGRITY)
    }
  }

  async function statementOf(res: Response) {
    const body = (await res.json()) as { attestation: { payload: string }; summary: unknown }
    return JSON.parse(Buffer.from(body.attestation.payload, 'base64').toString('utf8')) as {
      subject: Array<{ name: string; digest: { sha256: string } }>
      predicate: {
        format: string
        packages: Array<{ name: string; tier: string }>
        withheld: number
      }
    }
  }

  test('3 reviewed entries quote 3,000 microUSDC; 402 without payment', async () => {
    review('pkg-a', 'pkg-b', 'pkg-c')
    const res = await post(
      yarnLock(['pkg-a', 'pkg-b', 'pkg-c', 'pkg-d'].map((n) => yarnBlock(n, REVIEWED_INTEGRITY))),
    )
    expect(res.status).toBe(402)
    const required = decodePaymentRequiredHeader(
      res.headers.get('PAYMENT-REQUIRED') as string,
    ) as unknown as { accepts: Array<{ amount?: string }> }
    expect(required.accepts[0]?.amount).toBe('30000')
  })

  test('0 reviewed entries is a free 200 with subject yarn.lock and the body sha256', async () => {
    const body = yarnLock([yarnBlock('pkg-a', REVIEWED_INTEGRITY)])
    const res = await post(body)
    expect(res.status).toBe(200)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    const statement = await statementOf(res)
    expect(statement.subject[0]?.name).toBe('yarn.lock')
    expect(statement.subject[0]?.digest.sha256).toBe(
      createHash('sha256').update(body).digest('hex'),
    )
    expect(statement.predicate.format).toBe('yarn-classic')
  })

  test('X-AuPM-Donate: 0 is a free partial that keeps INTEGRITY_MISMATCH and UNRESOLVABLE', async () => {
    review('pkg-a', 'pkg-bad')
    const res = await post(
      yarnLock([
        yarnBlock('pkg-a', REVIEWED_INTEGRITY),
        yarnBlock('pkg-bad', `sha512-${'B'.repeat(86)}==`),
        yarnBlock('pkg-evil', REVIEWED_INTEGRITY, 'registry.npmjs.org.evil.com'),
      ]),
      { 'X-AuPM-Donate': '0' },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    const { predicate } = await statementOf(res)
    const tiers = Object.fromEntries(predicate.packages.map((p) => [p.name, p.tier]))
    expect(tiers).toEqual({ 'pkg-bad': 'INTEGRITY_MISMATCH', 'pkg-evil': 'UNRESOLVABLE' })
    expect(predicate.withheld).toBe(1)
  })

  test('a reviewed entry with a missing integrity is charged for nothing and listed', async () => {
    review('pkg-a')
    const res = await post(
      yarnLock([
        `pkg-a@^1.0.0:\n  version "1.0.0"\n  resolved "https://registry.npmjs.org/a.tgz"\n`,
      ]),
    )
    expect(res.status).toBe(200)
    const { predicate } = await statementOf(res)
    expect(predicate.packages).toEqual([expect.objectContaining({ tier: 'INTEGRITY_MISMATCH' })])
  })

  test('a berry body is a 400 that names the accepted formats', async () => {
    const res = await post('__metadata:\n  version: 8\n\n"a@npm:1":\n  version: 1.0.0\n')
    expect(res.status).toBe(400)
    const { error } = (await res.json()) as { error: string }
    expect(error).toContain('yarn.lock v1')
    expect(error).toContain('pnpm-lock.yaml')
    expect(error).toContain('package-lock.json')
  })

  test('the classic header with a berry marker is a 400', async () => {
    const res = await post(`${YARN_HEADER}__metadata:\n  version: 8\n`)
    expect(res.status).toBe(400)
  })

  test('the header text outside the comment block takes the JSON path', async () => {
    const res = await post('a@1:\n  version "1"\n# yarn lockfile v1\n')
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('lockfile is not valid JSON')
  })

  test('a malformed classic lockfile is a 400 with a line number, never JSON fallback', async () => {
    const res = await post(`${YARN_HEADER}a@1:\n  integrity sha512-x\n`)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('line 3')
  })

  test('a text/plain JSON body keeps the JSON path', async () => {
    review('ms')
    const res = await post(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/ms/-/ms-1.0.0.tgz',
            integrity: REVIEWED_INTEGRITY,
          },
        },
      }),
    )
    expect(res.status).toBe(402)
  })

  test('a body over the byte cap is 413', async () => {
    const res = await post(`${YARN_HEADER}${' '.repeat(2 * 1024 * 1024)}`)
    expect(res.status).toBe(413)
  })

  test.each([
    ['too_complex', 422, null],
    ['busy', 503, '3'],
  ] as const)('a %s parse is %i before any 402', async (kind, status, retryAfter) => {
    review('pkg-a')
    const { httpServer: server } = buildHttpServer(stubFacilitatorClient(), FEE_PAYER)
    const seamApp = createApp(server, { yamlParser: async () => ({ kind }) })
    const res = await post(yarnLock([yarnBlock('pkg-a', REVIEWED_INTEGRITY)]), {}, seamApp)
    expect(res.status).toBe(status)
    expect(res.headers.get('Retry-After')).toBe(retryAfter)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })
})

describe('donor multiplier', () => {
  const MULTIPLIER = 'X-AuPM-Multiplier'

  async function quotedAmount(res: Response): Promise<string | undefined> {
    expect(res.status).toBe(402)
    const header = res.headers.get('PAYMENT-REQUIRED')
    const required = decodePaymentRequiredHeader(header as string) as unknown as {
      accepts: Array<{ amount?: string }>
    }
    return required.accepts[0]?.amount
  }

  function lockfileRequest(names: string[], headers: Record<string, string> = {}) {
    const packages = Object.fromEntries(
      names.map((name) => [
        `node_modules/${name}`,
        {
          version: '1.0.0',
          resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
          integrity: REVIEWED_INTEGRITY,
        },
      ]),
    )
    return app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ lockfileVersion: 3, packages }),
    })
  }

  function review(...names: string[]) {
    for (const name of names) {
      setStatus(name, '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID', REVIEWED_INTEGRITY)
    }
  }

  const tarballPath = '/lodash/-/lodash-4.17.21.tgz'

  test.each([
    [undefined, '10000'],
    ['1', '1000'],
    ['10', '10000'],
    ['1000', '1000000'],
  ])('reviewed tarball with donate and multiplier %s quotes %s', async (tenths, amount) => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const headers: Record<string, string> = { 'X-AuPM-Donate': '1' }
    if (tenths !== undefined) headers[MULTIPLIER] = tenths
    expect(await quotedAmount(await app.request(tarballPath, { headers }))).toBe(amount)
  })

  test.each([
    [undefined, '10000'],
    ['1', '1000'],
    ['10', '10000'],
    ['1000', '1000000'],
  ])('single attest with multiplier %s quotes %s', async (tenths, amount) => {
    review('ms')
    const headers: Record<string, string> = tenths === undefined ? {} : { [MULTIPLIER]: tenths }
    const res = await app.request('/v1/attest?name=ms&version=1.0.0', { headers })
    expect(await quotedAmount(res)).toBe(amount)
  })

  test.each([
    [undefined, '30000'],
    ['1', '3000'],
    ['10', '30000'],
    ['1000', '3000000'],
  ])('lockfile with 3 reviewed entries and multiplier %s quotes %s', async (tenths, amount) => {
    review('pkg-a', 'pkg-b', 'pkg-c')
    const headers: Record<string, string> = tenths === undefined ? {} : { [MULTIPLIER]: tenths }
    const res = await lockfileRequest(['pkg-a', 'pkg-b', 'pkg-c'], headers)
    expect(await quotedAmount(res)).toBe(amount)
  })

  test('the 402 keeps the explicit asset, fee payer and tag at a multiplied price', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request(tarballPath, {
      headers: { 'X-AuPM-Donate': '1', [MULTIPLIER]: '100' },
    })
    expect(res.status).toBe(402)
    const required = decodePaymentRequiredHeader(
      res.headers.get('PAYMENT-REQUIRED') as string,
    ) as unknown as { accepts: Array<{ extra?: Record<string, string> }> }
    expect(required.accepts[0]?.extra).toMatchObject({
      asset: USDC_ASA_ID,
      feePayer: FEE_PAYER,
      tag: TAG,
    })
  })

  const BAD = ['0', '1001', '01', '+5', '1.5', '', 'abc']

  test.each(BAD)('reviewed tarball with donate and multiplier %j: 400, no 402', async (raw) => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const res = await app.request(tarballPath, {
      headers: { 'X-AuPM-Donate': '1', [MULTIPLIER]: raw },
    })
    expect(res.status).toBe(400)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    expect(((await res.json()) as { error: string }).error).toContain('1 to 1000')
  })

  test.each(BAD)('single attest with multiplier %j: 400', async (raw) => {
    review('ms')
    const res = await app.request('/v1/attest?name=ms&version=1.0.0', {
      headers: { [MULTIPLIER]: raw },
    })
    expect(res.status).toBe(400)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test.each(BAD)('lockfile with a reviewed entry and multiplier %j: 400', async (raw) => {
    review('pkg-a')
    const res = await lockfileRequest(['pkg-a'], { [MULTIPLIER]: raw })
    expect(res.status).toBe(400)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('free paths ignore a bad multiplier', async () => {
    review('ms')
    const bad = { [MULTIPLIER]: 'abc' }
    // Unreviewed tarball with donate: free.
    const unreviewed = await app.request('/never-reviewed/-/never-reviewed-1.0.0.tgz', {
      headers: { 'X-AuPM-Donate': '1', ...bad },
    })
    expect(unreviewed.status).not.toBe(400)
    expect(unreviewed.status).not.toBe(402)
    // Reviewed tarball without donate: free.
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const noDonate = await app.request(tarballPath, { headers: bad })
    expect(noDonate.status).not.toBe(400)
    expect(noDonate.status).not.toBe(402)
    // Single attest: unreviewed, and reviewed with donate 0.
    const single = await app.request('/v1/attest?name=unknown-pkg&version=1.0.0', { headers: bad })
    expect(single.status).toBe(200)
    const partial = await app.request('/v1/attest?name=ms&version=1.0.0', {
      headers: { 'X-AuPM-Donate': '0', ...bad },
    })
    expect(partial.status).toBe(200)
    // Lockfile: zero reviewed entries, and a partial attestation.
    const zero = await lockfileRequest(['not-reviewed-x'], bad)
    expect(zero.status).toBe(200)
    const lockPartial = await lockfileRequest(['ms'], { 'X-AuPM-Donate': '0', ...bad })
    expect(lockPartial.status).toBe(200)
  })

  test('a multiplied paid tarball response reports base, multiplier and total', async () => {
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null)
    const paidServer = buildHttpServer(
      stubSuccessFacilitatorClient('MULT-TX-100'),
      FEE_PAYER,
    ).httpServer
    const paidApp = createApp(paidServer)
    const headers = { 'X-AuPM-Donate': '1', [MULTIPLIER]: '100' }
    const challenge = await paidApp.request(tarballPath, { headers })
    const required = decodePaymentRequiredHeader(
      challenge.headers.get('PAYMENT-REQUIRED') as string,
    )
    const option = (required as unknown as { accepts: unknown[] }).accepts[0]
    const signature = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: option,
      payload: {},
    } as unknown as Parameters<typeof encodePaymentSignatureHeader>[0])
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('tgz'))
    try {
      const res = await paidApp.request(tarballPath, {
        headers: { ...headers, 'PAYMENT-SIGNATURE': signature },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-AuPM-Price-Base')).toBe('10000')
      expect(res.headers.get('X-AuPM-Multiplier')).toBe('100')
      expect(res.headers.get('X-AuPM-Price-Total')).toBe('100000')
      const rows = getAccrualsForTxid('MULT-TX-100')
      expect(rows.reduce((sum, row) => sum + row.amount_micro, 0)).toBe(100_000)
    } finally {
      spy.mockRestore()
    }
  })
})
