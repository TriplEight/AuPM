// cli/src/attest.ts
//
// `aupm attest <lockfile> [--donate] [--out <path>]` — requests a signed
// lockfile attestation via the MCP attest_lockfile handler and writes the
// envelope to disk. Donation is opt-in: without --donate,
// the reviewed entries are withheld, not refused — the CLI still writes
// the partial attestation, prints the withheld count, and exits 0.
import fs from 'node:fs'
import {
  ConfigError,
  type MultiplierSetting,
  resolveDonate,
  resolveMultiplier,
} from 'aupm-mcp/config'
import { formatMicroUsd } from 'aupm-mcp/money'
import { attestLockfileTool } from 'aupm-mcp/tools/attest'
import { countsFromSummary, donorKeyExists, summaryLines } from './summary.js'

const DEFAULT_OUT_PATH = 'aupm-attestation.json'
const USAGE = 'Usage: aupm attest <lockfile> [--donate|--no-donate] [--out <path>]'

interface ParsedAttestArgs {
  lockfilePath?: string
  donateFlag?: boolean
  outPath: string
}

/**
 * Thrown by parseAttestArgv when --out is the final argv element and has no
 * value. A usage error, not a skip: the caller must reject the run.
 */
export class AttestArgvUsageError extends Error {}

function parseAttestArgv(argv: string[]): ParsedAttestArgs {
  const result: ParsedAttestArgs = { outPath: DEFAULT_OUT_PATH }
  let index = 0
  while (index < argv.length) {
    const arg = argv[index]
    if (arg === '--donate' || arg === '--no-donate') {
      result.donateFlag = arg === '--donate'
      index += 1
    } else if (arg === '--out') {
      const value = argv[index + 1]
      if (value === undefined) {
        throw new AttestArgvUsageError('--out requires a value: <path>')
      }
      result.outPath = value
      index += 2
    } else if (result.lockfilePath === undefined && arg !== undefined && !arg.startsWith('--')) {
      result.lockfilePath = arg
      index += 1
    } else {
      index += 1
    }
  }
  return result
}

/**
 * Runs `aupm attest` end to end: parses argv, requests the attestation,
 * writes it to disk, and returns the process exit code. Without --donate, a
 * `donation_required` result still writes the partial attestation (when the
 * server returned one) and always exits 0 — donating is an
 * opt-in, not a requirement to get any attestation at all.
 */
export async function runAttest(argv: string[]): Promise<number> {
  let args: ParsedAttestArgs
  try {
    args = parseAttestArgv(argv)
  } catch (error) {
    if (error instanceof AttestArgvUsageError) {
      console.log(`usage error: ${error.message}`)
      console.log(USAGE)
      return 1
    }
    throw error
  }

  if (!args.lockfilePath) {
    console.log(USAGE)
    return 1
  }

  let donate: boolean
  let multiplier: MultiplierSetting
  try {
    donate = resolveDonate(args.donateFlag).value
    multiplier = resolveMultiplier()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    console.log(`usage error: ${error.message}`)
    return 1
  }

  const result = await attestLockfileTool.handler({
    lockfilePath: args.lockfilePath,
    allowDonation: donate,
  })

  if (result.status === 'donation_required') {
    if (result.attestation !== undefined && result.withheld !== undefined) {
      fs.writeFileSync(args.outPath, JSON.stringify(result.attestation, null, 2))
      console.log(`attestation written to ${args.outPath}`)
      const counts = countsFromSummary(result.summary)
      const input = {
        counts,
        donate,
        donationFailed: result.donationFailure !== undefined,
        settlement: null,
        hasDonorKey: donorKeyExists(),
        multiplier,
        payees: result.payees,
      }
      for (const line of summaryLines(input)) console.log(line)
      if (result.donationFailure) console.log(result.donationFailure.reason)
      console.log(
        JSON.stringify(
          { ...(result.summary as Record<string, unknown>), withheld: result.withheld },
          null,
          2,
        ),
      )
      return 0
    }

    console.log(`donation required: ${formatMicroUsd(result.priceMicro)} for ${result.resourceUrl}`)
    if (result.donationFailure) console.log(result.donationFailure.reason)
    else console.log('retry with --donate to opt in')
    return 0
  }

  fs.writeFileSync(args.outPath, JSON.stringify(result.attestation, null, 2))
  console.log(`attestation written to ${args.outPath}`)
  const { settlement } = result
  const counts = countsFromSummary(result.summary)
  const { donationFailure } = result
  const input = {
    counts,
    donate,
    donationFailed: donationFailure !== undefined,
    settlement,
    hasDonorKey: donorKeyExists(),
    multiplier,
    payees: result.payees,
  }
  for (const line of summaryLines(input)) console.log(line)
  if (donationFailure) console.log(donationFailure.reason)
  const extra = settlement
    ? { donatedMicro: settlement.amountMicro, settlementTxid: settlement.txid }
    : {}
  console.log(JSON.stringify({ ...(result.summary as Record<string, unknown>), ...extra }, null, 2))
  return 0
}
