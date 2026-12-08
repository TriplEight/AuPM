import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  EnsNameError,
  EnsReadError,
  type EnsReader,
  normalizeEnsName,
  readAlgorandPayout,
  SEPOLIA_UNIVERSAL_RESOLVER,
  viemEnsReader,
} from './ens.js'

const ZERO_ADDR = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const FF_ADDR = '7777777777777777777777777777777777777777777777777774MSJUVU'

const stub = (value: string | null): EnsReader => ({ getAddress: async () => value })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('normalizeEnsName', () => {
  test('lower-cases a mixed-case name', () => {
    expect(normalizeEnsName('Alice.ETH')).toBe('alice.eth')
  })

  test('throws EnsNameError for an invalid name', () => {
    expect(() => normalizeEnsName('bad name!.eth')).toThrow(EnsNameError)
  })
})

describe('readAlgorandPayout', () => {
  test('encodes a 32-byte record as an Algorand address', async () => {
    expect(await readAlgorandPayout('a.eth', stub(`0x${'00'.repeat(32)}`))).toBe(ZERO_ADDR)
    expect(await readAlgorandPayout('a.eth', stub(`0x${'ff'.repeat(32)}`))).toBe(FF_ADDR)
  })

  test('asks for coin type 283 under the normalized name', async () => {
    const getAddress = vi.fn(async () => null)
    await readAlgorandPayout('Alice.ETH', { getAddress })
    expect(getAddress).toHaveBeenCalledWith('alice.eth', 283n)
  })

  test('returns null when there is no record', async () => {
    expect(await readAlgorandPayout('a.eth', stub(null))).toBeNull()
  })

  test('returns null and logs a reason for a wrong-length record', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readAlgorandPayout('a.eth', stub('0x1234'))).toBeNull()
    expect(err).toHaveBeenCalledWith(expect.stringContaining('expected 32 bytes'))
  })

  test('returns null and logs a reason for a non-hex record', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readAlgorandPayout('a.eth', stub('0xzz'))).toBeNull()
    expect(err).toHaveBeenCalled()
  })

  test('wraps a reader rejection in EnsReadError', async () => {
    const reader: EnsReader = {
      getAddress: async () => {
        throw new Error('rpc down')
      },
    }
    await expect(readAlgorandPayout('a.eth', reader)).rejects.toThrow(EnsReadError)
  })

  test('keeps the RPC URL out of the EnsReadError message', async () => {
    const reader: EnsReader = {
      getAddress: async () => {
        throw Object.assign(
          new Error('HTTP request failed.\n\nURL: https://rpc.example/v2/SECRETKEY'),
          { shortMessage: 'HTTP request failed.' },
        )
      },
    }
    const err = await readAlgorandPayout('a.eth', reader).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EnsReadError)
    expect((err as Error).message).toContain('HTTP request failed.')
    expect((err as Error).message).not.toContain('SECRETKEY')
  })

  test('rejects an invalid name with EnsNameError', async () => {
    await expect(readAlgorandPayout('bad name!.eth', stub(null))).rejects.toThrow(EnsNameError)
  })
})

describe('viemEnsReader', () => {
  test('fails fast on an unknown ENS_CHAIN', () => {
    expect(() => viemEnsReader({ ENS_CHAIN: 'foo', ENS_RPC_URL: 'http://x' })).toThrow(/ENS_CHAIN/)
  })

  test('fails fast on a missing ENS_RPC_URL', () => {
    expect(() => viemEnsReader({ ENS_CHAIN: 'sepolia' })).toThrow(/ENS_RPC_URL/)
  })

  test('reads Sepolia names through the pinned Universal Resolver', async () => {
    const targets: string[] = []
    vi.stubGlobal('fetch', async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as { id: number; params: [{ to: string }] }
      targets.push(body.params[0].to.toLowerCase())
      return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'x' } })
    })
    const reader = viemEnsReader({ ENS_CHAIN: 'sepolia', ENS_RPC_URL: 'http://rpc.test' })
    await expect(reader.getAddress('a.eth', 283n)).rejects.toThrow()
    expect(targets).toContain(SEPOLIA_UNIVERSAL_RESOLVER)
  })
})
