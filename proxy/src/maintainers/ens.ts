import algosdk from 'algosdk'
import { type Chain, createPublicClient, http } from 'viem'
import { mainnet, sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'

const ALGO_COIN_TYPE = 283n
const PUBLIC_KEY_BYTES = 32

/**
 * The ENSv2 redeploy on Sepolia (2026-12-07) dropped the names of the previous deployment.
 * The Universal Resolver of that deployment still reads them, so Sepolia reads go there.
 */
export const SEPOLIA_UNIVERSAL_RESOLVER = '0x24e1d8e068620b647ca097f961a61055f4f42d72'

export const ensSepolia = {
  ...sepolia,
  contracts: {
    ...sepolia.contracts,
    ensUniversalResolver: { address: SEPOLIA_UNIVERSAL_RESOLVER },
  },
} as const satisfies Chain

export class EnsNameError extends Error {
  constructor(name: string, cause: unknown) {
    super(`invalid ENS name "${name}": ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'EnsNameError'
  }
}

/**
 * viem puts the RPC URL, which can hold an API key, into `message`. Its
 * `shortMessage` holds no URL, so only that part reaches logs and replies.
 */
function safeReason(cause: unknown): string {
  const short = (cause as { shortMessage?: unknown } | null)?.shortMessage
  if (typeof short === 'string') return short
  return cause instanceof Error ? (cause.message.split('\n')[0] ?? '') : 'unknown error'
}

export class EnsReadError extends Error {
  constructor(name: string, cause: unknown) {
    super(`ENS read failed for "${name}": ${safeReason(cause)}`)
    this.name = 'EnsReadError'
  }
}

/** Reads the raw coin-type record of an ENS name as a 0x hex string, or null if empty. */
export type EnsReader = {
  getAddress(name: string, coinType: bigint): Promise<string | null>
}

export function normalizeEnsName(name: string): string {
  try {
    return normalize(name)
  } catch (cause) {
    throw new EnsNameError(name, cause)
  }
}

export function viemEnsReader(env: NodeJS.ProcessEnv): EnsReader {
  const chains = { sepolia: ensSepolia, mainnet }
  const chainName = env.ENS_CHAIN
  if (chainName !== 'sepolia' && chainName !== 'mainnet') {
    throw new Error(`ENS_CHAIN must be "sepolia" or "mainnet", got "${chainName ?? ''}"`)
  }
  const url = env.ENS_RPC_URL
  if (!url) throw new Error('ENS_RPC_URL is required to read ENS payout addresses')
  const client = createPublicClient({ chain: chains[chainName], transport: http(url) })
  return {
    getAddress: (name, coinType) => client.getEnsAddress({ name, coinType }),
  }
}

export async function readAlgorandPayout(name: string, reader: EnsReader): Promise<string | null> {
  const normalized = normalizeEnsName(name)
  let record: string | null
  try {
    record = await reader.getAddress(normalized, ALGO_COIN_TYPE)
  } catch (cause) {
    throw new EnsReadError(normalized, cause)
  }
  if (record === null) return null
  const hex = record.startsWith('0x') ? record.slice(2) : record
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    console.error(`[aupm] ENS ${normalized}: Algorand record is not hex`)
    return null
  }
  const bytes = Uint8Array.from(Buffer.from(hex, 'hex'))
  if (bytes.length !== PUBLIC_KEY_BYTES) {
    console.error(
      `[aupm] ENS ${normalized}: Algorand record has ${bytes.length} bytes, expected 32 bytes`,
    )
    return null
  }
  return algosdk.encodeAddress(bytes)
}
