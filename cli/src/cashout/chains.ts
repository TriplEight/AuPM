// cli/src/cashout/chains.ts
//
// The EVM chains `aupm maintainer cashout` serves: the viem chain, the USDC token, the
// Universal Router 2.0 and the explorer of each.
import type { Chain } from 'viem'
import { base, baseSepolia, mainnet, sepolia } from 'viem/chains'

export interface CashoutChain {
  viem: Chain
  usdc: `0x${string}`
  router: `0x${string}`
  swapProxy: `0x${string}`
  explorer: string
}

export const TESTNET_CHAINS: Record<number, CashoutChain> = {
  11155111: {
    viem: sepolia,
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    router: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://sepolia.etherscan.io',
  },
  84532: {
    viem: baseSepolia,
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    router: '0x492E6456D9528771018DeB9E87ef7750EF184104',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://sepolia.basescan.org',
  },
}

export const MAINNET_CHAINS: Record<number, CashoutChain> = {
  1: {
    viem: mainnet,
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    router: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://etherscan.io',
  },
  8453: {
    viem: base,
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    router: '0x6fF5693b99212Da76ad316178A184AB56D299b43',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://basescan.org',
  },
}

export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000'
