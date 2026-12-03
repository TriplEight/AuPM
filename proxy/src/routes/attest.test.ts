// proxy/src/routes/attest.test.ts
//
// Exercises buildAttestRoutes()'s pre-middlewares and paid handlers directly,
// chained in one Hono route registration per route (pre-middleware, then
// handler) — the same composition app.ts uses around the real x402 payment
// gate, minus the gate itself. That lets these tests assert on the
// attestation logic this work item owns without fabricating a signed AVM
// payment payload, which is the real gate's job and out of this file's
// scope (see proxy/src/app.test.ts and proxy/src/x402/server.test.ts for
// gate-ordering coverage).

// CAUTION: this file gets its own SQLite file via SQLITE_PATH, set before
// the dynamic imports below (same trick as proxy/src/claims/ledger.test.ts).
// Without per-file isolation, vitest's parallel test files race on the same
// physical database and writes from one file can be wiped by another file's
// beforeEach mid-test.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import algosdk from 'algosdk'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Attribution } from '../attest/attribution.js'
import type { Envelope, Statement } from '../attest/dsse.js'
import { verifyEnvelope } from '../attest/dsse.js'
import { loadSigningKey, type SigningKey } from '../attest/keys.js'
import { LOCKFILE_MAX_BYTES, LOCKFILE_MAX_YAML_BYTES } from '../attest/lockfile.js'
import { createRateLimiter } from '../attest/ratelimit.js'
import type { AttestRoutesOptions } from './attest.js'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-attest-routes-test-${randomUUID()}.db`)

const { default: db } = await import('../db.js')
const { setStatus } = await import('../status.js')
const { buildAttestRoutes } = await import('./attest.js')
const { upsertMaintainer } = await import('../claims/ledger.js')

type AppVariables = {
  attribution?: Attribution
}

const encoder = new TextEncoder()

// A genuine 64-byte sha512 digest (of the literal bytes "aupm-fixture-a"),
// base64- and hex-encoded. Used wherever a test exercises the single-attest
// route's integrityToHex(), which — since defect 1's fix — requires exactly
// 64 decoded bytes; "sha512-abc" (2 decoded bytes) no longer qualifies.
const SHA512_FIXTURE_B64 =
  'sha512-woVySPvFReXAMKkabXRPwlpLqzuKQlszC5GnMBpbIlR3rAXNdnFRpcUVM4jur+wGgRm5uTSsqOXyp/JFF1PHqQ=='
const SHA512_FIXTURE_HEX =
  'c2857248fbc545e5c030a91a6d744fc25a4bab3b8a425b330b91a7301a5b225477ac05cd767151a5c5153388eeafec068119b9b934aca8e5f2a7f2451753c7a9'

function npmEntry(version: string, integrity = 'sha512-abc') {
  return {
    version,
    resolved: `https://registry.npmjs.org/pkg/-/pkg-${version}.tgz`,
    integrity,
  }
}

function decodeStatement(envelope: Envelope): Statement {
  return JSON.parse(new TextDecoder().decode(algosdk.base64ToBytes(envelope.payload))) as Statement
}

// Drives app.request() with a distinguishable simulated TCP peer, the way
// @hono/node-server's real getConnInfo() reads one: bindings.incoming.
// socket.remoteAddress (see @hono/node-server/dist/conninfo.mjs). Hono's
// request() forwards its third argument straight through to `c.env`
// (hono-base.js #dispatch -> new Context(..., { env })), so this is not a
// stub of clientIp() itself — it exercises the real getConnInfo() call
// against a fabricated (but shaped exactly like the real thing) env, the
// same route production traffic takes under serve().
function requestWithSocket(
  app: Hono<{ Variables: AppVariables }>,
  input: string,
  remoteAddress: string,
  init?: RequestInit,
) {
  return app.request(input, init, {
    incoming: { socket: { remoteAddress, remotePort: 0, remoteFamily: 'IPv4' } },
  })
}

let signingKey: SigningKey

beforeEach(async () => {
  db.exec('DELETE FROM audit_status')
  db.exec('DELETE FROM maintainers')
  signingKey = await loadSigningKey(crypto.getRandomValues(new Uint8Array(32)))
})

function buildTestApp(options: Partial<AttestRoutesOptions> = {}) {
  const attest = buildAttestRoutes({
    getSigningKey: options.getSigningKey ?? (async () => signingKey),
    rateLimiter: options.rateLimiter,
    lockfileRequestRateLimiter: options.lockfileRequestRateLimiter,
    integrityLookup: options.integrityLookup,
    yamlParser: options.yamlParser,
  })

  let capturedAttribution: Attribution | undefined
  const app = new Hono<{ Variables: AppVariables }>()

  app.use('/v1/attest/lockfile', async (c, next) => {
    await next()
    capturedAttribution = c.get('attribution')
  })
  app.post('/v1/attest/lockfile', attest.lockfilePreMiddleware, attest.lockfileHandler)

  app.use('/v1/attest', async (c, next) => {
    await next()
    capturedAttribution = c.get('attribution')
  })
  app.get('/v1/attest', attest.singleAttestPreMiddleware, attest.singleAttestHandler)

  return { app, getAttribution: () => capturedAttribution }
}

