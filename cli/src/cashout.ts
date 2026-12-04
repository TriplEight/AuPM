// cli/src/cashout.ts
//
// `aupm maintainer cashout <ens-name> [--amount <microUSDC>] [--execute]`: swaps USDC that the
// maintainer holds on an EVM chain into the asset the ENS payment preference names, through
// the Uniswap Trading API. AuPM pays in Algorand USDC; moving it to an EVM chain is a
// separate step of the maintainer.
import { IS_TESTNET } from 'aupm-mcp/donor'
import { proxyUrl } from 'aupm-mcp/proxy-url'
import { createPublicClient, http, type PublicClient } from 'viem'
import { mainnet, sepolia } from 'viem/chains'
import {
  type CashoutChain,
  MAINNET_CHAINS,
  NATIVE_TOKEN,
  TESTNET_CHAINS,
} from './cashout/chains.js'
import { readEvmAddress, readPaymentPreference } from './cashout/ens.js'
import { loadMaintainerMnemonic } from './cashout/key.js'
import type { PreferenceEntry } from './cashout/preference.js'
import { type QuoteResponse, type UniswapClient, uniswapClient } from './cashout/uniswap.js'
import { type EvmWallet, openViemWallet } from './cashout/wallet.js'

export const CASHOUT_USAGE =
  'Usage: aupm maintainer cashout <ens-name> [--amount <microUSDC>] [--execute]'

const ALLOWED_ROUTING = new Set(['CLASSIC', 'WRAP', 'UNWRAP'])
const SLIPPAGE_PERCENT = 0.5

export interface CashoutDeps {
  fetch: typeof fetch
  origin: string
  print: (line: string) => void
  testnet: boolean
  env: NodeJS.ProcessEnv
  ensClient: (rpcUrl: string, testnet: boolean) => PublicClient
  readPreference: typeof readPaymentPreference
  readAddress: typeof readEvmAddress
  openWallet: (mnemonic: string, rpcUrl: string, chainId: number) => EvmWallet
}

class CashoutError extends Error {}

interface Args {
  name: string
  amount: bigint | null
  execute: boolean
}

interface Target {
  chainId: number
  chain: CashoutChain
  tokenOut: string
  recipient: string
}

function defaultDeps(): CashoutDeps {
  return {
    fetch: globalThis.fetch,
    origin: proxyUrl(),
    print: (line) => console.log(line),
    testnet: IS_TESTNET,
    env: process.env,
    ensClient: (rpcUrl, testnet) =>
      createPublicClient({ chain: testnet ? sepolia : mainnet, transport: http(rpcUrl) }),
    readPreference: readPaymentPreference,
    readAddress: readEvmAddress,
    openWallet: openViemWallet,
  }
}

function parseArgs(argv: string[]): Args {
  let name: string | undefined
  let amount: bigint | null = null
  let execute = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--execute') execute = true
    else if (arg === '--amount') {
      const value = argv[++i] ?? ''
      if (!/^[1-9][0-9]*$/.test(value)) {
        throw new CashoutError(
          '--amount must be a positive integer in microUSDC (1 USDC = 1000000)',
        )
      }
      amount = BigInt(value)
    } else if (!name && !arg.startsWith('--')) name = arg
    else throw new CashoutError(CASHOUT_USAGE)
  }
  if (!name) throw new CashoutError(CASHOUT_USAGE)
  return { name, amount, execute }
}

/** Formats micro-USDC as a decimal string with 6 digits. Integers only. */
export function formatUsdc(micro: bigint): string {
  const whole = micro / 1_000_000n
  const frac = (micro % 1_000_000n).toString().padStart(6, '0')
  return `${whole}.${frac}`
}

function requireEnv(env: NodeJS.ProcessEnv, key: string, why: string): string {
  const value = env[key]
  if (!value) throw new CashoutError(`${key} is not set. ${why}`)
  return value
}

async function pickTarget(
  args: Args,
  deps: CashoutDeps,
  client: PublicClient,
): Promise<Omit<Target, 'recipient'>> {
  const entries = await deps.readPreference(args.name, client)
  if (entries === null) throw new CashoutError('the payment-preference record is malformed')
  const chains = deps.testnet ? TESTNET_CHAINS : MAINNET_CHAINS
  for (const e of entries) {
    const found = findSupported(e, chains)
    if (found) return found
  }
  throw new CashoutError(
    `${args.name} names no supported chain with a token other than USDC. ` +
      `Supported chain ids: ${Object.keys(chains).join(', ')}`,
  )
}

function findSupported(
  e: PreferenceEntry,
  chains: Record<number, CashoutChain>,
): Omit<Target, 'recipient'> | null {
  if (e.chainId === null) return null
  const chainId = Number(e.chainId)
  const chain = chains[chainId]
  if (!chain) return null
  if (e.token && e.token.toLowerCase() === chain.usdc.toLowerCase()) return null
  return { chainId, chain, tokenOut: e.token ?? NATIVE_TOKEN }
}

