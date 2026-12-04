// cli/src/cashout/preference.test.ts
import { describe, expect, it } from 'vitest'
import {
  encodePaymentPreference,
  type PreferenceEntry,
  parsePaymentPreference,
} from './preference.js'

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/, ''), 'hex'))
}

const EXAMPLE =
  '0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100'

describe('parsePaymentPreference', () => {
  it('parses the three-entry example', () => {
    const entries = parsePaymentPreference(fromHex(EXAMPLE))
    expect(entries?.map((e) => e.chainId)).toEqual([1n, 8453n, 1n])
    expect(entries?.map((e) => e.token)).toEqual([
      '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      null,
    ])
  })

  it('parses native ETH on Sepolia', () => {
    const entries = parsePaymentPreference(fromHex('0x0001000003aa36a700'))
    expect(entries).toHaveLength(1)
    expect(entries?.[0]?.chainId).toBe(11155111n)
    expect(entries?.[0]?.token).toBeNull()
  })

  it('returns null for malformed records', () => {
    expect(parsePaymentPreference(fromHex('0x00010000010114a0b869'))).toBeNull()
    expect(parsePaymentPreference(fromHex('0x0002000003aa36a700'))).toBeNull()
    expect(parsePaymentPreference(fromHex('0x00010000' + '0000'))).toBeNull()
    expect(parsePaymentPreference(fromHex(`${EXAMPLE}00`))).toBeNull()
  })

  it('keeps a non-eip155 entry with a null chain id', () => {
    const ref = '11'.repeat(32)
    const entries = parsePaymentPreference(fromHex(`0x00010002${'20'}${ref}00`))
    expect(entries).toHaveLength(1)
    expect(entries?.[0]?.chainType).toBe(2)
    expect(entries?.[0]?.chainId).toBeNull()
    expect(entries?.[0]?.chainReference).toHaveLength(32)
  })

  it('returns an empty list for empty bytes', () => {
    expect(parsePaymentPreference(new Uint8Array())).toEqual([])
  })
})

describe('encodePaymentPreference', () => {
  it('round-trips seeded random entry lists', () => {
    let seed = 123456789n
    const next = (): bigint => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn
      return seed >> 16n
    }
    for (let i = 0; i < 200; i++) {
      const entries: PreferenceEntry[] = []
      const count = Number(next() % 6n)
      for (let j = 0; j < count; j++) {
        const chainId = 1n + (next() % 2n ** 40n)
        const native = next() % 2n === 0n
        let token: `0x${string}` | null = null
        if (!native) {
          let h = ''
          for (let k = 0; k < 20; k++) h += (next() % 256n).toString(16).padStart(2, '0')
          token = `0x${h}`
        }
        entries.push({ chainType: 0, chainReference: chainRef(chainId), chainId, token })
      }
      expect(parsePaymentPreference(encodePaymentPreference(entries))).toEqual(entries)
    }
  })
})

function chainRef(id: bigint): Uint8Array {
  let hex = id.toString(16)
  if (hex.length % 2) hex = `0${hex}`
  return fromHex(hex)
}
