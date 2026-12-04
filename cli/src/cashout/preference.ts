// cli/src/cashout/preference.ts
const VERSION = 1
const EIP155 = 0
const EVM_ADDRESS_BYTES = 20

/** One ERC-7930 interoperable address from an ENSIP-31 payment preference. */
export type PreferenceEntry = {
  chainType: number
  chainReference: Uint8Array
  /** Set only for chain type 0 (eip155). */
  chainId: bigint | null
  /**
   * Lower-case 20-byte token address. When `chainId` is set, null means the chain's native
   * asset. For other chain types the address is not decoded and `token` is always null.
   */
  token: `0x${string}` | null
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  return bytes.length === 0 ? 0n : BigInt(`0x${bytesToHex(bytes)}`)
}

function parseEntry(
  bytes: Uint8Array,
  offset: number,
): { entry: PreferenceEntry; next: number } | null {
  if (offset + 5 > bytes.length) return null
  const version = (bytes[offset] ?? 0) * 256 + (bytes[offset + 1] ?? 0)
  if (version !== VERSION) return null
  const chainType = (bytes[offset + 2] ?? 0) * 256 + (bytes[offset + 3] ?? 0)
  const refLen = bytes[offset + 4] ?? 0
  const addrLenAt = offset + 5 + refLen
  if (addrLenAt >= bytes.length) return null
  const addrLen = bytes[addrLenAt] ?? 0
  const end = addrLenAt + 1 + addrLen
  if (end > bytes.length || (refLen === 0 && addrLen === 0)) return null
  const chainReference = bytes.slice(offset + 5, addrLenAt)
  const address = bytes.slice(addrLenAt + 1, end)
  if (chainType !== EIP155) {
    return { entry: { chainType, chainReference, chainId: null, token: null }, next: end }
  }
  if (addrLen !== 0 && addrLen !== EVM_ADDRESS_BYTES) return null
  const chainId = refLen === 0 ? null : bytesToBigInt(chainReference)
  const token = addrLen === 0 ? null : (`0x${bytesToHex(address)}` as const)
  return { entry: { chainType, chainReference, chainId, token }, next: end }
}

/**
 * Parses an ENSIP-31 payment preference record.
 *
 * @param bytes - Concatenated ERC-7930 v1 interoperable addresses.
 * @returns The entries, an empty list for an empty record, or null when any entry is malformed.
 */
export function parsePaymentPreference(bytes: Uint8Array): PreferenceEntry[] | null {
  const entries: PreferenceEntry[] = []
  let offset = 0
  while (offset < bytes.length) {
    const parsed = parseEntry(bytes, offset)
    if (parsed === null) return null
    entries.push(parsed.entry)
    offset = parsed.next
  }
  return entries
}

function hexToBytes(hex: string): number[] {
  const out: number[] = []
  for (let i = 0; i < hex.length; i += 2) out.push(Number.parseInt(hex.slice(i, i + 2), 16))
  return out
}

/**
 * Encodes entries as an ENSIP-31 payment preference record.
 *
 * Entries of a chain type other than eip155 are written without an address, so they do not
 * round-trip through `parsePaymentPreference`.
 *
 * @param entries - The preference entries.
 * @returns The concatenated ERC-7930 v1 bytes.
 */
export function encodePaymentPreference(entries: PreferenceEntry[]): Uint8Array {
  const out: number[] = []
  for (const e of entries) {
    const address = e.token === null ? [] : hexToBytes(e.token.slice(2))
    out.push(0, VERSION, (e.chainType >> 8) & 0xff, e.chainType & 0xff)
    out.push(e.chainReference.length, ...e.chainReference, address.length, ...address)
  }
  return Uint8Array.from(out)
}