describe('POST /v1/attest/lockfile', () => {
  test('a lockfile with at least one reviewed package returns an envelope that verifies', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { summary: unknown; attestation: Envelope }
    const ok = await verifyEnvelope(body.attestation, [
      { keyid: signingKey.keyid, publicKey: signingKey.publicKey },
    ])
    expect(ok).toBe(true)
  })

  test('predicate.packages excludes unreviewed entries: 1 reviewed + 200 unreviewed', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const packages: Record<string, unknown> = { 'node_modules/ms': npmEntry('2.1.3') }
    for (let i = 0; i < 200; i++) {
      packages[`node_modules/unreviewed-pkg-${i}`] = npmEntry('1.0.0')
    }
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lockfileVersion: 3, packages }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      summary: { reviewed: number; unreviewed: number }
      attestation: Envelope
    }
    expect(body.summary.unreviewed).toBe(200)
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { packages: unknown[] }
    expect(predicate.packages).toHaveLength(1)
  })

  test('predicate.absentMeans equals UNREVIEWED', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null)
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    })

    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { absentMeans: string }
    expect(predicate.absentMeans).toBe('UNREVIEWED')
  })

  test('a zero-coverage lockfile returns 200 with no 402 and no payment header', async () => {
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    })

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull()
    const body = (await res.json()) as { attestation: Envelope }
    expect(body.attestation).toBeDefined()
    expect(getAttribution()).toEqual({ route: 'lockfile', priceMicro: 0, packages: [] })
  })

  test('a malformed lockfile (bad JSON) returns 400 without settlement', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    })
    expect(res.status).toBe(400)
  })

  test('an empty body reaches the handler, which answers 400', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', { method: 'POST' })
    expect(res.status).toBe(400)
  })

  // The empty-body check is synchronous, so a test timeout cannot interrupt a
  // slow pattern. The test measures the time instead. The old quadratic pattern
  // needed about 4 s for this body; the linear one needs under 1 ms.
  test('a long run of whitespace plus one other character answers 400 quickly', async () => {
    const { app } = buildTestApp()
    const started = performance.now()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `${' \t\r\n'.repeat(10_000)}x`,
    })
    expect(res.status).toBe(400)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test('whitespace around an empty object is still an empty request', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: ' \n { \t } \r\n',
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'request body is empty: send a package-lock.json or a pnpm-lock.yaml',
    })
  })

  test('lockfileVersion 1 returns 400', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lockfileVersion: 1, packages: {} }),
    })
    expect(res.status).toBe(400)
  })

  test('more than 10,000 entries returns 400', async () => {
    const packages: Record<string, unknown> = {}
    for (let i = 0; i < 10_001; i++) {
      packages[`node_modules/pkg${i}`] = npmEntry('1.0.0')
    }
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lockfileVersion: 3, packages }),
    })
    expect(res.status).toBe(400)
  })

  test('an integrity mismatch reports tier INTEGRITY_MISMATCH, never COMMUNITY_REVIEWED', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null)
    setStatus('tampered', '1.0.0', 'COMMUNITY_REVIEWED', null, null)
    const { app } = buildTestApp({
      integrityLookup: (pkg, version) =>
        pkg === 'tampered' && version === '1.0.0' ? 'sha512-known-good' : null,
    })

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': npmEntry('2.1.3'),
          'node_modules/tampered': npmEntry('1.0.0', 'sha512-tampered-hash'),
        },
      }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as {
      packages: { name: string; tier: string }[]
    }
    const tampered = predicate.packages.find((p) => p.name === 'tampered')
    expect(tampered?.tier).toBe('INTEGRITY_MISMATCH')
    expect(tampered?.tier).not.toBe('COMMUNITY_REVIEWED')
  })

  test('a git resolved entry reports UNRESOLVABLE', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null)
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/ms': npmEntry('2.1.3'),
          'node_modules/gitdep': {
            version: '1.0.0',
            resolved: 'git+https://github.com/example/gitdep.git#abc',
          },
        },
      }),
    })

    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { packages: { name: string; tier: string }[] }
    expect(predicate.packages.find((p) => p.name === 'gitdep')?.tier).toBe('UNRESOLVABLE')
  })

  test('subject sha256 equals the sha256 of the exact request body bytes', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null)
    const { app } = buildTestApp()
    const bodyString = JSON.stringify({
      lockfileVersion: 3,
      packages: { 'node_modules/ms': npmEntry('2.1.3') },
    })

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bodyString,
    })

    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const expected = createHash('sha256').update(encoder.encode(bodyString)).digest('hex')
    expect(statement.subject[0]?.digest.sha256).toBe(expected)
  })

  test('the free path returns 429 after the configured cap', async () => {
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })
    const zeroCoverageBody = JSON.stringify({
      lockfileVersion: 3,
      packages: { 'node_modules/ms': npmEntry('2.1.3') },
    })

    const first = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      body: zeroCoverageBody,
    })
    expect(first.status).toBe(200)

    const second = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      body: zeroCoverageBody,
    })
    expect(second.status).toBe(429)
  })

  test('a paid response sets attribution with the correct priceMicro and reviewed packages', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    })

    expect(res.status).toBe(200)
    const attribution = getAttribution()
    expect(attribution).toBeDefined()
    expect(attribution?.route).toBe('lockfile')
    expect(attribution?.priceMicro).toBe(10_000) // 10,000 microUSDC (x1) x 1 reviewed entry
    // No `reviewer` login stored on the row (only the on-chain `auditor_addr`
    // was set): the auditor identity must be null, never the Algorand
    // address — the ledger keys strictly on `github:<login>` and could never
    // find it under an address (defect: a stranded, unmatchable accrual).
    expect(attribution?.packages).toEqual([{ pkg: 'ms', version: '2.1.3', auditor: null }])
  })

  test('attribution.auditor is "github:<login>" from the reviewer column, never the auditor_addr', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc', 'alice')
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    })

    expect(res.status).toBe(200)
    const attribution = getAttribution()
    expect(attribution?.packages).toEqual([
      { pkg: 'ms', version: '2.1.3', auditor: 'github:alice' },
    ])
    // predicate.packages[].reviewer must carry the same identity, never a
    // raw Algorand address (the lockfile statement shape).
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { packages: { reviewer: string | null }[] }
    expect(predicate.packages[0]?.reviewer).toBe('github:alice')
    expect(predicate.packages[0]?.reviewer).not.toBe('AUDITOR_ADDR')
  })
})

// `X-AuPM-Donate: 0` on a lockfile with
// reviewed content returns a free partial attestation, before the payment
// gate. Every reviewed entry whose integrity matches is left out of
// predicate.packages and counted in predicate.withheld. An
// INTEGRITY_MISMATCH or UNRESOLVABLE entry is never withheld.
describe('POST /v1/attest/lockfile: partial attestation (X-AuPM-Donate: 0)', () => {
  function mixedLockfileBody() {
    return JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/ms': npmEntry('2.1.3', 'sha512-abc'),
        'node_modules/lodash': npmEntry('4.17.21', 'sha512-def'),
        'node_modules/tampered': npmEntry('1.0.0', 'sha512-bad'),
        'node_modules/gitdep': {
          version: '1.0.0',
          resolved: 'git+https://github.com/example/gitdep.git#abc',
        },
      },
    })
  }

  function seedMixedStatuses() {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, 'sha512-abc')
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null, 'sha512-def')
    setStatus('tampered', '1.0.0', 'COMMUNITY_REVIEWED', null, null, 'sha512-good')
  }

  test('withholds the 2 matching-reviewed entries, lists the mismatch and the unresolvable one', async () => {
    seedMixedStatuses()
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-AuPM-Donate': '0' },
      body: mixedLockfileBody(),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as {
      withheld: number
      absentMeans: string
      packages: { name: string; tier: string }[]
    }
    expect(predicate.withheld).toBe(2)
    expect(predicate.absentMeans).toBe('UNREVIEWED_OR_WITHHELD')
    expect(predicate.packages).toHaveLength(2)
    expect(predicate.packages.find((p) => p.name === 'tampered')?.tier).toBe('INTEGRITY_MISMATCH')
    expect(predicate.packages.find((p) => p.name === 'gitdep')?.tier).toBe('UNRESOLVABLE')
    expect(predicate.packages.find((p) => p.name === 'ms')).toBeUndefined()
    expect(predicate.packages.find((p) => p.name === 'lodash')).toBeUndefined()
  })

  test('a full attestation (no donate header) has withheld: 0 and drops the removed appId field', async () => {
    seedMixedStatuses()
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: mixedLockfileBody(),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as {
      withheld: number
      packages: { name: string }[]
    }
    expect(predicate.withheld).toBe(0)
    expect(predicate.packages).toHaveLength(4)
    // Split so this file never contains the removed field's literal name.
    const removedField = ['registry', 'AppId'].join('')
    expect(JSON.stringify(statement)).not.toContain(removedField)
  })

  test('the partial path shares the free-path rate limiter with the zero-coverage path', async () => {
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })
    seedMixedStatuses()

    const zeroCoverage = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.44' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/unreviewed-only': npmEntry('1.0.0') },
      }),
    })
    expect(zeroCoverage.status).toBe(200)

    const partial = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.44',
        'X-AuPM-Donate': '0',
      },
      body: mixedLockfileBody(),
    })
    expect(partial.status).toBe(429)
  })
})

