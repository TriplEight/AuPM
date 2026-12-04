import type { CreditChainClient } from '../claims/credit.js'
import {
  activeMaintainers,
  deletePayee,
  getPayee,
  listMaintainers,
  revokeMaintainer,
  upsertMaintainer,
  upsertPayee,
} from '../claims/ledger.js'
import db from '../claims/schema.js'
import { type EnsReader, readAlgorandPayout } from './ens.js'
import type { FoundLink } from './links.js'

export type SyncDeps = {
  findLinks: (pkg: string) => Promise<FoundLink[]>
  ens: EnsReader
  chain: Pick<CreditChainClient, 'checkPayoutAddress'>
}

export type MaintainerView = {
  ens: string
  source: 'npm' | 'repo'
  onboardedAt: number
  payoutReady: boolean
}

export type SyncResult = {
  added: string[]
  revoked: string[]
  payeesUpdated: string[]
  maintainers: MaintainerView[]
}

const ENS_PREFIX = 'ens:'

/** The active maintainers of a package. `payoutReady` here means a payee row exists. */
export function listActiveMaintainers(pkg: string): MaintainerView[] {
  return listMaintainers(pkg)
    .filter((row) => row.revoked_at === null)
    .map((row) => ({
      ens: row.identity.slice(ENS_PREFIX.length),
      source: row.source,
      onboardedAt: row.onboarded_at,
      payoutReady: getPayee(row.identity) !== undefined,
    }))
}

/** The sorted ENS names of the active maintainers of a package. */
export function maintainerNames(pkg: string): string[] {
  return listActiveMaintainers(pkg)
    .map((m) => m.ens)
    .sort()
}

export type PayeeEntry = { pkg: string; maintainers: string[] }

/** One entry per distinct package that has an active maintainer, sorted by package name. */
export function payeesOf(pkgs: Iterable<string>): PayeeEntry[] {
  return [...new Set(pkgs)]
    .sort()
    .map((pkg) => ({ pkg, maintainers: maintainerNames(pkg) }))
    .filter((entry) => entry.maintainers.length > 0)
}

type Plan = {
  identity: string
  address: string | null
  /** The address passed the opt-in check and becomes the payee. */
  approved: boolean
  /** The payee row no longer matches a valid address and must go. */
  clear: boolean
}

async function planPayee(link: FoundLink, deps: SyncDeps): Promise<Plan> {
  const identity = `${ENS_PREFIX}${link.ens}`
  const address = await readAlgorandPayout(link.ens, deps.ens)
  if (address === null) return { identity, address, approved: false, clear: true }
  if (getPayee(identity)?.payout_address === address) {
    return { identity, address, approved: false, clear: false }
  }
  const status = await deps.chain.checkPayoutAddress(address)
  const approved = status === 'ok'
  return { identity, address, approved, clear: !approved }
}

/**
 * Brings the maintainers of a package in line with its funding links. Every network
 * read runs first; a read error throws and leaves all rows unchanged. One transaction
 * then writes the maintainer rows and the payee rows.
 */
export async function syncPackageMaintainers(
  pkg: string,
  deps: SyncDeps,
  now: number = Date.now(),
): Promise<SyncResult> {
  const links = await deps.findLinks(pkg)
  const plans: Plan[] = []
  for (const link of links) plans.push(await planPayee(link, deps))

  const wanted = new Set(plans.map((p) => p.identity))
  const result: SyncResult = { added: [], revoked: [], payeesUpdated: [], maintainers: [] }
  db.transaction(() => {
    const active = new Set(activeMaintainers(pkg))
    for (const identity of active) {
      if (!wanted.has(identity)) {
        revokeMaintainer(pkg, identity, now)
        result.revoked.push(identity)
      }
    }
    for (const link of links) {
      const identity = `${ENS_PREFIX}${link.ens}`
      if (!active.has(identity)) result.added.push(identity)
      upsertMaintainer(pkg, identity, link.source, now)
    }
    for (const plan of plans) {
      if (plan.clear) deletePayee(plan.identity)
      if (plan.approved && plan.address !== null) {
        upsertPayee(plan.identity, plan.address, now, now)
        result.payeesUpdated.push(plan.identity)
      }
    }
  })()

  result.maintainers = listActiveMaintainers(pkg)
  return result
}
