// cli/src/cashout/chains.ts
//
// The EVM chains `aupm maintainer cashout` serves: the USDC token and the explorer of each.
export interface CashoutChain {
  usdc: `0x${string}`
  explorer: string
}

export const TESTNET_CHAINS: Record<number, CashoutChain> = {
  11155111: {
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    explorer: 'https://sepolia.etherscan.io',
  },
  84532: {
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    explorer: 'https://sepolia.basescan.org',
  },
}

export const MAINNET_CHAINS: Record<number, CashoutChain> = {
  1: {
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    explorer: 'https://etherscan.io',
  },
  8453: {
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorer: 'https://basescan.org',
  },
}

export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000'