// A stream instrumented to record whether anything ever acquired a reader
// on it — used to prove a pre-middleware returns before the body is read at
// all, not merely before it finishes.
//
// CAUTION: a ReadableStream's `pull()` fires once automatically, to
// pre-fill its internal queue, even when nothing ever calls `getReader()`
// on it — that firing is not evidence anything read the body. `getReader()`
// — which readLimitedBody() must call to read even one byte — is the real
// signal.
function neverReadStream(): { stream: ReadableStream<Uint8Array>; wasRead: () => boolean } {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(encoder.encode('{}'))
      controller.close()
    },
  })
  let read = false
  const originalGetReader = stream.getReader.bind(stream)
  stream.getReader = ((...args: Parameters<typeof stream.getReader>) => {
    read = true
    return originalGetReader(...args)
  }) as typeof stream.getReader
  return { stream, wasRead: () => read }
}

describe('POST /v1/attest/lockfile: body size cap', () => {
  // A stream that emits `totalBytes` across small chunks, and records both
  // how many bytes it actually handed out and whether it was cancelled —
  // used to prove a hard read cap stops mid-stream, never draining a body
  // that has no truthful Content-Length to reject up front.
  function boundedChunkStream(
    totalBytes: number,
    chunkSize = 64 * 1024,
  ): { stream: ReadableStream<Uint8Array>; bytesSent: () => number; wasCancelled: () => boolean } {
    let sent = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalBytes) {
          controller.close()
          return
        }
        const size = Math.min(chunkSize, totalBytes - sent)
        controller.enqueue(new Uint8Array(size))
        sent += size
      },
      cancel() {
        cancelled = true
      },
    })
    return { stream, bytesSent: () => sent, wasCancelled: () => cancelled }
  }

  test('an oversized Content-Length is rejected before the body is read', async () => {
    const { app } = buildTestApp()
    const { stream, wasRead } = neverReadStream()
    const init = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(LOCKFILE_MAX_BYTES + 1),
      },
      body: stream,
      duplex: 'half',
    } as unknown as RequestInit

    const res = await app.request('/v1/attest/lockfile', init)

    expect(res.status).toBe(413)
    expect(wasRead()).toBe(false)
  })

  test('a chunked body with no Content-Length exceeding the cap is rejected mid-stream', async () => {
    const { app } = buildTestApp()
    const totalBytes = LOCKFILE_MAX_BYTES + 5 * 1024 * 1024
    const { stream, bytesSent, wasCancelled } = boundedChunkStream(totalBytes)
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as unknown as RequestInit

    const res = await app.request('/v1/attest/lockfile', init)

    expect(res.status).toBe(413)
    // The reader was stopped well short of the full, lying body — never
    // buffered the whole thing before rejecting it.
    expect(bytesSent()).toBeLessThan(totalBytes)
    expect(wasCancelled()).toBe(true)
  })

  test('a small declared Content-Length that understates the real body is still rejected', async () => {
    const { app } = buildTestApp()
    const totalBytes = LOCKFILE_MAX_BYTES + 5 * 1024 * 1024
    const { stream, bytesSent, wasCancelled } = boundedChunkStream(totalBytes)
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '10' },
      body: stream,
      duplex: 'half',
    } as unknown as RequestInit

    const res = await app.request('/v1/attest/lockfile', init)

    expect(res.status).toBe(413)
    expect(bytesSent()).toBeLessThan(totalBytes)
    expect(wasCancelled()).toBe(true)
  })

  test('a malformed body within the size cap still returns 400, not 413', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    })
    expect(res.status).toBe(400)
  })
})

// Defect this pins: the free-path limiter (`rateLimiter` above) only guards
// the zero-coverage and partial branches — a lockfile with at least one
// reviewed entry never reached it, so a caller could spend server CPU (a
// parse, roughly 500 status lookups, and a signature) on every such request
// at no cost. `lockfileRequestRateLimiter` runs first, before the body is
// read at all, on every lockfile request regardless of coverage.
describe('POST /v1/attest/lockfile: per-request rate limit (paid and free paths alike)', () => {
  test('over the cap: 429, and the body is never read', async () => {
    const { app } = buildTestApp({
      lockfileRequestRateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }),
    })

    // Exhausts the one-request cap; the body content does not matter here.
    const first = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(first.status).not.toBe(429)

    const { stream, wasRead } = neverReadStream()
    const second = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as unknown as RequestInit)

    expect(second.status).toBe(429)
    expect(wasRead()).toBe(false)
  })

  test('over the cap on a priced (reviewed) lockfile: 429, never a 400 from parsing it', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app } = buildTestApp({
      lockfileRequestRateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }),
    })
    const priced = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    }

    const first = await app.request('/v1/attest/lockfile', priced)
    expect(first.status).not.toBe(429)

    // A malformed body would otherwise fail analyzeLockfile() with 400
    // (see the body-size-cap describe above); getting 429 instead proves
    // the limiter runs, and rejects, before that parse.
    const second = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    })
    expect(second.status).toBe(429)
  })

  test('the free-path limiter still applies on top of the per-request limiter', async () => {
    // The per-request limiter defaults to its own (much larger) cap, so
    // this isolates the free-path limiter's own, smaller cap.
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })
    const zeroCoverage = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    }

    const first = await app.request('/v1/attest/lockfile', zeroCoverage)
    expect(first.status).toBe(200)

    const second = await app.request('/v1/attest/lockfile', zeroCoverage)
    expect(second.status).toBe(429)
  })

  test('under both limits: a priced lockfile still proceeds past both pre-middlewares', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/ms': npmEntry('2.1.3') },
      }),
    })

    // buildTestApp chains the pre-middleware straight into the real
    // handler (no payment gate in this file — see proxy/src/app.test.ts
    // for the 402/429 ordering against the real gate); reaching 200 here
    // proves neither limiter blocked a within-cap, priced request.
    expect(res.status).toBe(200)
  })
})

