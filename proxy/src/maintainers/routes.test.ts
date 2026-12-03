import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, test, vi } from 'vitest'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-maintainer-routes-test-${randomUUID()}.db`)

const { default: db } = await import('../claims/schema.js')
const { revokeMaintainer, upsertMaintainer, upsertPayee } = await import('../claims/ledger.js')
const { createRateLimiter } = await import('../attest/ratelimit.js')
const { LinkReadError } = await import('./links.js')
const { createMaintainerRouter } = await import('./routes.js')
const { buildMaintainerRoutes } = await import('./wiring.js')

const ADDR = algosdk.generateAccount().addr.toString()
const HEX = `0x${Buffer.from(algosdk.decodeAddress(ADDR).publicKey).toString('hex')}`

function build(opts: { links?: Error; max?: number } = {}) {
  const findLinks = vi.fn(async () => {
    if (opts.links) throw opts.links
    return [{ ens: 'alice.eth', source: 'npm' as const }]
  })
  return createMaintainerRouter({
    rateLimiter: createRateLimiter({ windowMs: 60_000, max: opts.max ?? 100 }),
    deps: {
      findLinks,
      ens: { getAddress: async () => HEX },
      chain: { checkPayoutAddress: async () => 'ok' as const },
    },
  })
}

const post = (router: ReturnType<typeof build>, body: unknown) =>
  router.request('/api/v1/maintainers/sync', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

beforeEach(() => {
  db.exec('DELETE FROM maintainers; DELETE FROM payees')
})

describe('POST /api/v1/maintainers/sync', () => {
  test('returns the sync result and the maintainers, with no address', async () => {
    const res = await post(build(), { package: 'pkg' })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(ADDR)
    const json = JSON.parse(text)
    expect(json.added).toEqual(['ens:alice.eth'])
    expect(json.payeesUpdated).toEqual(['ens:alice.eth'])
    expect(json.maintainers[0]).toMatchObject({
      ens: 'alice.eth',
      source: 'npm',
      payoutReady: true,
    })
  })

  test.each([['not json'], [{}], [{ package: 5 }], [{ package: 'Bad Name' }], [{ package: '' }]])(
    'answers 400 for a malformed body %j',
    async (body) => {
      expect((await post(build(), body)).status).toBe(400)
    },
  )

  test('answers 502 upstream_unreadable on a link read error and changes no row', async () => {
    const res = await post(build({ links: new LinkReadError('npm down') }), { package: 'pkg' })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ code: 'upstream_unreadable', reason: 'npm down' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM maintainers').get()).toEqual({ n: 0 })
  })

  test('answers 502 on an ENS read error', async () => {
    const router = createMaintainerRouter({
      rateLimiter: createRateLimiter({ windowMs: 60_000, max: 10 }),
      deps: {
        findLinks: async () => [{ ens: 'alice.eth', source: 'npm' }],
        ens: {
          getAddress: async () => {
            throw new Error('rpc')
          },
        },
        chain: { checkPayoutAddress: async () => 'ok' as const },
      },
    })
    const res = await post(router as ReturnType<typeof build>, { package: 'pkg' })
    expect(res.status).toBe(502)
  })

  test('answers 429 past the rate limit', async () => {
    const router = build({ max: 1 })
    expect((await post(router, { package: 'pkg' })).status).toBe(200)
    expect((await post(router, { package: 'pkg' })).status).toBe(429)
  })
})

describe('GET /api/v1/maintainers/<name>', () => {
  test('lists active rows only, for plain and scoped names, with no address', async () => {
    upsertMaintainer('@s/pkg', 'ens:alice.eth', 'npm', 10)
    upsertMaintainer('@s/pkg', 'ens:bob.eth', 'repo', 20)
    revokeMaintainer('@s/pkg', 'ens:bob.eth', 30)
    upsertPayee('ens:alice.eth', ADDR, 10, 10)
    upsertMaintainer('plain', 'ens:carol.eth', 'repo', 40)
    const router = build()
    const scoped = await router.request('/api/v1/maintainers/@s/pkg')
    const text = await scoped.text()
    expect(text).not.toContain(ADDR)
    expect(JSON.parse(text).maintainers).toEqual([
      { ens: 'alice.eth', source: 'npm', onboardedAt: 10, payoutReady: true },
    ])
    const plain = await router.request('/api/v1/maintainers/plain')
    expect((await plain.json()).maintainers).toEqual([
      { ens: 'carol.eth', source: 'repo', onboardedAt: 40, payoutReady: false },
    ])
  })
})

describe('buildMaintainerRoutes', () => {
  test('returns null and logs one line when the ENS settings are absent', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(buildMaintainerRoutes({})).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
  })
})
