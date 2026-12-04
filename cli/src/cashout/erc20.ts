// cli/src/cashout/erc20.ts
//
// ERC-20 reads and the local approval transaction. All amounts are bigint.
import { encodeFunctionData, type PublicClient } from 'viem'

export type EvmReader = Pick<PublicClient, 'readContract'>

const abi = [
  {
    name: 'balanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    name: 'allowance',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    name: 'approve',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    name: 'decimals',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
  {
    name: 'symbol',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
  },
] as const

export function readBalance(
  client: EvmReader,
  token: `0x${string}`,
  owner: `0x${string}`,
): Promise<bigint> {
  return client.readContract({ address: token, abi, functionName: 'balanceOf', args: [owner] })
}

export function readAllowance(
  client: EvmReader,
  token: `0x${string}`,
  owner: `0x${string}`,
  spender: `0x${string}`,
): Promise<bigint> {
  return client.readContract({
    address: token,
    abi,
    functionName: 'allowance',
    args: [owner, spender],
  })
}

export function readDecimals(client: EvmReader, token: `0x${string}`): Promise<number> {
  return client.readContract({ address: token, abi, functionName: 'decimals' })
}

/** Returns the token symbol, or null when the token has none that can be read. */
export async function readSymbol(client: EvmReader, token: `0x${string}`): Promise<string | null> {
  try {
    const symbol = await client.readContract({ address: token, abi, functionName: 'symbol' })
    return symbol || null
  } catch {
    return null
  }
}

/** Builds an approval of exactly `amount` for `spender`. The value is 0. */
export function buildApproval(token: `0x${string}`, spender: `0x${string}`, amount: bigint) {
  return {
    to: token,
    data: encodeFunctionData({ abi, functionName: 'approve', args: [spender, amount] }),
    value: '0',
  }
}
