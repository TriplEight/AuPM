// cli/src/cashout.ts
//
// `aupm maintainer cashout <ens-name> [--amount <microUSDC>] [--execute]`: swaps USDC (the
// whole balance without --amount) that the maintainer holds on an EVM chain into the asset the ENS payment preference names, through
// the Uniswap Trading API. AuPM pays in Algorand USDC; moving it to an EVM chain is a
// separate step of the maintainer.
import { IS_TESTNET } from 'aupm-mcp/donor'
import { createPublicClient, formatUnits, type PublicClient } from 'viem'
import { mainnet } from 'viem/chains'
import {
  type CashoutChain,
  ENS_DEFAULT_RPC,
  ensSepolia,
  MAINNET_CHAINS,
  NATIVE_TOKEN,
  rpcTransport,
  TESTNET_CHAINS,
} from './cashout/chains.js'
import { EnsLookupError, readEvmAddress, readPaymentPreference } from './cashout/ens.js'
import {
  buildApproval,
  type EvmReader,
  readAllowance,
  readBalance,
  readDecimals,
  readSymbol,
} from './cashout/erc20.js'
import { loadMaintainerMnemonic } from './cashout/key.js'
import type { PreferenceEntry } from './cashout/preference.js'
import { badSwapField } from './cashout/swap-check.js'
import {
  type QuoteResponse,
  type UniswapClient,
  type UniswapTx,
  uniswapClient,
} from './cashout/uniswap.js'
import { type EvmWallet, openViemWallet } from './cashout/wallet.js'

export const CASHOUT_USAGE =
  'Usage: aupm maintainer cashout <ens-name> [--amount <microUSDC>] [--execute]'

const ALLOWED_ROUTING = new Set(['CLASSIC', 'WRAP', 'UNWRAP'])
const SLIPPAGE_PERCENT = 0.5

export interface CashoutDeps {
  fetch: typeof fetch
  print: (line: string) => void
  testnet: boolean
  env: NodeJS.ProcessEnv
  /** Builds the ENS client. An undefined RPC URL means the public RPC of the chain. */
  ensClient: (rpcUrl: string, testnet: boolean) => PublicClient
  /** Builds the reader of the swap chain. An undefined RPC URL means the public RPC. */
  evmClient: (chain: CashoutChain, rpcUrl: string) => EvmReader
  readPreference: typeof readPaymentPreference
  readAddress: typeof readEvmAddress
  openWallet: (mnemonic: string, rpcUrl: string, chain: CashoutChain) => EvmWallet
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
  recipient: `0x${string}`
}

function defaultDeps(): CashoutDeps {
  return {
    fetch: globalThis.fetch,
    print: (line) => console.log(line),
    testnet: IS_TESTNET,
    env: process.env,
    ensClient: (rpcUrl, testnet) =>
      createPublicClient({
        chain: testnet ? ensSepolia : mainnet,
        transport: rpcTransport(rpcUrl),
      }),
    evmClient: (chain, rpcUrl) =>
      createPublicClient({ chain: chain.viem, transport: rpcTransport(rpcUrl) }),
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

async function ensRead<T>(what: string, name: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof EnsLookupError) {
      throw new CashoutError(
        `could not read ${what} of ${name}: ${error.reason}. Retry, or set ENS_RPC_URL.`,
      )
    }
    throw error
  }
}

async function chainRead<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    throw new CashoutError(
      `could not read ${what}: ${errorText(error)}. Retry, or set AUPM_EVM_RPC_URL.`,
    )
  }
}

