// cli/src/cashout/ens.ts
import {
  decodeAbiParameters,
  encodeFunctionData,
  getChainContractAddress,
  hexToBytes,
  namehash,
  type PublicClient,
  toHex,
} from 'viem'
import { normalize, packetToBytes } from 'viem/ens'
import { type PreferenceEntry, parsePaymentPreference } from './preference.js'

const PREFERENCE_KEY = 'payment-preference'
const EVM_COIN_TYPE_FLAG = 0x80000000n
const ETH_COIN_TYPE = 60n
const LOCAL_BATCH_GATEWAY = 'x-batch-gateway:true'

const resolveAbi = [
  {
    name: 'resolveWithGateways',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'name', type: 'bytes' },
      { name: 'data', type: 'bytes' },
      { name: 'gateways', type: 'string[]' },
    ],
    outputs: [
      { name: '', type: 'bytes' },
      { name: 'address', type: 'address' },
    ],
  },
] as const

const dataAbi = [
  {
    name: 'data',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'key', type: 'string' },
    ],
    outputs: [{ name: '', type: 'bytes' }],
  },
] as const

const NULL_RESOLVER_ERRORS = new Set([
  'ResolverError',
  'ResolverNotContract',
  'ResolverNotFound',
  'UnsupportedResolverProfile',
])

/** An ENS lookup failed at the RPC or resolver level. */
export class EnsLookupError extends Error {
  readonly reason: string

  constructor(operation: string, cause: unknown) {
    const reason = shortMessage(cause)
    super(`ENS lookup failed (${operation}): ${reason}. Retry, or set ENS_RPC_URL.`)
    this.name = 'EnsLookupError'
    this.reason = reason
  }
}

function shortMessage(err: unknown): string {
  const short = (err as { shortMessage?: unknown } | null)?.shortMessage
  return typeof short === 'string' ? short : 'unknown error'
}

function isNoRecordError(err: unknown): boolean {
  let cur: unknown = err
  for (let i = 0; i < 8 && cur; i++) {
    const data = (cur as { data?: { errorName?: unknown } }).data
    if (typeof data?.errorName === 'string' && NULL_RESOLVER_ERRORS.has(data.errorName)) return true
    cur = (cur as { cause?: unknown }).cause
  }
  return false
}

/**
 * Reads the ENSIP-31 payment preference of an ENS name.
 *
 * @param name - ENS name; it is normalized first.
 * @param client - Public client on the chain that holds the name.
 * @returns The entries, an empty list when no record exists, or null when the record is malformed.
 * @throws EnsLookupError when the RPC or resolver call fails.
 */
export async function readPaymentPreference(
  name: string,
  client: PublicClient,
): Promise<PreferenceEntry[] | null> {
  const normalized = normalize(name)
  let resolved: `0x${string}`
  try {
    if (!client.chain) throw new Error('client chain not configured')
    const address = getChainContractAddress({
      chain: client.chain,
      contract: 'ensUniversalResolver',
    })
    const [result] = await client.readContract({
      address,
      abi: resolveAbi,
      functionName: 'resolveWithGateways',
      args: [
        toHex(packetToBytes(normalized)),
        encodeFunctionData({
          abi: dataAbi,
          functionName: 'data',
          args: [namehash(normalized), PREFERENCE_KEY],
        }),
        [LOCAL_BATCH_GATEWAY],
      ],
    })
    resolved = result
  } catch (err) {
    if (isNoRecordError(err)) return []
    throw new EnsLookupError(`payment-preference of ${normalized}`, err)
  }
  if (resolved === '0x') return []
  const [record] = decodeAbiParameters([{ type: 'bytes' }], resolved)
  return parsePaymentPreference(hexToBytes(record))
}

/**
 * Reads the EVM address of an ENS name for one chain.
 *
 * Tries the ENSIP-11 coin type of the chain, then the default EVM coin type, then coin type 60.
 *
 * @param name - ENS name; it is normalized first.
 * @param chainId - EVM chain id.
 * @param client - Public client on the chain that holds the name.
 * @returns The first address found, or null.
 * @throws EnsLookupError when the RPC or resolver call fails.
 */
export async function readEvmAddress(
  name: string,
  chainId: bigint,
  client: PublicClient,
): Promise<`0x${string}` | null> {
  const normalized = normalize(name)
  const coinTypes = [EVM_COIN_TYPE_FLAG | chainId, EVM_COIN_TYPE_FLAG, ETH_COIN_TYPE]
  for (const coinType of coinTypes) {
    try {
      const address = await client.getEnsAddress({ name: normalized, coinType })
      if (address) return address
    } catch (err) {
      throw new EnsLookupError(`address of ${normalized} for coin type ${coinType}`, err)
    }
  }
  return null
}
