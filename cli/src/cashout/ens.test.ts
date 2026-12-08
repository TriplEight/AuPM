// cli/src/cashout/ens.test.ts
import type { PublicClient } from 'viem'
import { encodeAbiParameters } from 'viem'
import { sepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { ensSepolia, SEPOLIA_UNIVERSAL_RESOLVER } from './chains.js'
import { EnsLookupError, readEvmAddress, readPaymentPreference } from './ens.js'

const ADDR_A = '0x00000000000000000000000000000000000000aa'
const ADDR_B = '0x00000000000000000000000000000000000000bb'

function addressClient(records: Record<string, string>): { client: PublicClient; calls: bigint[] } {
  const calls: bigint[] = []
  const client = {
    getEnsAddress: async ({ coinType }: { coinType: bigint }) => {
      calls.push(coinType)
      return records[coinType.toString()] ?? null
    },
  } as unknown as PublicClient
  return { client, calls }
}

function resolveClient(record: `0x${string}`): PublicClient {
  const resolved = encodeAbiParameters([{ type: 'bytes' }], [record])
  return { chain: sepolia, readContract: async () => [resolved, ADDR_A] } as unknown as PublicClient
}

describe('readEvmAddress', () => {
  it('uses the chain coin type first, then default EVM, then 60', async () => {
    const chain = 0x80000000n | 8453n
    const { client, calls } = addressClient({ [chain.toString()]: ADDR_B, '60': ADDR_A })
    expect(await readEvmAddress('a.eth', 8453n, client)).toBe(ADDR_B)
    expect(calls).toEqual([chain])
  })

  it('falls back to coin type 60', async () => {
    const { client, calls } = addressClient({ '60': ADDR_A })
    expect(await readEvmAddress('a.eth', 8453n, client)).toBe(ADDR_A)
    expect(calls).toEqual([0x80000000n | 8453n, 0x80000000n, 60n])
  })

  it('returns null when no record exists', async () => {
    const { client } = addressClient({})
    expect(await readEvmAddress('a.eth', 1n, client)).toBeNull()
  })
})

describe('readPaymentPreference', () => {
  it('reads Sepolia names through the pinned Universal Resolver', async () => {
    const targets: string[] = []
    const client = {
      chain: ensSepolia,
      readContract: async ({ address }: { address: string }) => {
        targets.push(address)
        return ['0x', ADDR_A]
      },
    } as unknown as PublicClient
    expect(await readPaymentPreference('a.eth', client)).toEqual([])
    expect(targets).toEqual([SEPOLIA_UNIVERSAL_RESOLVER])
  })

  it('returns [] for empty bytes', async () => {
    expect(await readPaymentPreference('a.eth', resolveClient('0x'))).toEqual([])
  })

  it('returns null for a malformed record', async () => {
    expect(await readPaymentPreference('a.eth', resolveClient('0x0002'))).toBeNull()
  })

  it('throws EnsLookupError with a reason when the gateway fails', async () => {
    const client = {
      chain: sepolia,
      readContract: async () => {
        throw Object.assign(new Error('gateway https://gw.example/key failed'), {
          shortMessage: 'gateway failed.',
          data: { errorName: 'HttpError' },
        })
      },
    } as unknown as PublicClient
    const err = await readPaymentPreference('a.eth', client).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EnsLookupError)
    expect((err as EnsLookupError).reason).toBe('gateway failed.')
    expect((err as Error).message).not.toContain('gw.example')
  })

  it('still returns [] when the resolver has no record', async () => {
    const client = {
      chain: sepolia,
      readContract: async () => {
        throw Object.assign(new Error('x'), { data: { errorName: 'ResolverNotFound' } })
      },
    } as unknown as PublicClient
    expect(await readPaymentPreference('a.eth', client)).toEqual([])
  })

  it('wraps RPC failures without the RPC URL', async () => {
    const client = {
      chain: sepolia,
      readContract: async () => {
        const err = new Error('long message with https://rpc.example/key') as Error & {
          shortMessage: string
        }
        err.shortMessage = 'HTTP request failed.'
        throw err
      },
    } as unknown as PublicClient
    const p = readPaymentPreference('a.eth', client)
    await expect(p).rejects.toBeInstanceOf(EnsLookupError)
    await expect(p).rejects.not.toThrow(/rpc\.example/)
  })
})
