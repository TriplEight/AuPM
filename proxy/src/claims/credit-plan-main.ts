// proxy/src/claims/credit-plan-main.ts
//
// The operator command that prints the state the next nightly credit step acts on, as JSON:
// a stop reason, a pending batch, or the batch it would send.
// It writes nothing, signs nothing and needs no crediter key. It reads the payTo rekey, the on-chain last batch, the USDC opt-in of each
// payout address and, unless `--no-cap` is set, the payout cap of the PaymentRouter.
//
// Run with: pnpm -C proxy credit-plan [--no-cap]

import { USDC_ASA_ID } from '../config.js'
import db from '../db.js'
import {
  buildAlgodCapReader,
  buildAlgodLastBatchSeqReader,
  buildAlgodPayoutChecker,
  buildAlgodRekeyChecker,
} from './credit.js'
import { buildCreditPlan } from './credit-plan.js'
import { buildAlgodFromEnv } from './nightly-wiring.js'

async function main(): Promise<void> {
  const algod = buildAlgodFromEnv()
  const plan = await buildCreditPlan(
    {
      checkPayoutAddress: buildAlgodPayoutChecker(algod, BigInt(USDC_ASA_ID)),
      getCapState: buildAlgodCapReader(algod),
      isPayToRekeyed: buildAlgodRekeyChecker(algod),
      getOnChainLastBatchSeq: buildAlgodLastBatchSeqReader(algod),
    },
    { env: process.env, now: Date.now(), noCap: process.argv.includes('--no-cap') },
  )
  console.log(JSON.stringify(plan, null, 2))
}

main()
  .catch((error: unknown) => {
    console.error('aupm-credit-plan: failed —', error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => {
    db.close()
  })
