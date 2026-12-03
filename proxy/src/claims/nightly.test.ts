// proxy/src/claims/nightly.test.ts
//
// CAUTION: every test here stubs the indexer and the credit chain client
// (deps.backup is a plain function, never real VACUUM INTO/network I/O) —
// no test in this file performs a real network or chain call. This file
// gets its own SQLite file via SQLITE_PATH, set before the dynamic import
// below (same trick as this directory's other test files).
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { NETWORK } from '../config.js'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-claims-nightly-test-${randomUUID()}.db`)

const {
  acquireNightlyLease,
  default: db,
  getLastNightlyRun,
  getLastSuccessfulNightlyRun,
  NIGHTLY_LEASE_STALE_MS,
} = await import('./schema.js')
const { runNightly, runNightlyWithLease, syncReviewedMaintainers } = await import('./nightly.js')
const { upsertStatus } = await import('../db.js')
const { upsertPayee, writeAccruals, getAccrualsForTxid, listMaintainers } = await import(
  './ledger.js'
)
type IndexerClient = import('./reconcile.js').IndexerClient
type CreditChainClient = import('./credit.js').CreditChainClient
type Attribution = import('./attribution-rules.js').Attribution

const PAY_TO = 'PAYTOADDRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

const OPEN_CAP = { cap: 10n ** 12n, periodIndex: 0n, paidInPeriod: 0n, round: 0n }

function emptyIndexer(): IndexerClient {
  return { listUsdcInflows: vi.fn().mockResolvedValue([]) }
}

/** A stub chain: the on-chain batch number follows the batches submitted. */
function stubCreditClient(
  txidOf: (seq: number) => string = () => 'CREDIT-TXID',
): CreditChainClient {
  let onChain = 0
  return {
    isPayToRekeyed: vi.fn().mockResolvedValue(true),
    submitCredit: vi.fn(async (_app: bigint, seq: number) => {
      onChain = seq
      return txidOf(seq)
    }),
    getOnChainLastBatchSeq: vi.fn(async () => onChain),
    getCapState: vi.fn(async () => OPEN_CAP),
    findCreditTxidByNote: vi.fn().mockResolvedValue(null),
    checkPayoutAddress: vi.fn().mockResolvedValue('ok'),
  }
}

beforeEach(() => {
  db.exec('DELETE FROM accruals')
  db.exec('DELETE FROM batches')
  db.exec('DELETE FROM batch_payouts')
  db.exec('DELETE FROM payees')
  db.exec('DELETE FROM backlog_days')
  db.exec('DELETE FROM nightly_runs')
  db.exec('DELETE FROM nightly_lease')
  db.exec('DELETE FROM maintainers')
  db.exec('DELETE FROM audit_status')
})

function fullyConfiguredDeps(overrides: Partial<Parameters<typeof runNightly>[0]> = {}) {
  return {
    indexer: emptyIndexer(),
    backup: vi.fn(() => '/backup/audit-2026.db'),
    creditClient: stubCreditClient(),
    assertGenesisMatches: () => {},
    env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
    log: () => {},
    ...overrides,
  }
}

describe('runNightly: order and stop conditions', () => {
  test('a backup failure stops the job before credit: no credit call, error propagates', async () => {
    const creditClient = stubCreditClient()
    const backup = vi.fn(() => {
      throw new Error('backup destination is unwritable')
    })

    await expect(
      runNightly({
        indexer: emptyIndexer(),
        backup,
        creditClient,
        assertGenesisMatches: () => {},
        env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
        log: () => {},
      }),
    ).rejects.toThrow('backup destination is unwritable')

    expect(backup).toHaveBeenCalledTimes(1)
    expect(creditClient.isPayToRekeyed).not.toHaveBeenCalled()
    expect(creditClient.submitCredit).not.toHaveBeenCalled()
  })

  test('PAYMENT_ROUTER_APP_ID unset: backup still runs, credit is skipped, resolves (exit 0)', async () => {
    const creditClient = stubCreditClient()
    const backup = vi.fn(() => '/backup/audit-2026.db')

    await expect(
      runNightly({
        indexer: emptyIndexer(),
        backup,
        creditClient,
        assertGenesisMatches: () => {},
        env: {},
        log: () => {},
      }),
    ).resolves.toMatchObject({ configSkip: 'PAYMENT_ROUTER_APP_ID is unset' })

    expect(backup).toHaveBeenCalledTimes(1)
    expect(creditClient.submitCredit).not.toHaveBeenCalled()
  })

  test('CREDITER_MNEMONIC unset (creditClient null): credit is skipped, resolves (exit 0)', async () => {
    const backup = vi.fn(() => '/backup/audit-2026.db')

    await expect(
      runNightly({
        indexer: emptyIndexer(),
        backup,
        creditClient: null,
        assertGenesisMatches: () => {},
        env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
        log: () => {},
      }),
    ).resolves.toMatchObject({ configSkip: expect.stringMatching(/^CREDITER_\w+ is unset$/) })

    expect(backup).toHaveBeenCalledTimes(1)
  })

  test('a fully configured run reconciles, backs up, then credits, in that order', async () => {
    const calls: string[] = []
    const indexer: IndexerClient = {
      listUsdcInflows: vi.fn(async () => {
        calls.push('reconcile')
        return []
      }),
    }
    const backup = vi.fn(() => {
      calls.push('backup')
      return '/backup/audit-2026.db'
    })
    const creditClient: CreditChainClient = {
      isPayToRekeyed: vi.fn(async () => {
        calls.push('credit')
        return true
      }),
      submitCredit: vi.fn().mockResolvedValue('CREDIT-TXID'),
      getOnChainLastBatchSeq: vi.fn().mockResolvedValue(0),
      getCapState: vi.fn(async () => OPEN_CAP),
      findCreditTxidByNote: vi.fn().mockResolvedValue(null),
      checkPayoutAddress: vi.fn().mockResolvedValue('ok'),
    }

    await runNightly({
      indexer,
      backup,
      creditClient,
      assertGenesisMatches: () => {},
      env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
      log: () => {},
    })

    expect(calls).toEqual(['reconcile', 'backup', 'credit'])
  })
})

describe('runNightly: credits every batch a large backlog needs', () => {
  test('120 payees: three credit() batches of 50, 50 and 20 in one run, onCredited once per batch', async () => {
    const payees = Array.from({ length: 120 }, (_, i) => i)
    writeAccruals(
      {
        route: 'lockfile',
        priceMicro: 120_000,
        packages: payees.map((i) => ({
          pkg: `nightly-pkg-${i}`,
          version: '1.0.0',
          auditor: `github:nightly-${i}`,
        })),
      },
      'TXID-NIGHTLY-MANY',
      0, // settled long ago: every pool share has matured
      1000,
    )
    for (const i of payees) upsertPayee(`github:nightly-${i}`, `ADDR-${i}`, 0, 0)
    const creditClient = stubCreditClient((seq) => `CREDIT-${seq}`)
    const credited: [number, string][] = []

    await runNightly({
      indexer: emptyIndexer(),
      backup: () => '/backup/audit-2026.db',
      creditClient,
      assertGenesisMatches: () => {},
      env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO, PAYOUT_MIN: '400' },
      log: () => {},
      now: () => 5000,
      onCredited: (seq, txid) => credited.push([seq, txid]),
    })

    expect(creditClient.submitCredit).toHaveBeenCalledTimes(3)
    const sizes = vi.mocked(creditClient.submitCredit).mock.calls.map((c) => c[2].payouts.length)
    expect(sizes).toEqual([50, 50, 20])
    expect(credited).toEqual([
      [1, 'CREDIT-1'],
      [2, 'CREDIT-2'],
      [3, 'CREDIT-3'],
    ])
  })

  test('a failed group stops the run; the next run continues from the on-chain batch number', async () => {
    const payees = Array.from({ length: 60 }, (_, i) => i)
    writeAccruals(
      {
        route: 'lockfile',
        priceMicro: 60_000,
        packages: payees.map((i) => ({
          pkg: `stop-pkg-${i}`,
          version: '1.0.0',
          auditor: `github:stop-${i}`,
        })),
      },
      'TXID-NIGHTLY-STOP',
      0,
      1000,
    )
    for (const i of payees) upsertPayee(`github:stop-${i}`, `ADDR-${i}`, 0, 0)
    let onChain = 0
    const submit = vi.fn<CreditChainClient['submitCredit']>(async (_app, seq) => {
      if (seq === 2) throw new Error('group rejected')
      onChain = seq
      return `CREDIT-${seq}`
    })
    const creditClient: CreditChainClient = {
      ...stubCreditClient(),
      submitCredit: submit,
      getOnChainLastBatchSeq: vi.fn(async () => onChain),
    }
    const env = { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO, PAYOUT_MIN: '400' }
    const deps = {
      indexer: emptyIndexer(),
      backup: () => '/backup/audit-2026.db',
      creditClient,
      assertGenesisMatches: () => {},
      env,
      log: () => {},
      now: () => 5000,
    }

    await expect(runNightly(deps)).rejects.toThrow('group rejected')
    expect(submit).toHaveBeenCalledTimes(2)

    submit.mockImplementation(async (_app, seq) => {
      onChain = seq
      return `CREDIT-${seq}`
    })
    await runNightly(deps)
    expect(submit.mock.calls.map((c) => c[1])).toEqual([1, 2, 2])
    expect(submit.mock.calls[2]?.[2].payouts).toHaveLength(10)
  })
})

describe('runNightly: backlog alert', () => {
  const DAY = 24 * 60 * 60 * 1000
  const ALERT = /ALERT matured unpaid payee total grew (\d+) nights in a row/

  // A payee without an address is never paid, so its balance only grows.
  function addBacklog(night: number): void {
    writeAccruals(
      {
        route: 'single-attest',
        priceMicro: 1000,
        packages: [{ pkg: `backlog-${night}`, version: '1.0.0', auditor: 'github:stuck' }],
      },
      `TXID-BACKLOG-${night}`,
      0,
      1,
    )
  }

  // One chain for every night: its batch number follows the submitted batches.
  let chain = stubCreditClient()
  beforeEach(() => {
    chain = stubCreditClient()
  })

  async function nightAt(night: number, lines: string[]): Promise<void> {
    await runNightly({
      indexer: emptyIndexer(),
      backup: () => '/backup/audit-2026.db',
      creditClient: chain,
      assertGenesisMatches: () => {},
      env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
      log: (line) => lines.push(line),
      now: () => night * DAY + 1000,
    })
  }

  test('fires on night 7 of growth, not on night 6', async () => {
    const alerts: boolean[] = []
    for (let night = 1; night <= 7; night++) {
      addBacklog(night)
      const lines: string[] = []
      await nightAt(night, lines)
      alerts.push(lines.some((line) => ALERT.test(line)))
    }
    expect(alerts).toEqual([false, false, false, false, false, false, true])
  })

  test('a night without growth resets the count', async () => {
    for (let night = 1; night <= 6; night++) {
      addBacklog(night)
      await nightAt(night, [])
    }
    await nightAt(7, []) // same total as night 6: no growth
    const lines: string[] = []
    addBacklog(8)
    await nightAt(8, lines)
    expect(lines.some((line) => ALERT.test(line))).toBe(false)
  })

  test('a drop in the total resets the count', async () => {
    for (let night = 1; night <= 6; night++) {
      addBacklog(night)
      await nightAt(night, [])
    }
    db.exec('UPDATE accruals SET frozen = 1') // the total falls to 0
    await nightAt(7, [])
    db.exec('UPDATE accruals SET frozen = 0')
    const lines: string[] = []
    await nightAt(8, lines)
    expect(lines.some((line) => ALERT.test(line))).toBe(false)
  })

  test('two runs on one day count as one night', async () => {
    for (let night = 1; night <= 6; night++) {
      addBacklog(night)
      await nightAt(night, [])
    }
    addBacklog(7)
    await nightAt(7, [])
    const lines: string[] = []
    addBacklog(8)
    await nightAt(7, lines) // second run on day 7, total grew again
    expect(lines.filter((line) => ALERT.test(line))).toHaveLength(1)
    expect(lines.join('\n')).toMatch(/grew 7 nights/)
  })
})

describe('runNightly: genesis guard (R3c)', () => {
  test('a genesis mismatch stops the job before reconcile: no reconcile, no backup, no credit', async () => {
    const indexer = emptyIndexer()
    const backup = vi.fn(() => '/backup/audit-2026.db')
    const creditClient = stubCreditClient()

    await expect(
      runNightly({
        indexer,
        backup,
        creditClient,
        assertGenesisMatches: () => {
          throw new Error(
            'algod genesis id "mainnet-v1.0" from https://mainnet-api.algonode.cloud ' +
              'does not match NETWORK=testnet; fix ALGOD_SERVER (or NETWORK)',
          )
        },
        env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
        log: () => {},
      }),
    ).rejects.toThrow(/algod genesis id .* does not match NETWORK=testnet.*ALGOD_SERVER/s)

    expect(indexer.listUsdcInflows).not.toHaveBeenCalled()
    expect(backup).not.toHaveBeenCalled()
    expect(creditClient.isPayToRekeyed).not.toHaveBeenCalled()
    expect(creditClient.submitCredit).not.toHaveBeenCalled()
  })

  test('an async assertGenesisMatches rejection also stops the job before reconcile', async () => {
    const indexer = emptyIndexer()
    const backup = vi.fn(() => '/backup/audit-2026.db')

    await expect(
      runNightly({
        indexer,
        backup,
        creditClient: null,
        assertGenesisMatches: async () => {
          throw new Error(
            'indexer genesis id "mainnet-v1.0" from https://mainnet-idx.algonode.cloud ' +
              'does not match NETWORK=testnet; fix INDEXER_URL (or NETWORK)',
          )
        },
        env: { PAYMENT_ROUTER_APP_ID: '123', PAY_TO_ADDRESS: PAY_TO },
        log: () => {},
      }),
    ).rejects.toThrow(/indexer genesis id .* does not match NETWORK=testnet.*INDEXER_URL/s)

    expect(indexer.listUsdcInflows).not.toHaveBeenCalled()
    expect(backup).not.toHaveBeenCalled()
  })
})

describe('runNightlyWithLease: run records (item N1.5)', () => {
  test('a successful run with nothing to credit records a null batch', async () => {
    const now = () => new Date('2026-02-01T03:17:00Z')

    const outcome = await runNightlyWithLease(fullyConfiguredDeps(), now)

    expect(outcome).toEqual({ status: 'success' })
    const run = getLastNightlyRun()
    expect(run?.started_at).toBe(now().getTime())
    expect(run?.ended_at).toBe(now().getTime())
    expect(run?.result).toBe('success')
    expect(run?.error).toBeNull()
    expect(run?.batch_seq).toBeNull()
    expect(run?.credit_txid).toBeNull()
    expect(getLastSuccessfulNightlyRun()?.id).toBe(run?.id)
  })

  test('a successful run that credits a batch records batch_seq and credit_txid', async () => {
    const attribution: Attribution = {
      route: 'single-attest',
      priceMicro: 1000,
      packages: [{ pkg: 'ms', version: '2.1.3', auditor: 'github:alice' }],
    }
    writeAccruals(attribution, 'TXID-NIGHTLY-CREDIT')
    const now = () => new Date('2026-02-01T03:17:00Z')

    const outcome = await runNightlyWithLease(fullyConfiguredDeps(), now)

    expect(outcome).toEqual({ status: 'success' })
    const run = getLastNightlyRun()
    expect(run?.result).toBe('success')
    expect(run?.batch_seq).toBe(1)
    expect(run?.credit_txid).toBe('CREDIT-TXID')
  })

  test('a failed run records the error, logs it, and never throws', async () => {
    const backup = vi.fn(() => {
      throw new Error('backup destination is unwritable')
    })
    const log = vi.fn()

    const outcome = await runNightlyWithLease(fullyConfiguredDeps({ backup, log }))

    expect(outcome).toEqual({ status: 'failed', error: 'backup destination is unwritable' })
    expect(log).toHaveBeenCalledWith('aupm-nightly: failed — backup destination is unwritable')
    const run = getLastNightlyRun()
    expect(run?.result).toBe('failed')
    expect(run?.error).toBe('backup destination is unwritable')
    expect(run?.batch_seq).toBeNull()
    expect(getLastSuccessfulNightlyRun()).toBeUndefined()
  })
})

describe('runNightlyWithLease: a throw from the lease/run-record calls never rejects (item N1.3)', () => {
  // For example SQLITE_BUSY, from an operator running nightly-main.ts in a
  // second process against the same DB file while the in-process scheduler
  // is mid-acquire — the scheduler calls runNightlyWithLease with `void`,
  // so a rejection here would be an unhandled rejection and kill the
  // server.
  test('acquireNightlyLease throwing resolves failed, logs, and does not reject', async () => {
    const schema = await import('./schema.js')
    const spy = vi.spyOn(schema, 'acquireNightlyLease').mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked')
    })
    const log = vi.fn()

    try {
      await expect(runNightlyWithLease(fullyConfiguredDeps({ log }))).resolves.toEqual({
        status: 'failed',
        error: 'SQLITE_BUSY: database is locked',
      })
      expect(log).toHaveBeenCalledWith('aupm-nightly: failed — SQLITE_BUSY: database is locked')
      // No run row: the throw happened before recordNightlyRunStart ever ran.
      expect(getLastNightlyRun()).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  test('recordNightlyRunStart throwing after the lease is taken resolves failed and releases the lease', async () => {
    const schema = await import('./schema.js')
    const spy = vi.spyOn(schema, 'recordNightlyRunStart').mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked')
    })
    const now = () => new Date('2026-02-01T03:17:00Z')

    const outcome = await runNightlyWithLease(fullyConfiguredDeps(), now)
    expect(outcome).toEqual({ status: 'failed', error: 'SQLITE_BUSY: database is locked' })
    // No run row: recordNightlyRunStart's own throw means no id to record
    // an end against.
    expect(getLastNightlyRun()).toBeUndefined()

    spy.mockRestore()

    // The lease was released in `finally` despite the throw — proven by a
    // normal run proceeding right after, with no stale-lease wait needed.
    const after = await runNightlyWithLease(fullyConfiguredDeps(), now)
    expect(after.status).toBe('success')
  })
})

describe('runNightlyWithLease: lease overlap and expiry (item N1.4)', () => {
  test('a second run started at the same instant exits without running, logging why', async () => {
    const now = () => new Date('2026-02-01T03:17:00Z')
    const first = fullyConfiguredDeps()
    const secondLog = vi.fn()
    const secondBackup = vi.fn(() => '/backup/audit-2026.db')

    // Blocks the first run mid-flight so the second run's acquire attempt
    // lands while the first run still holds the lease.
    let releaseFirstRun: () => void = () => {}
    const blocked = new Promise<void>((resolve) => {
      releaseFirstRun = resolve
    })
    // The first run's own eventual result does not matter to this test —
    // only that it still holds the lease at the moment the second run
    // attempts to acquire it. Failing it here is the simplest way to let
    // it finish (and release the lease, in its own `finally`) once
    // unblocked, without needing a working indexer/credit stub past this
    // point.
    first.backup = vi.fn(() => {
      throw new Error('first run: stop here, lease overlap already proven above')
    })
    const firstRunPromise = runNightlyWithLease(
      {
        ...first,
        assertGenesisMatches: () => blocked,
      },
      now,
    )

    const second = await runNightlyWithLease(
      fullyConfiguredDeps({ backup: secondBackup, log: secondLog }),
      now,
    )

    expect(second).toEqual({ status: 'lease-held' })
    expect(secondLog).toHaveBeenCalledWith(
      'aupm-nightly: another run already holds the lease; exiting',
    )
    expect(secondBackup).not.toHaveBeenCalled()

    releaseFirstRun()
    await firstRunPromise
  })

  test('a lease older than one hour counts as released and a new run proceeds', async () => {
    const staleHolderAt = new Date('2026-02-01T00:00:00Z')
    const staleRun = await runNightlyWithLease(fullyConfiguredDeps(), () => staleHolderAt)
    expect(staleRun.status).toBe('success')
    // runNightlyWithLease's own `finally` already released that run's
    // lease. Acquire a fresh one directly, at the same old timestamp and
    // never released, to simulate a crashed run that never reached its own
    // `finally` block — leaving a held-but-abandoned lease row in place for
    // the staleness check below.
    const { acquireNightlyLease } = await import('./schema.js')
    const abandonedHolder = acquireNightlyLease(staleHolderAt.getTime())
    expect(abandonedHolder).not.toBeNull()

    const stillFresh = await runNightlyWithLease(
      fullyConfiguredDeps(),
      () => new Date(staleHolderAt.getTime() + NIGHTLY_LEASE_STALE_MS - 1),
    )
    expect(stillFresh.status).toBe('lease-held')

    const afterStale = await runNightlyWithLease(
      fullyConfiguredDeps(),
      () => new Date(staleHolderAt.getTime() + NIGHTLY_LEASE_STALE_MS + 1),
    )
    expect(afterStale.status).toBe('success')
  })
})

describe('runNightlyWithLease: status push', () => {
  const DAY = 24 * 60 * 60 * 1000
  const now = () => new Date('2026-02-01T03:17:00Z')
  const crediterUnset = /^\w+ CREDITER_\w+ is unset$/

  function withPush(overrides: Partial<Parameters<typeof runNightly>[0]> = {}) {
    const push = vi.fn(async (_status: string, _msg: string) => {})
    return { push, deps: fullyConfiguredDeps({ push, ...overrides }) }
  }

  test('a normal run pushes up with the batch and the backlog', async () => {
    writeAccruals(
      {
        route: 'single-attest',
        priceMicro: 1000,
        packages: [{ pkg: 'p', version: '1.0.0', auditor: 'github:alice' }],
      },
      'TXID-PUSH-1',
    )
    const { push, deps } = withPush()

    await runNightlyWithLease(deps, now)

    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith('up', `${NETWORK} ok batch=1 backlog=0`)
  })

  test('a run with nothing to credit pushes up with batch none', async () => {
    const { push, deps } = withPush()

    await runNightlyWithLease(deps, now)

    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith('up', `${NETWORK} ok batch=none backlog=0`)
  })

  test('the backlog alert pushes down with the alert text', async () => {
    const chain = stubCreditClient()
    const pushes: [string, string][] = []
    const push = async (status: string, msg: string) => {
      pushes.push([status, msg])
    }
    for (let night = 1; night <= 7; night++) {
      writeAccruals(
        {
          route: 'single-attest',
          priceMicro: 1000,
          packages: [{ pkg: `b-${night}`, version: '1.0.0', auditor: 'github:stuck' }],
        },
        `TXID-PUSH-BACKLOG-${night}`,
        0,
        1,
      )
      const at = night * DAY + 1000
      const deps = fullyConfiguredDeps({ creditClient: chain, push, now: () => at })
      await runNightlyWithLease(deps, () => new Date(at))
    }

    expect(pushes.slice(0, 6).map(([status]) => status)).toEqual(Array(6).fill('up'))
    const [status, msg] = pushes[6] ?? []
    expect(status).toBe('down')
    expect(msg).toMatch(
      new RegExp(
        `^${NETWORK} ALERT matured unpaid payee total grew 7 nights in a row, now \\d+ micro-USDC$`,
      ),
    )
  })

  test('a failed run pushes down with the reason', async () => {
    const { push, deps } = withPush({
      backup: () => {
        throw new Error('backup destination is unwritable')
      },
    })

    await runNightlyWithLease(deps, now)

    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith(
      'down',
      `${NETWORK} failed — backup destination is unwritable`,
    )
  })

  test('a missing app id pushes down with the skip reason', async () => {
    const { push, deps } = withPush({ env: {} })

    await runNightlyWithLease(deps, now)

    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith('down', `${NETWORK} PAYMENT_ROUTER_APP_ID is unset`)
  })

  test('a missing crediter key pushes down with the skip reason', async () => {
    const { push, deps } = withPush({ creditClient: null })

    await runNightlyWithLease(deps, now)

    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith('down', expect.stringMatching(crediterUnset))
  })

  test('no push dependency means no push and the same outcome', async () => {
    await expect(runNightlyWithLease(fullyConfiguredDeps(), now)).resolves.toEqual({
      status: 'success',
    })
  })

  test('a held lease pushes nothing', async () => {
    const { push, deps } = withPush()
    acquireNightlyLease(now().getTime())

    const outcome = await runNightlyWithLease(deps, now)

    expect(outcome).toEqual({ status: 'lease-held' })
    expect(push).not.toHaveBeenCalled()
  })

  test('a push that rejects leaves the outcome unchanged and logs the error name', async () => {
    const log = vi.fn()
    const push = vi.fn(async () => {
      throw new TypeError('https://kuma.example/api/push/SECRET-TOKEN refused')
    })

    const outcome = await runNightlyWithLease(fullyConfiguredDeps({ push, log }), now)

    expect(outcome).toEqual({ status: 'success' })
    expect(log).toHaveBeenCalledWith('aupm-nightly: push failed — TypeError')
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET-TOKEN')
  })
})

describe('runNightly: ledger check', () => {
  const NOW = Date.now()
  const HOUR = 60 * 60 * 1000
  const ZERO = { pin: 0n, pot: 0n, dct: 0n, pdt: 0n, payToBalance: 0n }

  function runWith(
    totals: Partial<typeof ZERO>,
    lines: string[],
    overrides: Partial<Parameters<typeof runNightly>[0]> = {},
  ) {
    return runNightly(
      fullyConfiguredDeps({
        routerReader: { readRouterTotals: async () => ({ ...ZERO, ...totals }) },
        log: (line: string) => lines.push(line),
        now: () => NOW,
        ...overrides,
      }),
    )
  }

  function indexerWithDust(ageMs: number): IndexerClient {
    const inflow = { txid: 'DUST', amountMicro: 1500, confirmedAt: (NOW - ageMs) / 1000 }
    return { listUsdcInflows: vi.fn().mockResolvedValue([inflow]) }
  }

  test('a ledger that matches the chain logs OK and raises no alert', async () => {
    const lines: string[] = []
    const summary = await runWith({}, lines)
    expect(summary.alert).toBeNull()
    expect(lines.filter((l) => l.startsWith('aupm-nightly: ledger check OK'))).toHaveLength(1)
  })

  test('a global that differs from the ledger raises the alert', async () => {
    const lines: string[] = []
    const summary = await runWith({ pot: 5n, pin: 5n, dct: 5n }, lines)
    expect(summary.alert).toContain('batch mismatch pot chain=5 ledger=0')
    expect(lines.some((l) => l.startsWith('aupm-nightly: ledger check MISMATCH'))).toBe(true)
  })

  test('a ledger excess raises the alert', async () => {
    writeAccruals(
      {
        route: 'single-attest',
        priceMicro: 1000,
        packages: [{ pkg: 'excess', version: '1.0.0', auditor: 'github:a' }],
      },
      'TXID-EXCESS',
      0,
      1,
    )
    const lines: string[] = []
    const rekeyOff = { ...stubCreditClient(), isPayToRekeyed: vi.fn().mockResolvedValue(false) }
    const summary = await runWith({}, lines, { creditClient: rekeyOff })
    expect(summary.alert).toContain('ledger excess 1000 micro-USDC')
  })

  test('a payment that settles during the check raises no ledger excess', async () => {
    const settleDuringRead = async () => {
      writeAccruals(
        {
          route: 'single-attest',
          priceMicro: 1000,
          packages: [{ pkg: 'racing', version: '1.0.0', auditor: 'github:a' }],
        },
        'TXID-RACE',
        0,
        1,
      )
      return { ...ZERO, payToBalance: 1000n }
    }
    const lines: string[] = []
    const rekeyOff = { ...stubCreditClient(), isPayToRekeyed: vi.fn().mockResolvedValue(false) }
    const summary = await runWith({}, lines, {
      creditClient: rekeyOff,
      routerReader: { readRouterTotals: settleDuringRead },
    })
    expect(summary.alert).toBeNull()
    expect(lines.some((l) => l.includes('ledger check OK') && l.includes('gap=1000'))).toBe(true)
  })

  test('payTo holding more than the ledger expects logs the gap and raises no alert', async () => {
    const lines: string[] = []
    const summary = await runWith({ payToBalance: 700n }, lines)
    expect(summary.alert).toBeNull()
    expect(lines.some((l) => l.includes('ledger check OK') && l.includes('gap=700'))).toBe(true)
  })

  test('a skipped inflow of the last 48 hours raises the alert', async () => {
    const lines: string[] = []
    const summary = await runWith({}, lines, { indexer: indexerWithDust(47 * HOUR) })
    expect(summary.alert).toContain('skipped inflow DUST amount_micro=1500')
  })

  test('a skipped inflow older than 48 hours stays in the log only', async () => {
    const lines: string[] = []
    const summary = await runWith({}, lines, { indexer: indexerWithDust(49 * HOUR) })
    expect(summary.alert).toBeNull()
    expect(lines.some((l) => l.includes('reconcile skipped DUST'))).toBe(true)
  })

  test('the ledger alert is appended to the backlog alert', async () => {
    const DAY = 24 * HOUR
    const chain = stubCreditClient()
    for (let night = 1; night <= 7; night++) {
      writeAccruals(
        {
          route: 'single-attest',
          priceMicro: 1000,
          packages: [{ pkg: `kept-${night}`, version: '1.0.0', auditor: 'github:stuck' }],
        },
        `TXID-KEPT-${night}`,
        0,
        1,
      )
      const summary = await runWith({ pot: 1n, pin: 1n, dct: 1n }, [], {
        creditClient: chain,
        now: () => night * DAY + 1000,
      })
      if (night === 7) {
        expect(summary.alert).toMatch(/^ALERT matured unpaid payee total grew 7 nights/)
        expect(summary.alert).toContain('; ALERT ledger check: batch mismatch')
      }
    }
  })
})

function seedStatus(pkg: string, version: string, status: string) {
  upsertStatus.run(pkg, version, status, null, null, 1, null, null, null, null)
}

function syncDeps(findLinks: (pkg: string) => Promise<{ ens: string; source: 'npm' | 'repo' }[]>) {
  return {
    findLinks,
    ens: { getAddress: vi.fn(async () => null) },
    chain: { checkPayoutAddress: vi.fn().mockResolvedValue('ok') },
  }
}

describe('syncReviewedMaintainers', () => {
  const ALICE = { ens: 'alice.eth', source: 'npm' as const }

  test('syncs each package with a COMMUNITY_REVIEWED version once', async () => {
    seedStatus('a', '1.0.0', 'COMMUNITY_REVIEWED')
    seedStatus('a', '1.0.1', 'COMMUNITY_REVIEWED')
    seedStatus('@s/b', '2.0.0', 'COMMUNITY_REVIEWED')
    seedStatus('c', '1.0.0', 'UNREVIEWED')
    const findLinks = vi.fn(async (_pkg: string) => [ALICE])
    const result = await syncReviewedMaintainers(syncDeps(findLinks), 1000, () => {})
    expect(result).toEqual({ packages: 2, failed: 0 })
    expect(findLinks.mock.calls.map((c) => c[0]).sort()).toEqual(['@s/b', 'a'])
  })

  test('a read error is logged, the other package is synced, credit still runs', async () => {
    seedStatus('bad', '1.0.0', 'COMMUNITY_REVIEWED')
    seedStatus('good', '1.0.0', 'COMMUNITY_REVIEWED')
    const findLinks = vi.fn(async (pkg: string) => {
      if (pkg === 'bad') throw new Error('npm 503')
      return [ALICE]
    })
    const log = vi.fn()
    const creditClient = stubCreditClient()
    const deps = fullyConfiguredDeps({ maintainerSync: syncDeps(findLinks), log, creditClient })
    await runNightly(deps)
    expect(listMaintainers('good').map((m) => m.identity)).toEqual(['ens:alice.eth'])
    expect(listMaintainers('bad')).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('bad'))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('npm 503'))
    expect(creditClient.getOnChainLastBatchSeq).toHaveBeenCalled()
  })

  test('without sync deps the step logs one line and credit still runs', async () => {
    const log = vi.fn()
    const creditClient = stubCreditClient()
    const deps = fullyConfiguredDeps({ maintainerSync: null, log, creditClient })
    await runNightly(deps)
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('maintainer'))
    expect(lines).toHaveLength(1)
    expect(creditClient.getOnChainLastBatchSeq).toHaveBeenCalled()
  })

  test('a revoked maintainer gets no new accrual from a payment after the revoke', async () => {
    seedStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED')
    const attribution: Attribution = {
      route: 'single-attest',
      priceMicro: 1000,
      packages: [{ pkg: 'ms', version: '2.1.3', auditor: 'github:alice' }],
    }
    let links = [ALICE]
    const deps = syncDeps(async () => links)
    await syncReviewedMaintainers(deps, 1000, () => {})
    writeAccruals(attribution, 'TX-BEFORE', 2000, 0)
    links = []
    await syncReviewedMaintainers(deps, 3000, () => {})
    writeAccruals(attribution, 'TX-AFTER', 4000, 0)
    const share = (txid: string) =>
      getAccrualsForTxid(txid)
        .filter((r) => r.role === 'maintainer')
        .map((r) => [r.identity, r.amount_micro])
    expect(share('TX-BEFORE')).toEqual([['ens:alice.eth', 250]])
    expect(share('TX-AFTER')).toEqual([['treasury', 250]])
  })
})
