// cli/src/cashout/swap-check.ts
//
// Checks the swap transaction of the Uniswap API before the wallet signs it. Without Permit2
// the API answers with a call to the SwapProxy, which pulls the USDC from the sender and calls
// the Universal Router.
import { decodeFunctionData, toFunctionSelector } from 'viem'
import type { CashoutChain } from './chains.js'
import type { UniswapTx } from './uniswap.js'

export const swapProxyAbi = [
  {
    name: 'execute',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'router', type: 'address' },
      { name: 'token', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'commands', type: 'bytes' },
      { name: 'inputs', type: 'bytes[]' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const

export const EXECUTE_SELECTOR = toFunctionSelector(
  'execute(address,address,uint256,bytes,bytes[],uint256)',
)

const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

function isZeroValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  try {
    return BigInt(value as string) === 0n
  } catch {
    return false
  }
}

function badCalldata(data: string, chain: CashoutChain, amount: bigint): string | null {
  if (!/^0x[0-9a-fA-F]{8}([0-9a-fA-F]{2})*$/.test(data)) return 'data'
  if (data.slice(0, 10).toLowerCase() !== EXECUTE_SELECTOR) return 'selector'
  let args: readonly unknown[] | undefined
  try {
    args = decodeFunctionData({ abi: swapProxyAbi, data: data as `0x${string}` }).args
  } catch {
    return 'data'
  }
  if (!args || !same(args[0], chain.router)) return 'router'
  if (!same(args[1], chain.usdc)) return 'token'
  if (args[2] !== amount) return 'amount'
  return null
}

/**
 * Returns the name of the first field of the swap transaction that is not as expected, or null.
 *
 * @param tx - The `swap` object of the API answer.
 * @param chain - The target chain; its SwapProxy, router and USDC are the expected values.
 * @param amount - The USDC amount of the swap in base units.
 */
export function badSwapField(
  tx: UniswapTx | null | undefined,
  chain: CashoutChain,
  chainId: number,
  amount: bigint,
): string | null {
  if (!tx || typeof tx !== 'object') return 'swap'
  if (!same(tx.to, chain.swapProxy)) return 'to'
  if (!isZeroValue(tx.value)) return 'value'
  if (tx.chainId != null && Number(tx.chainId) !== chainId) return 'chainId'
  return badCalldata(String(tx.data), chain, amount)
}
