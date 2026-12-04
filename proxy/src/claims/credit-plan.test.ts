// proxy/src/claims/credit-plan.test.ts
//
// Every test stubs the chain reads. The plan is read-only: a test checks that no table changes.
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, test, vi } from 'vitest'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-credit-plan-test-${randomUUID()}.db`)

const { default: db } = await import('./schema.js')
const { writeAccruals, upsertPayee, openBatch, listCreditCandidates } = await import('./ledger.js')
const { planCreditBatch } = await import('./credit.js')
const { buildCreditPlan } = await import('./credit-plan.js')
type Attribution = import('./attribution-rules.js').Attribution
type CapState = import('./credit.js').CapState

const T0 = 1_000_000
const HOLD = 5_000
const MATURE = T0 + HOLD
const PAY_TO = 'PAYTOADDRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const ENV = { PAY_TO_ADDRESS: PAY_TO, PAYMENT_ROUTER_APP_ID: '123', PAYOUT_MIN: '400' }
const OPEN_CAP: CapState = { cap: 10n ** 12n, periodIndex: 0n, paidInPeriod: 0n, round: 0n }

function pay(auditor: string, txid: string): void {
  const attribution: Attribution = {
    route: 'tarball',
    priceMicro: 1000,
    packages: [{ pkg: 'ms', version: '2.1.3', auditor }],
  }
  writeAccruals(attribution, txid, T0, HOLD)
}

function rowCounts(): number[] {
  return ['accruals', 'batches', 'batch_payouts', 'payees', 'payouts'].map(
    (table) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  )
}

function deps(status: 'ok' | 'not-opted-in' | 'frozen' = 'ok') {
  return {
    checkPayoutAddress: vi.fn(async () => status),
    getCapState: vi.fn(async () => OPEN_CAP),
    isPayToRekeyed: vi.fn(async () => true),
    getOnChainLastBatchSeq: vi.fn(async () => 0),
  }
}

function openPendingBatch(): void {
  upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
  pay('github:alice', 'TXP')
  const plan = planCreditBatch(listCreditCandidates(), { 'github:alice': 'ADDR-ALICE' }, MATURE)
  openBatch(123, 1, plan)
}

beforeEach(() => {
  for (const table of ['accruals', 'batches', 'batch_payouts', 'payees', 'payouts']) {
    db.exec(`DELETE FROM ${table}`)
  }
})

describe('buildCreditPlan', () => {
  test('a due payee appears in payouts with its address and amount', async () => {
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX1')
    const plan = await buildCreditPlan(deps(), { env: ENV, now: MATURE, noCap: false })
    expect(plan.payouts).toEqual([
      { identity: 'github:alice', address: 'ADDR-ALICE', amountMicro: 400 },
    ])
    expect(plan.due.map((d) => d.identity)).toEqual(['github:alice'])
    expect(plan.state).toBe('planned')
    expect(plan.capSkipped).toBe(false)
    expect(plan.totals.newTotalMicro).toBe(1000)
  })

  test('an identity without a payee row is unmapped', async () => {
    pay('github:bob', 'TX2')
    const plan = await buildCreditPlan(deps(), { env: ENV, now: MATURE, noCap: false })
    expect(plan.unmapped).toEqual(['github:bob'])
    expect(plan.payouts).toEqual([])
  })

  test('an address that fails the opt-in check is held, not paid', async () => {
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX3')
    const plan = await buildCreditPlan(deps('not-opted-in'), {
      env: ENV,
      now: MATURE,
      noCap: false,
    })
    expect(plan.payouts).toEqual([])
    expect(plan.held).toEqual([
      { identity: 'github:alice', balanceMicro: 400, reason: 'not-opted-in' },
    ])
  })

  test('the plan writes no row', async () => {
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX4')
    const before = rowCounts()
    const payee = db.prepare('SELECT * FROM payees').all()
    await buildCreditPlan(deps(), { env: ENV, now: MATURE, noCap: false })
    expect(rowCounts()).toEqual(before)
    expect(db.prepare('SELECT * FROM payees').all()).toEqual(payee)
  })

  test('--no-cap plans without a cap read', async () => {
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX5')
    const d = deps()
    const plan = await buildCreditPlan(d, { env: ENV, now: MATURE, noCap: true })
    expect(d.getCapState).not.toHaveBeenCalled()
    expect(plan.capSkipped).toBe(true)
    expect(plan.payouts).toHaveLength(1)
  })

  test('a failed cap read throws an error that names --no-cap', async () => {
    const d = deps()
    d.getCapState.mockRejectedValue(new Error('algod down'))
    await expect(buildCreditPlan(d, { env: ENV, now: MATURE, noCap: false })).rejects.toThrow(
      /--no-cap/,
    )
  })

  test('a payee above the cap room is held', async () => {
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX6')
    const d = deps()
    d.getCapState.mockResolvedValue({ ...OPEN_CAP, cap: 100n })
    const plan = await buildCreditPlan(d, { env: ENV, now: MATURE, noCap: false })
    expect(plan.payouts).toEqual([])
    expect(plan.held[0]?.reason).toMatch(/cap/)
  })

  test('an unset app id stops the plan', async () => {
    const plan = await buildCreditPlan(deps(), { env: {}, now: MATURE, noCap: false })
    expect(plan.state).toBe('app-id-unset')
    expect(plan.payouts).toEqual([])
  })

  test('a payTo that is not rekeyed stops the plan', async () => {
    const d = deps()
    d.isPayToRekeyed.mockResolvedValue(false)
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX7')
    const plan = await buildCreditPlan(d, { env: ENV, now: MATURE, noCap: false })
    expect(plan.state).toBe('payto-not-rekeyed')
    expect(plan.payouts).toEqual([])
    expect(plan.message).toMatch(/not rekeyed/)
  })

  test('an exhausted cap sends nothing', async () => {
    const d = deps()
    d.getCapState.mockResolvedValue({ ...OPEN_CAP, cap: 100n, paidInPeriod: 200n })
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX8')
    const plan = await buildCreditPlan(d, { env: ENV, now: MATURE, noCap: false })
    expect(plan.state).toBe('cap-exhausted')
    expect(plan.payouts).toEqual([])
  })

  test('--no-cap ignores an exhausted cap', async () => {
    const d = deps()
    d.getCapState.mockResolvedValue({ ...OPEN_CAP, cap: 100n, paidInPeriod: 200n })
    upsertPayee('github:alice', 'ADDR-ALICE', T0, T0)
    pay('github:alice', 'TX9')
    const plan = await buildCreditPlan(d, { env: ENV, now: MATURE, noCap: true })
    expect(plan.state).toBe('planned')
  })

  test('a pending batch would be resent, and the plan writes no row', async () => {
    openPendingBatch()
    const before = rowCounts()
    const plan = await buildCreditPlan(deps(), { env: ENV, now: MATURE, noCap: false })
    expect(plan.state).toBe('pending-resend')
    expect(plan.pendingBatchSeq).toBe(1)
    expect(plan.message).toBe('pending batch 1 would be resent')
    expect(rowCounts()).toEqual(before)
  })

  test('a pending batch that the chain already credited is recovered', async () => {
    openPendingBatch()
    const d = deps()
    d.getOnChainLastBatchSeq.mockResolvedValue(1)
    const plan = await buildCreditPlan(d, { env: ENV, now: MATURE, noCap: false })
    expect(plan.state).toBe('pending-recover')
    expect(plan.pendingBatchSeq).toBe(1)
  })

  test('a pending batch with an unsendable payout would be released', async () => {
    openPendingBatch()
    const before = rowCounts()
    const plan = await buildCreditPlan(deps('not-opted-in'), {
      env: ENV,
      now: MATURE,
      noCap: false,
    })
    expect(plan.state).toBe('pending-release')
    expect(plan.pendingBatchSeq).toBe(1)
    expect(rowCounts()).toEqual(before)
  })

  test('no due payee and no credit rows leaves nothing to credit', async () => {
    const plan = await buildCreditPlan(deps(), { env: ENV, now: MATURE, noCap: false })
    expect(plan.state).toBe('nothing-to-credit')
  })
})