async function resolveAmount(args: Args, deps: CashoutDeps): Promise<bigint> {
  if (args.amount !== null) return args.amount
  const url = `${deps.origin}/api/v1/earnings/ens/${encodeURIComponent(args.name)}`
  const res = await deps.fetch(url)
  if (!res.ok) throw new CashoutError(`The AuPM server answered ${res.status}. Pass --amount.`)
  const body = (await res.json().catch(() => ({}))) as { paidMicro?: unknown }
  const paid = body.paidMicro
  if (typeof paid !== 'number' && typeof paid !== 'string') {
    throw new CashoutError('The AuPM server sent an answer this CLI cannot read. Pass --amount.')
  }
  if (!/^[0-9]+$/.test(String(paid))) {
    throw new CashoutError('The AuPM server sent an amount this CLI cannot read. Pass --amount.')
  }
  const micro = BigInt(String(paid))
  if (micro === 0n) throw new CashoutError('nothing paid yet; pass --amount')
  return micro
}

function printQuote(deps: CashoutDeps, args: Args, t: Target, amount: bigint, q: QuoteResponse) {
  const out = q.quote.output?.amount ?? 'unknown'
  deps.print(`ENS name: ${args.name}`)
  deps.print(`Chain id: ${t.chainId}`)
  deps.print(`Recipient: ${t.recipient}`)
  deps.print(`Amount in: ${formatUsdc(amount)} USDC`)
  deps.print(`Quoted amount out: ${out} (${t.tokenOut}), base units`)
  deps.print(`Routing: ${q.routing}`)
}

async function sendAll(
  deps: CashoutDeps,
  wallet: EvmWallet,
  t: Target,
  amount: bigint,
  uni: UniswapClient,
  quote: QuoteResponse,
): Promise<void> {
  const approval = await uni.checkApproval({
    walletAddress: t.recipient,
    token: t.chain.usdc,
    amount: amount.toString(),
    chainId: t.chainId,
  })
  const report = (label: string, hash: string) =>
    deps.print(`${label}: ${hash}\n  ${t.chain.explorer}/tx/${hash}`)
  if (approval) report('Approval transaction', await wallet.send(approval))
  const swap = await uni.swap(quote)
  report('Swap transaction', await wallet.send(swap))
}

async function cashout(args: Args, deps: CashoutDeps): Promise<void> {
  const apiKey = requireEnv(
    deps.env,
    'UNISWAP_API_KEY',
    'Create a key in the Uniswap developer portal.',
  )
  let signer: { mnemonic: string; rpc: string } | null = null
  if (args.execute) {
    const rpc = requireEnv(deps.env, 'AUPM_EVM_RPC_URL', 'It is the RPC URL of the swap chain.')
    signer = { mnemonic: loadMaintainerMnemonic(deps.env), rpc }
  }
  const ensRpc = requireEnv(deps.env, 'ENS_RPC_URL', 'It is the RPC URL of the ENS chain.')
  const ens = deps.ensClient(ensRpc, deps.testnet)
  const picked = await pickTarget(args, deps, ens)
  const recipient = await deps.readAddress(args.name, BigInt(picked.chainId), ens)
  if (!recipient) {
    throw new CashoutError(`${args.name} has no address record for chain id ${picked.chainId}`)
  }
  const target: Target = { ...picked, recipient }
  const wallet = signer ? deps.openWallet(signer.mnemonic, signer.rpc, target.chainId) : null
  if (wallet && wallet.address.toLowerCase() !== recipient.toLowerCase()) {
    throw new CashoutError(
      `The signing key address ${wallet.address} is not the ENS address ${recipient}. Nothing signed.`,
    )
  }
  const amount = await resolveAmount(args, deps)
  const uni = uniswapClient({ apiKey, fetchFn: deps.fetch })
  const quote = await uni.quote({
    amount: amount.toString(),
    tokenInChainId: target.chainId,
    tokenOutChainId: target.chainId,
    tokenIn: target.chain.usdc,
    tokenOut: target.tokenOut,
    swapper: recipient,
    slippageTolerance: SLIPPAGE_PERCENT,
  })
  if (!ALLOWED_ROUTING.has(quote.routing)) {
    throw new CashoutError(
      `Routing ${quote.routing} is not supported. Only CLASSIC, WRAP and UNWRAP.`,
    )
  }
  printQuote(deps, args, target, amount, quote)
  if (!wallet) {
    deps.print('Dry run. Add --execute to swap.')
    return
  }
  await sendAll(deps, wallet, target, amount, uni, quote)
}

/** Runs `aupm maintainer cashout`. Returns the process exit code. */
export async function runCashout(
  argv: string[],
  deps: CashoutDeps = defaultDeps(),
): Promise<number> {
  try {
    await cashout(parseArgs(argv), deps)
    return 0
  } catch (error) {
    console.error(errorText(error))
    return 1
  }
}

// A viem error message holds the RPC URL, which can carry a provider key; its shortMessage
// does not.
function errorText(error: unknown): string {
  const short = (error as { shortMessage?: unknown } | null)?.shortMessage
  if (typeof short === 'string') return short
  return error instanceof Error ? error.message : String(error)
}
