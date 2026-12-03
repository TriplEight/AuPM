// proxy/src/claims/credit-plan-main.ts
//
// The operator command that prints the batch the next nightly credit step would send, as JSON.
// It writes nothing, signs nothing and needs no crediter key. It reads the USDC opt-in of each
// payout address and, unless `--no-cap` is set, the payout cap of the PaymentRouter.
//
// Run with: pnpm -C proxy credit-plan [--no-cap]

import { USDC_ASA_ID } from '../config.js'
import db from '../db.js'
import { buildAlgodCapReader, buildAlgodPayoutChecker } from './credit.js'
import { buildCreditPlan } from './credit-plan.js'
import { buildAlgodFromEnv } from './nightly-wiring.js'

async function main(): Promise<void> {
  const algod = buildAlgodFromEnv()
  const plan = await buildCreditPlan(
    {
      checkPayoutAddress: buildAlgodPayoutChecker(algod, BigInt(USDC_ASA_ID)),
      getCapState: buildAlgodCapReader(algod),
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
