// cli/src/cashout/swap-check.test.ts
import { toFunctionSelector } from 'viem'
import { describe, expect, it } from 'vitest'
import { TESTNET_CHAINS } from './chains.js'
import { EXECUTE_SELECTOR, swapProxyAbi } from './swap-check.js'

describe('SwapProxy execute selector', () => {
  it('equals the selector of the live Sepolia swap', () => {
    expect(EXECUTE_SELECTOR).toBe('0x2894adf9')
    expect(toFunctionSelector(swapProxyAbi[0])).toBe('0x2894adf9')
  })

  it('uses the live Sepolia router and SwapProxy', () => {
    const chain = TESTNET_CHAINS[11155111]
    expect(chain?.router).toBe('0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b')
    expect(chain?.swapProxy).toBe('0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9')
  })
})