describe('GET /v1/attest', () => {
  test('parses a scoped package name from query params', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest?name=@babel/core&version=7.25.2')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    expect(statement.subject[0]?.name).toBe('pkg:npm/@babel/core@7.25.2')
  })

  test('an empty request reaches the handler, which answers 400', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest')
    expect(res.status).toBe(400)
  })

  test('missing query params return 400', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest?name=ms')
    expect(res.status).toBe(400)
  })

  test('a paid response sets attribution for the single-attest route', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const attribution = getAttribution()
    expect(attribution?.route).toBe('single-attest')
    expect(attribution?.priceMicro).toBe(10_000)
    // No `reviewer` login stored (only auditor_addr): auditor must be null,
    // never the Algorand address the ledger cannot key on.
    expect(attribution?.packages).toEqual([{ pkg: 'ms', version: '2.1.3', auditor: null }])
  })

  test('attribution.auditor and predicate.reviewer are "github:<login>", never the auditor_addr', async () => {
    setStatus(
      'ms',
      '2.1.3',
      'COMMUNITY_REVIEWED',
      'AUDITOR_ADDR',
      'TXID1',
      SHA512_FIXTURE_B64,
      'bob',
    )
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const attribution = getAttribution()
    expect(attribution?.packages).toEqual([{ pkg: 'ms', version: '2.1.3', auditor: 'github:bob' }])
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { packages: { reviewer: string | null }[] }
    expect(predicate.packages[0]?.reviewer).toBe('github:bob')
    expect(predicate.packages[0]?.reviewer).not.toBe('AUDITOR_ADDR')
  })

  test('predicate.reviewScope comes from the stored review_scope column, never hardcoded null', async () => {
    setStatus(
      'ms',
      '2.1.3',
      'COMMUNITY_REVIEWED',
      'AUDITOR_ADDR',
      'TXID1',
      SHA512_FIXTURE_B64,
      'bob',
      'source read, no build',
    )
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { packages: { reviewScope: string | null }[] }
    expect(predicate.packages[0]?.reviewScope).toBe('source read, no build')
  })

  test('predicate.reviewScope is null when no review_scope is stored on the row', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as { packages: { reviewScope: string | null }[] }
    expect(predicate.packages[0]?.reviewScope).toBeNull()
  })

  test('the subject digest equals the lowercase hex decoding of the stored integrity, computed independently', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    // Independently computed: decode the base64 half of the fixture to hex,
    // never against attest.ts's own integrityToHex() output.
    const expectedHex = Buffer.from(SHA512_FIXTURE_B64.slice('sha512-'.length), 'base64').toString(
      'hex',
    )
    expect(expectedHex).toBe(SHA512_FIXTURE_HEX)
    expect(statement.subject[0]?.digest.sha512).toBe(expectedHex)
    expect(statement.subject[0]?.digest.sha512).not.toBe('')
  })

  test('an UNREVIEWED package returns 200, not 402, with a signed attestation and no attribution price', async () => {
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull()
    const body = (await res.json()) as { tier: string; attestation: Envelope }
    expect(body.tier).toBe('UNREVIEWED')
    const ok = await verifyEnvelope(body.attestation, [
      { keyid: signingKey.keyid, publicKey: signingKey.publicKey },
    ])
    expect(ok).toBe(true)
    expect(getAttribution()).toEqual({ route: 'single-attest', priceMicro: 0, packages: [] })
  })

  test('a paid-tier row with no stored integrity is treated as UNREVIEWED, never charged', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1')
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { tier: string }
    expect(body.tier).toBe('UNREVIEWED')
    expect(getAttribution()).toEqual({ route: 'single-attest', priceMicro: 0, packages: [] })
  })

  test('the free path returns 429 after the configured cap', async () => {
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })

    const first = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    expect(first.status).toBe(200)

    const second = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    expect(second.status).toBe(429)
  })

  // X-AuPM-Donate: 0 on a reviewed version
  // returns a free partial attestation, withholding the one entry this
  // route could otherwise sell.
  test('X-AuPM-Donate: 0 on a reviewed version returns 200 partial, withheld 1', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'X-AuPM-Donate': '0' },
    })

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(402)
    const body = (await res.json()) as { attestation: Envelope }
    const statement = decodeStatement(body.attestation)
    const predicate = statement.predicate as {
      withheld: number
      absentMeans: string
      packages: unknown[]
    }
    expect(predicate.withheld).toBe(1)
    expect(predicate.absentMeans).toBe('UNREVIEWED_OR_WITHHELD')
    expect(predicate.packages).toHaveLength(0)
    // The subject is not withheld, only predicate.packages —
    // a partial attestation still carries the real, known-good digest.
    expect(statement.subject[0]?.digest.sha512).toBe(SHA512_FIXTURE_HEX)
    expect(getAttribution()).toEqual({ route: 'single-attest', priceMicro: 0, packages: [] })
  })

  test('the partial path (X-AuPM-Donate: 0) shares the free-path rate limiter', async () => {
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)

    const first = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.11', 'X-AuPM-Donate': '0' },
    })
    expect(first.status).toBe(200)

    const second = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.11', 'X-AuPM-Donate': '0' },
    })
    expect(second.status).toBe(429)
  })
})

// A paid-tier row can carry a legacy sha1- integrity from before this route
// only spoke sha512-. isReviewedWithIntegrity() (status.ts) only checks for
// a non-null integrity, so it alone would still advertise this row as paid
// — and the paid handler would then always throw decoding it, charging the
// caller for a 500. Pins that the two agree: unusable integrity resolves to
// UNREVIEWED, same as a missing one.
describe('GET /v1/attest: integrity-format gating', () => {
  test('a row with sha1- integrity is not advertised as paid, and the route does not throw', async () => {
    setStatus('legacy-pkg', '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha1-deadbeef')
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=legacy-pkg&version=1.0.0')

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(500)
    const body = (await res.json()) as { tier: string; attestation: Envelope }
    expect(body.tier).toBe('UNREVIEWED')
    const ok = await verifyEnvelope(body.attestation, [
      { keyid: signingKey.keyid, publicKey: signingKey.publicKey },
    ])
    expect(ok).toBe(true)
    expect(getAttribution()).toEqual({ route: 'single-attest', priceMicro: 0, packages: [] })
  })

  test('a row with sha512- integrity still prices and still returns a signed statement', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { tier: string; attestation: Envelope }
    expect(body.tier).toBe('COMMUNITY_REVIEWED')
    const ok = await verifyEnvelope(body.attestation, [
      { keyid: signingKey.keyid, publicKey: signingKey.publicKey },
    ])
    expect(ok).toBe(true)
    expect(getAttribution()).toEqual({
      route: 'single-attest',
      priceMicro: 10_000,
      packages: [{ pkg: 'ms', version: '2.1.3', auditor: null }],
    })
  })
})

