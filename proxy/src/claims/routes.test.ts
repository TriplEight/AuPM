// proxy/src/claims/routes.test.ts
//
// This file gets its own SQLite file via SQLITE_PATH, set before the
// dynamic import below (same trick as proxy/src/app.test.ts and this
// directory's ledger.test.ts) — the accruals and payouts tables are shared
// across several test files here, so per-file isolation stops vitest's
// parallel test files from racing on the same physical database.
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-claims-routes-test-${randomUUID()}.db`)

const { default: db } = await import('./schema.js')
const { upsertMaintainer, upsertPayee, writeAccruals } = await import('./ledger.js')
const { createClaimsRouter } = await import('./routes.js')
type Attribution = import('./attribution-rules.js').Attribution

beforeEach(() => {
  db.exec('DELETE FROM accruals')
  db.exec('DELETE FROM payouts')
  db.exec('DELETE FROM payees')
  db.exec('DELETE FROM maintainers')
})

describe('GET /api/v1/earnings/github/:login', () => {
  test('reports accrued totals per role for a login, free and public', async () => {
    const attribution: Attribution = {
      route: 'single-attest',
      priceMicro: 1000,
      packages: [{ pkg: 'ms', version: '2.1.3', auditor: 'github:alice' }],
    }
    writeAccruals(attribution, 'TXID-ROUTE-1')

    const app = createClaimsRouter()
    const res = await app.request('/api/v1/earnings/github/alice')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      identity: string
      roles: Array<{ role: string; accruedMicro: number }>
    }
    expect(body.identity).toBe('github:alice')
    expect(body.roles.find((r) => r.role === 'reviewer')?.accruedMicro).toBe(400)
  })

  test("an unknown login reports zero, not another identity's data", async () => {
    const app = createClaimsRouter()
    const res = await app.request('/api/v1/earnings/github/nobody')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { totalAccruedMicro: number }
    expect(body.totalAccruedMicro).toBe(0)
  })

  test('never returns the payout address and has no address field but payoutAddressSet', async () => {
    const payoutAddress = `${'ALICE'.repeat(11)}1`
    upsertPayee('github:alice', payoutAddress, 0, 5)
    writeAccruals(
      {
        route: 'single-attest',
        priceMicro: 1000,
        packages: [{ pkg: 'ms', version: '2.1.3', auditor: 'github:alice' }],
      },
      'TXID-ROUTE-3',
    )
    const res = await createClaimsRouter().request('/api/v1/earnings/github/alice')
    const body = (await res.json()) as Record<string, unknown>
    expect(body.payoutAddressSet).toBe(true)
    expect(body.lastOptinCheckAt).toBe(5)
    expect(Object.values(body)).not.toContain(payoutAddress)
    expect(JSON.stringify(body)).not.toContain(payoutAddress)
    const names = Object.keys(body).filter((k) => /address/i.test(k))
    expect(names).toEqual(['payoutAddressSet'])
    expect(body).not.toHaveProperty('claimedMicro')
    expect(body).not.toHaveProperty('totalClaimedMicro')
  })

  test('the login path segment is case-insensitive: ALICE reports the same accrual as alice', async () => {
    const attribution: Attribution = {
      route: 'single-attest',
      priceMicro: 1000,
      packages: [{ pkg: 'ms', version: '2.1.3', auditor: 'github:Alice' }],
    }
    writeAccruals(attribution, 'TXID-ROUTE-2')

    const app = createClaimsRouter()
    const res = await app.request('/api/v1/earnings/github/ALICE')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      identity: string
      roles: Array<{ role: string; accruedMicro: number }>
    }
    expect(body.identity).toBe('github:alice')
    expect(body.roles.find((r) => r.role === 'reviewer')?.accruedMicro).toBe(400)
  })
})

describe('GET /api/v1/earnings/ens/:name', () => {
  const attribution: Attribution = {
    route: 'single-attest',
    priceMicro: 1000,
    packages: [{ pkg: 'ms', version: '2.1.3', auditor: 'github:alice' }],
  }

  test('an unknown name reports zeros', async () => {
    const res = await createClaimsRouter().request('/api/v1/earnings/ens/nobody.eth')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.identity).toBe('ens:nobody.eth')
    expect(body.roles).toEqual([])
    expect(body.totalAccruedMicro).toBe(0)
    expect(body.payoutAddressSet).toBe(false)
  })

  test('a maintainer accrual shows under the normalized name, in any case', async () => {
    upsertMaintainer('ms', 'ens:alice.eth', 'npm', 10)
    writeAccruals(attribution, 'TXID-ENS-ROUTE')
    const app = createClaimsRouter()
    const lower = await (await app.request('/api/v1/earnings/ens/alice.eth')).json()
    const upper = await (await app.request('/api/v1/earnings/ens/Alice.ETH')).json()
    expect(upper).toEqual(lower)
    expect((lower as { roles: unknown }).roles).toEqual([{ role: 'maintainer', accruedMicro: 250 }])
    expect((lower as { identity: string }).identity).toBe('ens:alice.eth')
  })

  test('an invalid name answers 400', async () => {
    const res = await createClaimsRouter().request('/api/v1/earnings/ens/alice..eth')
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid ENS name' })
  })

  test('a payee row sets payoutAddressSet and no address appears', async () => {
    const payoutAddress = 'A'.repeat(58)
    upsertPayee('ens:alice.eth', payoutAddress, 0, 5)
    const res = await createClaimsRouter().request('/api/v1/earnings/ens/alice.eth')
    const text = await res.text()
    expect(JSON.parse(text).payoutAddressSet).toBe(true)
    expect(text).not.toMatch(/[A-Z2-7]{58}/)
  })
})
