// proxy/src/claims/credit-plan.ts
//
// The read-only plan of the next credit batch. It runs the same selection as the nightly credit
// step (selectDuePayees, admitPayees, planCreditBatch, groupForCredit) and stops before the batch
// opens. It writes no row, signs nothing and sends nothing, so it needs no crediter key.

import algosdk from 'algosdk'
import { payoutRulesFromEnv } from './attribution-rules.js'
import {
  admitPayees,
  assertPayoutsValid,
  type CreditChainClient,
  type CreditSkipReason,
  capExhausted,
  type DuePayee,
  type HeldPayee,
  type PendingAction,
  payoutRoom,
  pendingBatchAction,
  planCreditBatch,
  resolveCreditTarget,
  selectDuePayees,
} from './credit.js'
import {
  type CreditPayout,
  getPendingBatch,
  groupForCredit,
  listBatchPayouts,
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

/** The state that the next nightly credit step acts on. */
export type CreditPlanState = 'planned' | CreditSkipReason | `pending-${PendingAction}`

/** The batch that the next nightly credit step would send. */
export interface CreditPlan {
  state: CreditPlanState
  /** One line that says what the nightly step does in this state. */
  message: string
  /** The batch seq of the pending batch, when `state` starts with `pending-`. */
  pendingBatchSeq: number | null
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
export type CreditPlanDeps = Pick<
  CreditChainClient,
  'checkPayoutAddress' | 'getCapState' | 'isPayToRekeyed' | 'getOnChainLastBatchSeq'
>

const UNLIMITED_ROOM = BigInt(Number.MAX_SAFE_INTEGER)

const STOP_MESSAGES: Record<CreditSkipReason, string> = {
  'app-id-unset': 'PAYMENT_ROUTER_APP_ID is not set: nightly sends nothing',
  'payto-not-rekeyed': 'payTo is not rekeyed to the app: nightly stops',
  'cap-exhausted': 'cap exhausted: nothing sent until the next cap period',
  'nothing-to-credit': 'nothing to credit: nightly sends nothing',
}

const EMPTY_TOTALS: PlannedTotals = {
  newTotalMicro: 0,
  unattributedMicro: 0,
  treasuryExtraMicro: 0,
}

function emptyPlan(state: CreditPlanState, message: string, noCap: boolean): CreditPlan {
  return {
    state,
    message,
    pendingBatchSeq: null,
    due: [],
    payouts: [],
    unmapped: [],
    held: [],
    totals: EMPTY_TOTALS,
    capSkipped: noCap,
  }
}

async function readCapState(deps: CreditPlanDeps, appId: bigint) {
  try {
    return await deps.getCapState(appId)
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err)
    throw new Error(
      `credit-plan: the payout cap read failed (${cause}). ` +
        'Check the algod settings, or pass --no-cap to plan without the cap.',
    )
  }
}

const PENDING_MESSAGES: Record<PendingAction, (seq: number) => string> = {
  recover: (seq) => `pending batch ${seq} is credited on-chain: nightly records its txid`,
  resend: (seq) => `pending batch ${seq} would be resent`,
  release: (seq) =>
    `pending batch ${seq} has an unsendable payout: nightly releases it and plans a new batch`,
}

function reservedAddresses(payTo: string, appId: bigint): Set<string> {
  return new Set([payTo, algosdk.getApplicationAddress(appId).toString()])
}

/**
 * Reports what the next nightly credit step does: the same gates in the same order as the
 * step, then the batch it plans. Reads the ledger and the chain. Writes nothing.
 */
export async function buildCreditPlan(
  deps: CreditPlanDeps,
  options: CreditPlanOptions,
): Promise<CreditPlan> {
  const { env, now, noCap } = options
  const target = await resolveCreditTarget(deps, env)
  if ('stop' in target) return emptyPlan(target.stop, STOP_MESSAGES[target.stop], noCap)
  const { appId, payTo } = target
  const ctx = { client: deps, reserved: reservedAddresses(payTo, appId), log: () => undefined }

  const pending = getPendingBatch(Number(appId))
  if (pending) {
    const onChain = await deps.getOnChainLastBatchSeq(appId)
    const action = await pendingBatchAction(ctx, Number(appId), pending, onChain)
    if (action === 'resend') assertPayoutsValid(listBatchPayouts(Number(appId), pending.batch_seq))
    const plan = emptyPlan(`pending-${action}`, PENDING_MESSAGES[action](pending.batch_seq), noCap)
    return { ...plan, pendingBatchSeq: pending.batch_seq }
  }

  let room = UNLIMITED_ROOM
  if (!noCap) {
    const capState = await readCapState(deps, appId)
    if (capExhausted(capState)) {
      return emptyPlan('cap-exhausted', STOP_MESSAGES['cap-exhausted'], noCap)
    }
    room = payoutRoom(capState)
  }

  const rules = payoutRulesFromEnv(env)
  const { due, unmapped } = selectDuePayees(listPayeeBalances(now), listPayees(), now, rules)
  const { addresses, held } = await admitPayees(ctx, due, room)
  const batch = planCreditBatch(listCreditCandidates(), addresses, now)
  if (batch.counted.length === 0 && batch.paid.length === 0) {
    return {
      ...emptyPlan('nothing-to-credit', STOP_MESSAGES['nothing-to-credit'], noCap),
      due,
      unmapped,
      held,
    }
  }
  const { payouts, ...totals } = groupForCredit(batch)
  assertPayoutsValid(payouts)
  return {
    state: 'planned',
    message: 'the batch that nightly would send',
    pendingBatchSeq: null,
    due,
    payouts,
    unmapped,
    held,
    totals,
    capSkipped: noCap,
  }
}