async function pickTarget(
  args: Args,
  deps: CashoutDeps,
  client: PublicClient,
): Promise<Omit<Target, 'recipient'>> {
  const entries = await ensRead('the payment-preference record', args.name, () =>
    deps.readPreference(args.name, client),
  )
  if (entries === null) {
    throw new CashoutError(
      `the payment-preference record of ${args.name} is malformed. Fix the record, then retry.`,
    )
  }
  const chains = deps.testnet ? TESTNET_CHAINS : MAINNET_CHAINS
  for (const e of entries) {
    const found = findSupported(e, chains)
    if (found) return found
  }
  throw new CashoutError(
    `${args.name} names no supported chain with a token other than USDC. ` +
      `Supported chain ids: ${Object.keys(chains).join(', ')}. ` +
      'Add a payment-preference entry for one of them, then retry.',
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

function resolveAmount(args: Args, balance: bigint, t: Target): bigint {
  if (args.amount === null) {
    if (balance === 0n) {
      throw new CashoutError(
        `${t.recipient} holds no USDC on chain ${t.chainId}. ` +
          'Bridge your AuPM payout first, or pass --amount.',
      )
    }
    return balance
  }
  if (args.amount > balance) {
    throw new CashoutError(
      `--amount ${formatUsdc(args.amount)} USDC is more than the ${formatUsdc(balance)} USDC ` +
        `that ${t.recipient} holds on chain ${t.chainId}. Pass a smaller --amount.`,
    )
  }
  return args.amount
}

async function describeOut(reader: EvmReader, t: Target, raw: string | undefined) {
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return 'unknown'
  let decimals = 18
  let symbol = 'ETH'
  if (t.tokenOut.toLowerCase() !== NATIVE_TOKEN) {
    const token = t.tokenOut as `0x${string}`
    decimals = await chainRead(`the decimals of ${token}`, () => readDecimals(reader, token))
    symbol = (await readSymbol(reader, token)) ?? token
  }
  return `${formatUnits(BigInt(raw), decimals)} ${symbol} (${raw} base units)`
}

function assertSwapTx(tx: UniswapTx | undefined, t: Target, amount: bigint): UniswapTx {
  const field = badSwapField(tx, t.chain, t.chainId, amount)
  if (field || !tx) {
    throw new CashoutError(
      `Uniswap API returned an unexpected swap transaction (${field ?? 'swap'}). ` +
        'The swap was not signed. Retry later.',
    )
  }
  return tx
}

async function sendAll(
  deps: CashoutDeps,
  wallet: EvmWallet,
  reader: EvmReader,
  t: Target,
  amount: bigint,
  uni: UniswapClient,
  quote: QuoteResponse,
): Promise<void> {
  const report = (label: string, hash: string) =>
    deps.print(`${label}: ${hash}\n  ${t.chain.explorer}/tx/${hash}`)
  const allowance = await chainRead('the USDC allowance', () =>
    readAllowance(reader, t.chain.usdc, t.recipient, t.chain.swapProxy),
  )
  const approve = allowance < amount
  if (approve) {
    const tx = buildApproval(t.chain.usdc, t.chain.swapProxy, amount)
    report('Approval transaction', await wallet.send(tx as UniswapTx))
  }
  const swap = assertSwapTx(await uni.swap(quote), t, amount)
  report('Swap transaction', await wallet.send(swap))
}

async function resolveTarget(args: Args, deps: CashoutDeps, ens: PublicClient): Promise<Target> {
  const picked = await pickTarget(args, deps, ens)
  const recipient = await ensRead('the address record', args.name, () =>
    deps.readAddress(args.name, BigInt(picked.chainId), ens),
  )
  if (!recipient) {
    throw new CashoutError(
      `${args.name} has no address record for chain id ${picked.chainId}. ` +
        'Set the address record in ENS, then retry.',
    )
  }
  return { ...picked, recipient }
}

function openSigner(deps: CashoutDeps, target: Target, evmRpc: string) {
  const mnemonic = loadMaintainerMnemonic(deps.env)
  const wallet = deps.openWallet(mnemonic, evmRpc, target.chain)
  if (wallet.address.toLowerCase() !== target.recipient.toLowerCase()) {
    throw new CashoutError(
      `The signing key address ${wallet.address} is not the ENS address ${target.recipient}. ` +
        'Nothing signed. Use the key of the ENS address.',
    )
  }
  return wallet
}

async function cashout(args: Args, deps: CashoutDeps): Promise<void> {
  const apiKey = requireEnv(
    deps.env,
    'UNISWAP_API_KEY',
    'Create a key in the Uniswap developer portal.',
  )
  const ensDefault = deps.testnet ? ENS_DEFAULT_RPC.testnet : ENS_DEFAULT_RPC.mainnet
  const ens = deps.ensClient(deps.env.ENS_RPC_URL || ensDefault, deps.testnet)
  const target = await resolveTarget(args, deps, ens)
  const evmRpc = deps.env.AUPM_EVM_RPC_URL || target.chain.defaultRpc
  const wallet = args.execute ? openSigner(deps, target, evmRpc) : null
  const reader = deps.evmClient(target.chain, evmRpc)
  const balance = await chainRead(`the USDC balance of ${target.recipient}`, () =>
    readBalance(reader, target.chain.usdc, target.recipient),
  )
  const amount = resolveAmount(args, balance, target)
  const uni = uniswapClient({ apiKey, fetchFn: deps.fetch })
  const quote = await uni.quote({
    amount: amount.toString(),
    tokenInChainId: target.chainId,
    tokenOutChainId: target.chainId,
    tokenIn: target.chain.usdc,
    tokenOut: target.tokenOut,
    swapper: target.recipient,
    slippageTolerance: SLIPPAGE_PERCENT,
  })
  if (!ALLOWED_ROUTING.has(quote.routing)) {
    throw new CashoutError(
      `Routing ${quote.routing} is not supported. Only CLASSIC, WRAP and UNWRAP. ` +
        'Pick another token in the payment preference, or retry later.',
    )
  }
  const out = await describeOut(reader, target, quote.quote.output?.amount)
  deps.print(`ENS name: ${args.name}`)
  deps.print(`Chain id: ${target.chainId}`)
  deps.print(`Recipient: ${target.recipient}`)
  deps.print(`Amount in: ${formatUsdc(amount)} USDC`)
  deps.print(`Quoted amount out: ${out}`)
  deps.print(`Routing: ${quote.routing}`)
  if (!wallet) {
    deps.print('Dry run. Add --execute to swap.')
    return
  }
  await sendAll(deps, wallet, reader, target, amount, uni, quote)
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