// A real sha512 digest is exactly 64 bytes. A stored integrity whose base64
// decodes to a different length must never be sold and signed as a valid
// digest.sha512 with integrityMatch: true (defect: integrityToHex() never
// checked the decoded length).
describe('GET /v1/attest: sha512 digest length gating', () => {
  test('a base64 payload decoding to fewer than 64 bytes is not advertised as paid', async () => {
    // "c2hvcnQ=" decodes to 5 bytes, never 64.
    setStatus(
      'short-digest-pkg',
      '1.0.0',
      'COMMUNITY_REVIEWED',
      'AUDITOR_ADDR',
      'TXID1',
      'sha512-c2hvcnQ=',
    )
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=short-digest-pkg&version=1.0.0')

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(500)
    const body = (await res.json()) as { tier: string }
    expect(body.tier).toBe('UNREVIEWED')
    expect(getAttribution()).toEqual({ route: 'single-attest', priceMicro: 0, packages: [] })
  })

  test('a base64 payload decoding to more than 64 bytes is not advertised as paid', async () => {
    // 70 decoded bytes, never 64.
    const longB64 =
      'o6KkdMCe6svHVhEQ+x/XaFtUuYZkI09Q5rHfLUNeVkcZ3ZpFub/Tou7ewxLDpBo8bElk2I0Zcgf2q7OBe85Uv5uzL9OLzQ=='
    expect(Buffer.from(longB64, 'base64')).toHaveLength(70)
    setStatus(
      'long-digest-pkg',
      '1.0.0',
      'COMMUNITY_REVIEWED',
      'AUDITOR_ADDR',
      'TXID1',
      `sha512-${longB64}`,
    )
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=long-digest-pkg&version=1.0.0')

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(500)
    const body = (await res.json()) as { tier: string }
    expect(body.tier).toBe('UNREVIEWED')
    expect(getAttribution()).toEqual({ route: 'single-attest', priceMicro: 0, packages: [] })
  })

  test('a genuine 64-byte digest still prices, and the emitted hex is the plain decoding', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app, getAttribution } = buildTestApp()

    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    const body = (await res.json()) as { tier: string; attestation: Envelope }
    expect(body.tier).toBe('COMMUNITY_REVIEWED')
    const statement = decodeStatement(body.attestation)
    expect(statement.subject[0]?.digest.sha512).toBe(SHA512_FIXTURE_HEX)
    expect(getAttribution()).toEqual({
      route: 'single-attest',
      priceMicro: 10_000,
      packages: [{ pkg: 'ms', version: '2.1.3', auditor: null }],
    })
  })
})

// Boundary test between this route and the free-tier rate limiter: a
// spoofable HTTP header must never be able to raise the cap. Pins the
// TRUST_PROXY gate (defect: X-Forwarded-For trusted unconditionally, so an
// attacker sending a fresh value on every request defeated the limiter that
// is the stated control against using the free path as an unpriced signing
// oracle).
describe('free-path rate limit: X-Forwarded-For trust boundary', () => {
  afterEach(() => {
    delete process.env.TRUST_PROXY
  })

  test('TRUST_PROXY unset: a different X-Forwarded-For on every request never raises the cap', async () => {
    delete process.env.TRUST_PROXY
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }) })

    const spoofedIps = ['198.51.100.1', '198.51.100.2', '198.51.100.3']
    const statuses: number[] = []
    for (const ip of spoofedIps) {
      const res = await app.request('/v1/attest?name=ms&version=2.1.3', {
        headers: { 'x-forwarded-for': ip },
      })
      statuses.push(res.status)
    }

    // All three requests collapse onto the same (untrusted) bucket, so the
    // cap of 2 is enforced regardless of the spoofed header value.
    expect(statuses).toEqual([200, 200, 429])
  })

  test('TRUST_PROXY=true: distinct trusted client IPs get independent caps', async () => {
    process.env.TRUST_PROXY = 'true'
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })

    const first = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.50' },
    })
    const second = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.51' },
    })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
  })

  test('TRUST_PROXY=true: a multi-hop header takes the rightmost (proxy-appended) entry, never the leftmost', async () => {
    process.env.TRUST_PROXY = 'true'
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })

    // The leftmost entry is attacker-supplied; only the last hop was
    // appended by the trusted proxy itself.
    const first = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': 'attacker-controlled, 203.0.113.99' },
    })
    expect(first.status).toBe(200)

    // A second request with a different attacker-supplied leftmost entry,
    // but the same trusted rightmost hop, must hit the same bucket.
    const second = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': 'different-attacker-value, 203.0.113.99' },
    })
    expect(second.status).toBe(429)
  })
})

// Boundary test for the same reason, pinned separately for X-Real-IP: a
// prior fix gated X-Forwarded-For behind TRUST_PROXY but left X-Real-IP
// trusted unconditionally, letting a caller rotate it for unlimited free
// signed attestations. clientIp() must decide both headers together.
describe('free-path rate limit: X-Real-IP trust boundary', () => {
  afterEach(() => {
    delete process.env.TRUST_PROXY
  })

  test('TRUST_PROXY unset: a different X-Real-IP on every request never raises the cap', async () => {
    delete process.env.TRUST_PROXY
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }) })

    const spoofedIps = ['198.51.100.11', '198.51.100.12', '198.51.100.13']
    const statuses: number[] = []
    for (const ip of spoofedIps) {
      const res = await app.request('/v1/attest?name=ms&version=2.1.3', {
        headers: { 'x-real-ip': ip },
      })
      statuses.push(res.status)
    }

    // All three requests collapse onto the same (untrusted) bucket, so the
    // cap of 2 is enforced regardless of the spoofed header value.
    expect(statuses).toEqual([200, 200, 429])
  })

  test('TRUST_PROXY=true: distinct X-Real-IP values get independent caps', async () => {
    process.env.TRUST_PROXY = 'true'
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })

    const first = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-real-ip': '203.0.113.60' },
    })
    const second = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-real-ip': '203.0.113.61' },
    })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
  })

  test('TRUST_PROXY=true, both headers present: X-Forwarded-For wins over X-Real-IP', async () => {
    process.env.TRUST_PROXY = 'true'
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })

    // Same X-Forwarded-For, a different X-Real-IP each time: must collapse
    // onto the same bucket, pinning X-Forwarded-For's trusted last hop as
    // the winner when both headers are present.
    const first = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.77', 'x-real-ip': '198.51.100.1' },
    })
    expect(first.status).toBe(200)

    const second = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { 'x-forwarded-for': '203.0.113.77', 'x-real-ip': '198.51.100.2' },
    })
    expect(second.status).toBe(429)
  })
})

