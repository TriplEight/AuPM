// cli/src/cashout/wallet.ts
//
// The EVM signer for `aupm maintainer cashout`: the first account of a BIP-39 phrase.
import { createPublicClient, createWalletClient, defineChain, http } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import type { UniswapTx } from './uniswap.js'

export interface EvmWallet {
  address: string
  /** Sends the transaction, waits for the receipt and returns the hash. */
  send(tx: UniswapTx): Promise<`0x${string}`>
}

/** Opens a wallet on one chain. Throws when a transaction reverts. */
export function openViemWallet(mnemonic: string, rpcUrl: string, chainId: number): EvmWallet {
  const account = mnemonicToAccount(mnemonic)
  const chain = defineChain({
    id: chainId,
    name: `evm-${chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  })
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) })
  const reader = createPublicClient({ chain, transport: http(rpcUrl) })
  return {
    address: account.address,
    async send(tx) {
      const hash = await wallet.sendTransaction({
        to: tx.to,
        data: tx.data,
        value: BigInt(tx.value ?? '0'),
      })
      const receipt = await reader.waitForTransactionReceipt({ hash })
      if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`)
      return hash
    },
  }
}
