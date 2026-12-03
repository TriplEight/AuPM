// proxy/src/claims/credit-plan.ts
//
// The read-only plan of the next credit batch. It runs the same selection as the nightly credit
// step (selectDuePayees, admitPayees, planCreditBatch, groupForCredit) and stops before the batch
// opens. It writes no row, signs nothing and sends nothing, so it needs no crediter key.

import algosdk from 'algosdk'
import { payoutRulesFromEnv } from './attribution-rules.js'
import {
  admitPayees,
  type CreditChainClient,
  type DuePayee,
  type HeldPayee,
  payoutRoom,
  planCreditBatch,
  selectDuePayees,
} from './credit.js'
import {
  type CreditPayout,
  groupForCredit,
  listCreditCandidates,
  listPayeeBalances,
  listPayees,
} from './ledger.js'

/** The amounts of the planned batch, as credit() takes them, without the payout list. */
export interface PlannedTotals {
  newTotalMicro: number
  unattributedMicro: number
  treasuryExtraMicro: number
}

/** The batch that the next nightly credit step would send. */
export interface CreditPlan {
  due: DuePayee[]
  payouts: CreditPayout[]
  unmapped: string[]
  held: HeldPayee[]
  totals: PlannedTotals
  capSkipped: boolean
}

export interface CreditPlanOptions {
  env: NodeJS.ProcessEnv
  now: number
  /** Skip the cap read and plan as if the cap room were unlimited. */
  noCap: boolean
}

/** The chain reads of the plan. */
export type CreditPlanDeps = Pick<CreditChainClient, 'checkPayoutAddress' | 'getCapState'>

const UNLIMITED_ROOM = BigInt(Number.MAX_SAFE_INTEGER)

async function readRoom(deps: CreditPlanDeps, appId: bigint | null, noCap: boolean) {
  if (noCap) return UNLIMITED_ROOM
  if (appId === null) {
    throw new Error('credit-plan: PAYMENT_ROUTER_APP_ID is not set. Set it, or pass --no-cap.')
  }
  try {
    return payoutRoom(await deps.getCapState(appId))
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err)
    throw new Error(
      `credit-plan: the payout cap read failed (${cause}). ` +
        'Check the algod settings, or pass --no-cap to plan without the cap.',
    )
  }
}

function reservedAddresses(env: NodeJS.ProcessEnv, appId: bigint | null): Set<string> {
  const reserved = new Set<string>()
  if (env.PAY_TO_ADDRESS) reserved.add(env.PAY_TO_ADDRESS)
  if (appId !== null) reserved.add(algosdk.getApplicationAddress(appId).toString())
  return reserved
}

/** Plans the next credit batch from the ledger and the chain reads. Writes nothing. */
export async function buildCreditPlan(
  deps: CreditPlanDeps,
  options: CreditPlanOptions,
): Promise<CreditPlan> {
  const { env, now, noCap } = options
  const appId = env.PAYMENT_ROUTER_APP_ID ? BigInt(env.PAYMENT_ROUTER_APP_ID) : null
  const room = await readRoom(deps, appId, noCap)

  const rules = payoutRulesFromEnv(env)
  const { due, unmapped } = selectDuePayees(listPayeeBalances(now), listPayees(), now, rules)
  const ctx = { client: deps, reserved: reservedAddresses(env, appId), log: () => undefined }
  const { addresses, held } = await admitPayees(ctx, due, room)
  const plan = planCreditBatch(listCreditCandidates(), addresses, now)
  const { payouts, ...totals } = groupForCredit(plan)
  return { due, payouts, unmapped, held, totals, capSkipped: noCap }
}