// Regression test for a second-pass defect: gating both headers behind
// TRUST_PROXY made every untrusted caller collapse onto one shared bucket,
// trading the header-spoofing bypass for a denial of service (one caller
// exhausting the cap blocked the free path for everyone). clientIp() must
// fall back to the unspoofable socket address, not a shared constant, while
// a socket address is available.
describe('free-path rate limit: socket-address fallback (TRUST_PROXY unset)', () => {
  afterEach(() => {
    delete process.env.TRUST_PROXY
  })

  test('two callers on different socket addresses get independent buckets', async () => {
    delete process.env.TRUST_PROXY
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) })

    // Caller A exhausts its own cap.
    const a1 = await requestWithSocket(app, '/v1/attest?name=ms&version=2.1.3', '203.0.113.201')
    expect(a1.status).toBe(200)
    const a2 = await requestWithSocket(app, '/v1/attest?name=ms&version=2.1.3', '203.0.113.201')
    expect(a2.status).toBe(429)

    // Caller B, a distinct socket address, is unaffected by A's exhausted
    // cap: one caller must never be able to deny the free path to another.
    const b1 = await requestWithSocket(app, '/v1/attest?name=ms&version=2.1.3', '203.0.113.202')
    expect(b1.status).toBe(200)
  })

  test('a rotating X-Real-IP from one socket address still never raises that socket’s cap', async () => {
    delete process.env.TRUST_PROXY
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }) })

    const spoofedIps = ['198.51.100.21', '198.51.100.22', '198.51.100.23']
    const statuses: number[] = []
    for (const ip of spoofedIps) {
      const res = await requestWithSocket(
        app,
        '/v1/attest?name=ms&version=2.1.3',
        '203.0.113.210',
        {
          headers: { 'x-real-ip': ip },
        },
      )
      statuses.push(res.status)
    }

    // The header is ignored entirely (TRUST_PROXY unset); every request
    // shares the one real socket's bucket, so the cap of 2 is enforced.
    expect(statuses).toEqual([200, 200, 429])
  })

  test('no socket address available: the handler does not throw', async () => {
    delete process.env.TRUST_PROXY
    const { app } = buildTestApp({ rateLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }) })

    // app.request() with no injected env: getConnInfo() throws internally,
    // caught by socketAddress(), falling back to the shared constant.
    const res = await app.request('/v1/attest?name=ms&version=2.1.3')

    expect(res.status).toBe(200)
    expect(res.status).not.toBe(500)
  })
})
describe('POST /v1/attest/lockfile: pnpm-lock.yaml (Content-Type: application/yaml)', () => {
  const fixtureBytes = readFileSync(
    path.join(import.meta.dirname, '..', 'attest', 'fixtures', 'pnpm-lock.v9.yaml'),
  )

  function seedPnpmFixture() {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TX1', 'sha512-ms')
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null, 'sha512-lodash')
    setStatus('tampered', '1.0.0', 'COMMUNITY_REVIEWED', null, null, 'sha512-good')
  }

  function postYaml(
    app: ReturnType<typeof buildTestApp>['app'],
    body: string | Uint8Array,
    headers: Record<string, string> = {},
    contentType = 'application/yaml',
  ) {
    return app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': contentType, ...headers },
      body: body as BodyInit,
    })
  }

  test('a reviewed pnpm lockfile returns a verifying envelope with subject pnpm-lock.yaml', async () => {
    seedPnpmFixture()
    const { app, getAttribution } = buildTestApp()

    const res = await postYaml(app, fixtureBytes)

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      summary: { reviewed: number; integrityMismatch: number; unresolvable: number }
      attestation: Envelope
    }
    expect(
      await verifyEnvelope(body.attestation, [
        { keyid: signingKey.keyid, publicKey: signingKey.publicKey },
      ]),
    ).toBe(true)
    const statement = decodeStatement(body.attestation)
    expect(statement.subject[0]?.name).toBe('pnpm-lock.yaml')
    expect(statement.subject[0]?.digest.sha256).toBe(
      createHash('sha256').update(fixtureBytes).digest('hex'),
    )
    const predicate = statement.predicate as { format: string; lockfileVersion: string }
    expect(predicate.format).toBe('pnpm')
    expect(predicate.lockfileVersion).toBe('9.0')
    expect(body.summary).toMatchObject({ reviewed: 2, integrityMismatch: 1, unresolvable: 1 })
    expect(getAttribution()?.priceMicro).toBe(20_000)
  })

  test('the same tree as a package-lock.json yields the same summary and price', async () => {
    seedPnpmFixture()
    const { app, getAttribution } = buildTestApp()
    const yamlRes = await postYaml(app, fixtureBytes)
    const yamlBody = (await yamlRes.json()) as { summary: unknown }
    const yamlPrice = getAttribution()?.priceMicro

    const registry = (name: string, version: string, integrity: string) => ({
      version,
      resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity,
    })
    const jsonRes = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/@babel/core': registry('@babel/core', '7.25.2', 'sha512-babelcore'),
          'node_modules/gitdep': { version: '1.0.0', resolved: 'https://example.com/g.tgz' },
          'node_modules/left-pad': registry('left-pad', '1.3.0', 'sha512-leftpad'),
          'node_modules/lodash': registry('lodash', '4.17.21', 'sha512-lodash'),
          'node_modules/ms': registry('ms', '2.1.3', 'sha512-ms'),
          'node_modules/react': registry('react', '18.3.1', 'sha512-react'),
          'node_modules/react-dom': registry('react-dom', '18.3.1', 'sha512-reactdom'),
          'node_modules/tampered': registry('tampered', '1.0.0', 'sha512-bad'),
        },
      }),
    })
    const jsonBody = (await jsonRes.json()) as { summary: unknown }

    expect(yamlBody.summary).toEqual(jsonBody.summary)
    expect(yamlPrice).toBe(getAttribution()?.priceMicro)
  })

  test.each(['text/yaml', 'application/yaml; charset=utf-8'])(
    'content-type %s selects the pnpm parser',
    async (contentType) => {
      seedPnpmFixture()
      const { app } = buildTestApp()
      const res = await postYaml(app, fixtureBytes, {}, contentType)
      expect(res.status).toBe(200)
    },
  )

  test('a pnpm lockfile with no reviewed entry is a free 200', async () => {
    const { app, getAttribution } = buildTestApp()
    const res = await postYaml(app, fixtureBytes)
    expect(res.status).toBe(200)
    expect(getAttribution()).toEqual({ route: 'lockfile', priceMicro: 0, packages: [] })
  })

  test('X-AuPM-Donate: 0 withholds reviewed entries and keeps mismatch and unresolvable', async () => {
    seedPnpmFixture()
    const { app } = buildTestApp()
    const res = await postYaml(app, fixtureBytes, { 'X-AuPM-Donate': '0' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { attestation: Envelope }
    const predicate = decodeStatement(body.attestation).predicate as {
      withheld: number
      packages: { name: string; tier: string }[]
    }
    expect(predicate.withheld).toBe(2)
    expect(predicate.packages.map((p) => p.tier).sort()).toEqual([
      'INTEGRITY_MISMATCH',
      'UNRESOLVABLE',
    ])
  })

  test('bad YAML returns 400', async () => {
    const { app } = buildTestApp()
    const res = await postYaml(app, 'lockfileVersion: [unclosed\n')
    expect(res.status).toBe(400)
  })

  test("lockfileVersion '6.0' returns 400 and names the accepted version", async () => {
    const { app } = buildTestApp()
    const res = await postYaml(app, "lockfileVersion: '6.0'\npackages: {}\n")
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain("'9.0'")
  })

  test('a YAML body sent as application/json takes the JSON path and returns 400', async () => {
    const { app } = buildTestApp()
    const res = await postYaml(app, fixtureBytes, {}, 'application/json')
    expect(res.status).toBe(400)
  })

  test('an oversized Content-Length is rejected with 413', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: {
        'content-type': 'application/yaml',
        'content-length': String(LOCKFILE_MAX_BYTES + 1),
      },
      body: new Uint8Array(LOCKFILE_MAX_BYTES + 1),
    })
    expect(res.status).toBe(413)
  })

  test('a busy parser answers 503 with Retry-After, never 402, and leaves JSON requests alone', async () => {
    seedPnpmFixture()
    const { app } = buildTestApp({ yamlParser: async () => ({ kind: 'busy' }) })

    const res = await postYaml(app, fixtureBytes)

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('3')
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()

    const json = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lockfileVersion: 3, packages: {} }),
    })
    expect(json.status).toBe(200)
  })

  test('a parse that exceeds the time limit answers 422 and says the lockfile is too complex', async () => {
    seedPnpmFixture()
    const { app } = buildTestApp({ yamlParser: async () => ({ kind: 'too_complex' }) })
    const res = await postYaml(app, fixtureBytes)
    expect(res.status).toBe(422)
    expect(((await res.json()) as { error: string }).error).toContain('too complex')
  })

  test('a server fault in the parser answers 500, never 400 or 402', async () => {
    seedPnpmFixture()
    const { app } = buildTestApp({
      yamlParser: async () => ({ kind: 'error', code: 'ERR_MODULE_NOT_FOUND', message: 'x' }),
    })
    const res = await postYaml(app, fixtureBytes)
    expect(res.status).toBe(500)
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  test('a body over the 2 MiB YAML cap answers 413 before the parser runs', async () => {
    let parserCalls = 0
    const { app } = buildTestApp({
      yamlParser: async () => {
        parserCalls += 1
        return { kind: 'invalid' }
      },
    })
    const res = await postYaml(app, new Uint8Array(LOCKFILE_MAX_YAML_BYTES + 1))
    expect(res.status).toBe(413)
    expect(parserCalls).toBe(0)
  })

  test('a JSON body between 2 MiB and 5 MiB is not capped at the YAML limit', async () => {
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"padding":"${'x'.repeat(LOCKFILE_MAX_YAML_BYTES + 1)}"}`,
    })
    expect(res.status).toBe(400)
  })

  test('an empty body answers 400 (the 402-first rule applies at the gate)', async () => {
    const { app } = buildTestApp()
    const res = await postYaml(app, '')
    expect(res.status).toBe(400)
  })
})

describe('donor multiplier: paid handlers and pre-middleware', () => {
  const MULTIPLIER = 'X-AuPM-Multiplier'
  const lockfileBody = (names: string[]) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: Object.fromEntries(
        names.map((name) => [`node_modules/${name}`, npmEntry('1.0.0')]),
      ),
    })

  test('single attest receipt and attribution at the default multiplier', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app, getAttribution } = buildTestApp()
    const res = await app.request('/v1/attest?name=ms&version=2.1.3')
    const body = (await res.json()) as { price: unknown }
    expect(body.price).toEqual({ baseMicro: 10_000, multiplierTenths: 10, totalMicro: 10_000 })
    expect(getAttribution()?.priceMicro).toBe(10_000)
  })

  test.each([
    ['1', 1_000],
    ['10', 10_000],
    ['1000', 1_000_000],
  ])('single attest receipt at multiplier %s totals %i', async (tenths, total) => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app, getAttribution } = buildTestApp()
    const res = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { [MULTIPLIER]: tenths },
    })
    const body = (await res.json()) as { price: unknown }
    expect(body.price).toEqual({
      baseMicro: 10_000,
      multiplierTenths: Number(tenths),
      totalMicro: total,
    })
    expect(getAttribution()?.priceMicro).toBe(total)
  })

  test('lockfile receipt and attribution scale by reviewed entries and multiplier', async () => {
    setStatus('pkg', '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app, getAttribution } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [MULTIPLIER]: '25' },
      body: lockfileBody(['pkg']),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { price: unknown }
    expect(body.price).toEqual({ baseMicro: 10_000, multiplierTenths: 25, totalMicro: 25_000 })
    expect(getAttribution()?.priceMicro).toBe(25_000)
  })

  test.each(['0', '1001', '01', '+5', '1.5', '', 'abc'])(
    'a priced lockfile with multiplier %j is 400',
    async (raw) => {
      setStatus('pkg', '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
      const { app } = buildTestApp()
      const res = await app.request('/v1/attest/lockfile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [MULTIPLIER]: raw },
        body: lockfileBody(['pkg']),
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('1 to 1000')
    },
  )

  test('a zero-coverage lockfile and a partial lockfile ignore a bad multiplier', async () => {
    setStatus('pkg', '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app } = buildTestApp()
    const zero = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [MULTIPLIER]: 'abc' },
      body: lockfileBody(['unreviewed-pkg']),
    })
    expect(zero.status).toBe(200)
    const partial = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [MULTIPLIER]: 'abc', 'X-AuPM-Donate': '0' },
      body: lockfileBody(['pkg']),
    })
    expect(partial.status).toBe(200)
  })

  test('single attest: bad multiplier is 400 when reviewed, ignored when free', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app } = buildTestApp()
    const headers = { [MULTIPLIER]: '1001' }
    expect((await app.request('/v1/attest?name=ms&version=2.1.3', { headers })).status).toBe(400)
    expect((await app.request('/v1/attest?name=nope&version=1.0.0', { headers })).status).toBe(200)
    const partial = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { ...headers, 'X-AuPM-Donate': '0' },
    })
    expect(partial.status).toBe(200)
  })

  async function paidSingle(tenths: string) {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest?name=ms&version=2.1.3', {
      headers: { [MULTIPLIER]: tenths },
    })
    return (await res.json()) as { attestation: Envelope }
  }

  async function paidLockfile(names: string[], tenths: string) {
    for (const name of names) {
      setStatus(name, '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    }
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [MULTIPLIER]: tenths },
      body: lockfileBody(names),
    })
    return (await res.json()) as { attestation: Envelope }
  }

  test.each([
    ['1', 1_000],
    ['10', 10_000],
    ['1000', 1_000_000],
  ])('a paid single attestation signs the donation at multiplier %s', async (tenths, total) => {
    const body = await paidSingle(tenths)
    expect(decodeStatement(body.attestation).predicate.donation).toEqual({
      baseMicro: 10_000,
      multiplierTenths: Number(tenths),
      totalMicro: total,
    })
  })

  test.each([
    ['1', 3_000],
    ['10', 30_000],
    ['1000', 3_000_000],
  ])(
    'a paid lockfile of 3 reviewed entries signs the donation at multiplier %s',
    async (tenths, total) => {
      const body = await paidLockfile(['pkg-a', 'pkg-b', 'pkg-c'], tenths)
      expect(decodeStatement(body.attestation).predicate.donation).toEqual({
        baseMicro: 10_000,
        multiplierTenths: Number(tenths),
        totalMicro: total,
      })
    },
  )

  test('free and partial attestations carry no donation field', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', SHA512_FIXTURE_B64)
    setStatus('pkg', '1.0.0', 'COMMUNITY_REVIEWED', 'AUDITOR_ADDR', 'TXID1', 'sha512-abc')
    const { app } = buildTestApp()
    const partialHeaders = { 'X-AuPM-Donate': '0' }
    const responses = [
      await app.request('/v1/attest?name=nope&version=1.0.0'),
      await app.request('/v1/attest?name=ms&version=2.1.3', { headers: partialHeaders }),
      await app.request('/v1/attest/lockfile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: lockfileBody(['unreviewed-pkg']),
      }),
      await app.request('/v1/attest/lockfile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...partialHeaders },
        body: lockfileBody(['pkg']),
      }),
    ]
    for (const res of responses) {
      expect(res.status).toBe(200)
      const body = (await res.json()) as { attestation: Envelope }
      expect(decodeStatement(body.attestation).predicate).not.toHaveProperty('donation')
    }
  })

  test('changing the signed donation breaks the signature', async () => {
    const body = await paidSingle('10')
    const keys = [{ keyid: signingKey.keyid, publicKey: signingKey.publicKey }]
    expect(await verifyEnvelope(body.attestation, keys)).toBe(true)
    const statement = decodeStatement(body.attestation)
    const forged = {
      ...statement.predicate,
      donation: { baseMicro: 10_000, multiplierTenths: 1, totalMicro: 1000 },
    }
    const payload = Buffer.from(JSON.stringify({ ...statement, predicate: forged })).toString(
      'base64',
    )
    expect(await verifyEnvelope({ ...body.attestation, payload }, keys)).toBe(false)
  })
})

describe('payees on attest answers', () => {
  type Payees = { pkg: string; maintainers: string[] }[]

  function lockfileRequest(headers: Record<string, string> = {}) {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/zed': npmEntry('1.0.0', 'sha512-z'),
          'node_modules/ms': npmEntry('2.1.3', 'sha512-abc'),
          'node_modules/lodash': npmEntry('4.17.21', 'sha512-def'),
          'node_modules/open': npmEntry('1.0.0', 'sha512-ghi'),
        },
      }),
    }
  }

  function seedMixed() {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, 'sha512-abc')
    setStatus('lodash', '4.17.21', 'COMMUNITY_REVIEWED', null, null, 'sha512-def')
    setStatus('zed', '1.0.0', 'COMMUNITY_REVIEWED', null, null, 'sha512-z')
    upsertMaintainer('zed', 'ens:zed.eth', 'npm', 1)
    upsertMaintainer('zed', 'ens:abe.eth', 'repo', 1)
    upsertMaintainer('ms', 'ens:ms.eth', 'npm', 1)
    upsertMaintainer('open', 'ens:open.eth', 'npm', 1)
  }

  test('lists reviewed packages with maintainers only, sorted by pkg', async () => {
    seedMixed()
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', lockfileRequest())
    const body = (await res.json()) as { payees: Payees }
    expect(body.payees).toEqual([
      { pkg: 'ms', maintainers: ['ms.eth'] },
      { pkg: 'zed', maintainers: ['abe.eth', 'zed.eth'] },
    ])
  })

  test('the free partial answer carries payees', async () => {
    seedMixed()
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', lockfileRequest({ 'X-AuPM-Donate': '0' }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { payees: Payees }
    expect(body.payees.map((p) => p.pkg)).toEqual(['ms', 'zed'])
  })

  test('a zero-reviewed answer carries an empty payees list', async () => {
    upsertMaintainer('open', 'ens:open.eth', 'npm', 1)
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest/lockfile', lockfileRequest())
    const body = (await res.json()) as { payees: Payees }
    expect(body.payees).toEqual([])
  })

  test('the DSSE payload is identical with and without maintainer rows', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, 'sha512-abc')
    const { app } = buildTestApp()
    const first = (await (await app.request('/v1/attest/lockfile', lockfileRequest())).json()) as {
      attestation: Envelope
    }
    upsertMaintainer('ms', 'ens:ms.eth', 'npm', 1)
    const second = (await (await app.request('/v1/attest/lockfile', lockfileRequest())).json()) as {
      attestation: Envelope
    }
    const strip = (e: Envelope) => {
      const st = decodeStatement(e)
      return JSON.stringify({ ...st, predicate: { ...(st.predicate as object), issuedAt: 0 } })
    }
    expect(strip(second.attestation)).toBe(strip(first.attestation))
  })

  test('the single attest answer carries payees for a reviewed package', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null, SHA512_FIXTURE_B64)
    upsertMaintainer('ms', 'ens:ms.eth', 'npm', 1)
    const { app } = buildTestApp()
    const res = await app.request('/v1/attest?name=ms&version=2.1.3')
    const body = (await res.json()) as { payees: Payees }
    expect(body.payees).toEqual([{ pkg: 'ms', maintainers: ['ms.eth'] }])
  })
})
