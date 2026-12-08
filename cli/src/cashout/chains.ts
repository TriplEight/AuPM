// cli/src/cashout/chains.ts
//
// The EVM chains `aupm maintainer cashout` serves: the viem chain, the USDC token, the
// Universal Router 2.0 and the explorer of each.
import { type Chain, http } from 'viem'
import { base, baseSepolia, mainnet, sepolia } from 'viem/chains'

export interface CashoutChain {
  viem: Chain
  usdc: `0x${string}`
  router: `0x${string}`
  swapProxy: `0x${string}`
  explorer: string
  defaultRpc: string
}

export const RPC_TIMEOUT_MS = 20_000
export const RPC_RETRY_COUNT = 2

/**
 * The ENSv2 redeploy on Sepolia (2026-12-07) dropped the names of the previous deployment.
 * The Universal Resolver of that deployment still reads them, so Sepolia ENS reads go there.
 */
export const SEPOLIA_UNIVERSAL_RESOLVER = '0x24e1d8e068620b647ca097f961a61055f4f42d72'

export const ensSepolia = {
  ...sepolia,
  contracts: {
    ...sepolia.contracts,
    ensUniversalResolver: { address: SEPOLIA_UNIVERSAL_RESOLVER },
  },
} as const satisfies Chain

export const ENS_DEFAULT_RPC = {
  testnet: 'https://ethereum-sepolia-rpc.publicnode.com',
  mainnet: 'https://ethereum-rpc.publicnode.com',
}

/** An http transport that fails after a bounded wait instead of retrying for minutes. */
export function rpcTransport(
  url: string,
  limits: { timeout: number; retryCount: number } = {
    timeout: RPC_TIMEOUT_MS,
    retryCount: RPC_RETRY_COUNT,
  },
) {
  return http(url, limits)
}

export const TESTNET_CHAINS: Record<number, CashoutChain> = {
  11155111: {
    viem: sepolia,
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    router: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://sepolia.etherscan.io',
    defaultRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
  },
  84532: {
    viem: baseSepolia,
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    router: '0x492E6456D9528771018DeB9E87ef7750EF184104',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://sepolia.basescan.org',
    defaultRpc: 'https://sepolia.base.org',
  },
}

export const MAINNET_CHAINS: Record<number, CashoutChain> = {
  1: {
    viem: mainnet,
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    router: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://etherscan.io',
    defaultRpc: 'https://ethereum-rpc.publicnode.com',
  },
  8453: {
    viem: base,
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    router: '0x6fF5693b99212Da76ad316178A184AB56D299b43',
    swapProxy: '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9',
    explorer: 'https://basescan.org',
    defaultRpc: 'https://mainnet.base.org',
  },
}

export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000'
