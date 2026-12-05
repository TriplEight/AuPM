import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, test, vi } from 'vitest'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-maintainer-sync-test-${randomUUID()}.db`)

const { default: db } = await import('../claims/schema.js')
const { activeMaintainers, getPayee, listMaintainers, upsertMaintainer, upsertPayee } =
  await import('../claims/ledger.js')
const { EnsReadError } = await import('./ens.js')
const { LinkReadError } = await import('./links.js')
const { listActiveMaintainers, syncPackageMaintainers } = await import('./sync.js')

type Status = 'ok' | 'not-opted-in' | 'frozen'

const ADDR_A = algosdk.generateAccount().addr.toString()
const ADDR_B = algosdk.generateAccount().addr.toString()

function hexOf(address: string): string {
  return `0x${Buffer.from(algosdk.decodeAddress(address).publicKey).toString('hex')}`
}

function setup(opts: {
  links?: { ens: string; source: 'npm' | 'repo' }[] | Error
  records?: Record<string, string | null | Error>
  status?: Status
}) {
  const findLinks = vi.fn(async () => {
    if (opts.links instanceof Error) throw opts.links
    return opts.links ?? []
  })
  const getAddress = vi.fn(async (name: string) => {
    const rec = opts.records?.[name] ?? null
    if (rec instanceof Error) throw rec
    return rec === null ? null : hexOf(rec)
  })
  const checkPayoutAddress = vi.fn(async () => opts.status ?? 'ok')
  return {
    deps: { findLinks, ens: { getAddress }, chain: { checkPayoutAddress } },
    checkPayoutAddress,
  }
}

const ALICE = { ens: 'alice.eth', source: 'npm' as const }

beforeEach(() => {
  db.exec('DELETE FROM maintainers; DELETE FROM payees')
})

describe('syncPackageMaintainers', () => {
  test('a new link is added with onboarded_at = now', async () => {
    const { deps } = setup({ links: [ALICE] })
    const result = await syncPackageMaintainers('pkg', deps, 1000)
    expect(result.added).toEqual(['ens:alice.eth'])
    expect(listMaintainers('pkg')[0]?.onboarded_at).toBe(1000)
  })

  test('the same link again changes nothing', async () => {
    const { deps } = setup({ links: [ALICE] })
    await syncPackageMaintainers('pkg', deps, 1000)
    const again = await syncPackageMaintainers('pkg', deps, 2000)
    expect(again.added).toEqual([])
    expect(again.revoked).toEqual([])
    expect(listMaintainers('pkg')[0]?.onboarded_at).toBe(1000)
  })

  test('a link that is gone is revoked, and its payee row stays', async () => {
    const first = setup({ links: [ALICE], records: { 'alice.eth': ADDR_A } })
    await syncPackageMaintainers('pkg', first.deps, 1000)
    const second = setup({ links: [] })
    const result = await syncPackageMaintainers('pkg', second.deps, 2000)
    expect(result.revoked).toEqual(['ens:alice.eth'])
    expect(activeMaintainers('pkg')).toEqual([])
    expect(getPayee('ens:alice.eth')?.payout_address).toBe(ADDR_A)
  })

  test('a link read error aborts and changes no row', async () => {
    upsertMaintainer('pkg', 'ens:alice.eth', 'npm', 500)
    const { deps } = setup({ links: new LinkReadError('boom') })
    await expect(syncPackageMaintainers('pkg', deps, 1000)).rejects.toBeInstanceOf(LinkReadError)
    expect(activeMaintainers('pkg')).toEqual(['ens:alice.eth'])
  })

  test('an ENS read error aborts the whole sync with no row change', async () => {
    const { deps } = setup({
      links: [ALICE, { ens: 'bob.eth', source: 'repo' }],
      records: { 'alice.eth': ADDR_A, 'bob.eth': new EnsReadError('bob.eth', new Error('rpc')) },
    })
    await expect(syncPackageMaintainers('pkg', deps, 1000)).rejects.toBeInstanceOf(EnsReadError)
    expect(listMaintainers('pkg')).toEqual([])
    expect(getPayee('ens:alice.eth')).toBeUndefined()
  })

  test('an address that has opted in becomes a payee', async () => {
    const { deps } = setup({ links: [ALICE], records: { 'alice.eth': ADDR_A } })
    const result = await syncPackageMaintainers('pkg', deps, 1000)
    expect(getPayee('ens:alice.eth')?.payout_address).toBe(ADDR_A)
    expect(result.payeesUpdated).toEqual(['ens:alice.eth'])
    expect(result.maintainers[0]?.payoutReady).toBe(true)
    expect(JSON.stringify(result)).not.toContain(ADDR_A)
  })

  test('an address that has not opted in gives no payee and payoutReady false', async () => {
    const { deps } = setup({
      links: [ALICE],
      records: { 'alice.eth': ADDR_A },
      status: 'not-opted-in',
    })
    const result = await syncPackageMaintainers('pkg', deps, 1000)
    expect(getPayee('ens:alice.eth')).toBeUndefined()
    expect(result.payeesUpdated).toEqual([])
    expect(result.maintainers[0]?.payoutReady).toBe(false)
  })

  test('no ENS record gives no payee and payoutReady false', async () => {
    const { deps, checkPayoutAddress } = setup({ links: [ALICE] })
    const result = await syncPackageMaintainers('pkg', deps, 1000)
    expect(checkPayoutAddress).not.toHaveBeenCalled()
    expect(result.maintainers[0]?.payoutReady).toBe(false)
  })

  test('an unchanged address makes no opt-in check', async () => {
    const { deps, checkPayoutAddress } = setup({ links: [ALICE], records: { 'alice.eth': ADDR_A } })
    await syncPackageMaintainers('pkg', deps, 1000)
    checkPayoutAddress.mockClear()
    const result = await syncPackageMaintainers('pkg', deps, 2000)
    expect(checkPayoutAddress).not.toHaveBeenCalled()
    expect(result.payeesUpdated).toEqual([])
    expect(result.maintainers[0]?.payoutReady).toBe(true)
  })

  test('a changed address follows only after the opt-in check', async () => {
    upsertPayee('ens:alice.eth', ADDR_A, 100, 100)
    const refused = setup({
      links: [ALICE],
      records: { 'alice.eth': ADDR_B },
      status: 'not-opted-in',
    })
    const r1 = await syncPackageMaintainers('pkg', refused.deps, 1000)
    expect(getPayee('ens:alice.eth')).toBeUndefined()
    expect(r1.maintainers[0]?.payoutReady).toBe(false)

    const ok = setup({ links: [ALICE], records: { 'alice.eth': ADDR_B } })
    const r2 = await syncPackageMaintainers('pkg', ok.deps, 2000)
    expect(getPayee('ens:alice.eth')?.payout_address).toBe(ADDR_B)
    expect(r2.payeesUpdated).toEqual(['ens:alice.eth'])
  })

  test('a record that is now gone deletes the payee row', async () => {
    upsertPayee('ens:alice.eth', ADDR_A, 100, 100)
    const { deps } = setup({ links: [ALICE] })
    const result = await syncPackageMaintainers('pkg', deps, 1000)
    expect(getPayee('ens:alice.eth')).toBeUndefined()
    expect(result.maintainers[0]?.payoutReady).toBe(false)
    expect(listActiveMaintainers('pkg')[0]?.payoutReady).toBe(false)
  })

  test('the sync answer and the list agree on payoutReady', async () => {
    const { deps } = setup({ links: [ALICE], records: { 'alice.eth': ADDR_A } })
    const result = await syncPackageMaintainers('pkg', deps, 1000)
    expect(result.maintainers).toEqual(listActiveMaintainers('pkg'))
  })
})
