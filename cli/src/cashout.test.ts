import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createPublicClient, decodeFunctionData, encodeFunctionData, parseAbi } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rpcTransport } from './cashout/chains.js'
import { EnsLookupError } from './cashout/ens.js'
import type { PreferenceEntry } from './cashout/preference.js'
import { swapProxyAbi } from './cashout/swap-check.js'
import { type CashoutDeps, runCashout } from './cashout.js'

const RECIPIENT = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const WETH = '0x4200000000000000000000000000000000000006'
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const ROUTER = '0x492E6456D9528771018DeB9E87ef7750EF184104'
const PROXY = '0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9'
const API_KEY = 'secret-api-key-value'
const PHRASE = 'test test test test test test test test test test test junk'
const ENOUGH = 10n ** 12n

const entry = (chainId: bigint | null, token: `0x${string}` | null): PreferenceEntry => ({
  chainType: 60,
  chainReference: new Uint8Array(),
  chainId,
  token,
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Opts {
  preference?: PreferenceEntry[] | null
  address?: `0x${string}` | null
  balance?: bigint
  allowance?: bigint
  decimals?: number
  symbol?: string | Error
  readError?: Error
  routing?: string
  swap?: unknown
  uniswapStatus?: number
  walletAddress?: string
  env?: Record<string, string>
  testnet?: boolean
  readPreference?: CashoutDeps['readPreference']
  readAddress?: CashoutDeps['readAddress']
}

let errors: string[] = []
let tmp = ''

const calldata = (router: string, token: string, amount: bigint) =>
  encodeFunctionData({
    abi: swapProxyAbi,
    functionName: 'execute',
    args: [router as `0x${string}`, token as `0x${string}`, amount, '0x0a', ['0x01'], 1n],
  })

const goodSwap = {
  to: PROXY,
  data: calldata(ROUTER, BASE_SEPOLIA_USDC, 5000n),
  value: '0',
  chainId: 84532,
}

function setup(o: Opts = {}) {
  const lines: string[] = []
  const urls: string[] = []
  const bodies: Record<string, unknown> = {}
  const sent: { to: string; data: string; value?: string }[] = []
  const rpcUrls: { ens?: string; evm?: string; wallet?: string } = {}
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    urls.push(url)
    if (init?.body) bodies[new URL(url).pathname] = JSON.parse(String(init.body))
    if (o.uniswapStatus && o.uniswapStatus !== 200) {
      return json({ errorCode: 'ResourceNotFound', detail: 'bad key' }, o.uniswapStatus)
    }
    if (url.endsWith('/quote')) {
      return json({
        routing: o.routing ?? 'CLASSIC',
        quote: { output: { amount: '1234567890' } },
      })
    }
    return json({ swap: o.swap === undefined ? goodSwap : o.swap })
  })
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cashout-'))
  const reads: { functionName: string; args?: unknown[] }[] = []
  const reader = {
    readContract: async (req: { functionName: string; args?: unknown[] }) => {
      reads.push(req)
      if (o.readError) throw o.readError
      if (req.functionName === 'balanceOf') return o.balance ?? 5000n
      if (req.functionName === 'allowance') return o.allowance ?? ENOUGH
      if (req.functionName === 'decimals') return o.decimals ?? 18
      if (o.symbol instanceof Error) throw o.symbol
      return o.symbol ?? 'WETH'
    },
  }
  const deps: CashoutDeps = {
    fetch: fetchMock as unknown as typeof fetch,
    print: (l) => lines.push(l),
    testnet: o.testnet ?? true,
    env: {
      UNISWAP_API_KEY: API_KEY,
      AUPM_MAINTAINER_EVM_MNEMONIC: PHRASE,
      XDG_CONFIG_HOME: tmp,
      ...o.env,
    },
    ensClient: (rpc) => {
      rpcUrls.ens = rpc
      return {} as never
    },
    evmClient: (_chain, rpc) => {
      rpcUrls.evm = rpc
      return reader as never
    },
    readPreference:
      o.readPreference ??
      (async () => (o.preference === undefined ? [entry(84532n, WETH)] : o.preference)),
    readAddress: o.readAddress ?? (async () => (o.address === undefined ? RECIPIENT : o.address)),
    openWallet: (_mnemonic, rpc) => ({
      address: o.walletAddress ?? RECIPIENT,
      send: async (tx) => {
        rpcUrls.wallet = rpc
        sent.push(tx)
        return `0x${String(sent.length).padStart(64, '0')}`
      },
    }),
  }
  vi.spyOn(console, 'error').mockImplementation((line: string) => {
    errors.push(line)
  })
  return { deps, lines, urls, bodies, sent, fetchMock, reads, rpcUrls }
}

afterEach(() => {
  errors = []
  vi.restoreAllMocks()
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

const uniswapCalls = (urls: string[]) => urls.filter((u) => u.includes('uniswap.org'))

describe('aupm maintainer cashout', () => {
  it('dry run reads the balance, prints the quote and sends no transaction', async () => {
    const t = setup()
    expect(await runCashout(['alice.eth'], t.deps)).toBe(0)
    const out = t.lines.join('\n')
    expect(out).toContain('alice.eth')
    expect(out).toContain('84532')
    expect(out).toContain(RECIPIENT)
    expect(out).toContain('0.005000 USDC')
    expect(out).toContain('Quoted amount out: 0.00000000123456789 WETH (1234567890 base units)')
    expect(out).toContain('CLASSIC')
    expect(out).toContain('Dry run. Add --execute to swap.')
    expect(t.reads.some((r) => r.functionName === 'balanceOf')).toBe(true)
    expect(t.sent).toHaveLength(0)
    expect(t.urls.some((u) => u.endsWith('/swap'))).toBe(false)
  })

  it('prints a native output as ETH with 18 decimals', async () => {
    const t = setup({ preference: [entry(84532n, null)] })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(0)
    expect(t.lines.join('\n')).toContain(
      'Quoted amount out: 0.00000000123456789 ETH (1234567890 base units)',
    )
    expect(t.reads.some((r) => r.functionName === 'decimals')).toBe(false)
  })

  it('uses the token decimals and falls back to the address when the symbol is unreadable', async () => {
    const t = setup({ decimals: 6, symbol: new Error('no symbol') })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(0)
    expect(t.lines.join('\n')).toContain(`Quoted amount out: 1234.56789 ${WETH} (1234567890 base`)
  })

  it('exits 1 when the decimals of the output token cannot be read', async () => {
    const t = setup()
    const reader = t.deps.evmClient({} as never, 'http://evm.test')
    const original = reader.readContract.bind(reader)
    t.deps.evmClient = () =>
      ({
        readContract: async (req: { functionName: string }) => {
          if (req.functionName === 'decimals') throw new Error('rpc down')
          return (original as (r: unknown) => Promise<unknown>)(req)
        },
      }) as never
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('Retry, or set AUPM_EVM_RPC_URL.')
  })

  it('exits 1 when no entry is supported or the entry is USDC itself', async () => {
    const none = setup({ preference: [entry(137n, WETH)] })
    expect(await runCashout(['alice.eth'], none.deps)).toBe(1)
    expect(errors.join('\n')).toContain('Add a payment-preference entry')
    const usdc = setup({ preference: [entry(84532n, BASE_SEPOLIA_USDC.toLowerCase() as never)] })
    expect(await runCashout(['alice.eth'], usdc.deps)).toBe(1)
    const empty = setup({ preference: [] })
    expect(await runCashout(['alice.eth'], empty.deps)).toBe(1)
  })

  it('exits 1 on a malformed record', async () => {
    const t = setup({ preference: null })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('the payment-preference record of alice.eth is malformed')
  })

  it('exits 1 when the ENS name has no address for the chain', async () => {
    const t = setup({ address: null })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('Set the address record in ENS')
  })

  it('exits 1 with a retry hint when the preference lookup fails, never with the RPC URL', async () => {
    const cause = Object.assign(new Error('HTTP request failed. URL: http://ens.test/secret'), {
      shortMessage: 'HTTP request failed.',
    })
    const t = setup({
      readPreference: async () => {
        throw new EnsLookupError('payment-preference of alice.eth', cause)
      },
    })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    const text = errors.join('\n')
    expect(text).toContain(
      'could not read the payment-preference record of alice.eth: HTTP request failed.',
    )
    expect(text).toContain('Retry, or set ENS_RPC_URL.')
    expect(text).not.toContain('secret')
  })

  it('exits 1 with a retry hint when the address lookup fails', async () => {
    const t = setup({
      readAddress: async () => {
        throw new EnsLookupError('address of alice.eth', { shortMessage: 'timeout' })
      },
    })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('could not read the address record of alice.eth: timeout')
  })

  it('uses the whole USDC balance without --amount', async () => {
    const t = setup({ balance: 7_500_000n })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(0)
    expect((t.bodies['/v1/quote'] as { amount: string }).amount).toBe('7500000')
    expect(t.lines.join('\n')).toContain('7.500000 USDC')
  })

  it('exits 1 on a zero balance without --amount', async () => {
    const t = setup({ balance: 0n })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain(
      `${RECIPIENT} holds no USDC on chain 84532. Bridge your AuPM payout first, or pass --amount.`,
    )
    expect(uniswapCalls(t.urls)).toHaveLength(0)
  })

  it('uses --amount as the quote amount', async () => {
    const t = setup({ balance: 9000n })
    expect(await runCashout(['alice.eth', '--amount', '2500'], t.deps)).toBe(0)
    expect((t.bodies['/v1/quote'] as { amount: string }).amount).toBe('2500')
  })

  it('exits 1 before any signing when --amount is more than the balance', async () => {
    const t = setup({ balance: 2000n })
    expect(await runCashout(['alice.eth', '--amount', '2500', '--execute'], t.deps)).toBe(1)
    const text = errors.join('\n')
    expect(text).toContain('0.002500 USDC')
    expect(text).toContain('0.002000 USDC')
    expect(text).toContain('Pass a smaller --amount.')
    expect(t.sent).toHaveLength(0)
    expect(uniswapCalls(t.urls)).toHaveLength(0)
  })

  it('exits 1 with a retry hint when the balance read fails, never with the RPC URL', async () => {
    const t = setup({
      readError: Object.assign(new Error('failed. URL: http://evm.test/secret-rpc-key'), {
        shortMessage: 'HTTP request failed.',
      }),
    })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    const text = errors.join('\n')
    expect(text).toContain('HTTP request failed.')
    expect(text).toContain('Retry, or set AUPM_EVM_RPC_URL.')
    expect(text).not.toContain('secret-rpc-key')
  })

  it('rejects a non-integer --amount', async () => {
    const t = setup()
    expect(await runCashout(['alice.eth', '--amount', '1.5'], t.deps)).toBe(1)
    expect(await runCashout(['alice.eth', '--amount', '0'], t.deps)).toBe(1)
  })

  it('refuses UniswapX routing', async () => {
    const t = setup({ routing: 'DUTCH_V2' })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('Pick another token')
    expect(t.sent).toHaveLength(0)
  })

  it('exits 1 and signs nothing when the key address is not the recipient', async () => {
    const t = setup({ walletAddress: OTHER })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(t.sent).toHaveLength(0)
  })

  it('builds the approval locally for exactly the swap amount, then sends the swap', async () => {
    const t = setup({ allowance: 100n })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(0)
    expect(t.urls.some((u) => u.endsWith('/check_approval'))).toBe(false)
    expect(t.sent.map((s) => s.to)).toEqual([BASE_SEPOLIA_USDC, PROXY])
    const approval = t.sent[0] as { data: `0x${string}`; value?: string }
    expect(approval.value).toBe('0')
    const decoded = decodeFunctionData({
      abi: parseAbi(['function approve(address spender, uint256 amount)']),
      data: approval.data,
    })
    expect(decoded.args).toEqual([PROXY, 5000n])
    expect(t.lines.join('\n')).toContain('https://sepolia.basescan.org/tx/0x')
  })

  it('sends only the swap when the allowance covers the amount', async () => {
    const t = setup({ allowance: 5000n })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(0)
    expect(t.sent).toHaveLength(1)
  })

  it('exits 1 with a retry hint when the allowance read fails', async () => {
    const t = setup()
    const base = t.deps.evmClient({} as never, 'http://evm.test')
    t.deps.evmClient = () =>
      ({
        readContract: async (req: { functionName: string }) => {
          if (req.functionName === 'allowance') throw new Error('rpc down')
          return (base.readContract as (r: unknown) => Promise<unknown>)(req)
        },
      }) as never
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('the USDC allowance')
    expect(t.sent).toHaveLength(0)
  })

  it.each([
    ['to', { ...goodSwap, to: ROUTER }],
    ['value', { ...goodSwap, value: '1' }],
    ['chainId', { ...goodSwap, chainId: 1 }],
    ['data', { ...goodSwap, data: '0x' }],
    ['selector', { ...goodSwap, data: '0xdeadbeef00' }],
    ['router', { ...goodSwap, data: calldata(OTHER, BASE_SEPOLIA_USDC, 5000n) }],
    ['token', { ...goodSwap, data: calldata(ROUTER, WETH, 5000n) }],
    ['amount', { ...goodSwap, data: calldata(ROUTER, BASE_SEPOLIA_USDC, 5001n) }],
    ['swap', null],
  ])('refuses a swap transaction with a bad %s and signs no swap', async (field, swap) => {
    const t = setup({ allowance: ENOUGH, swap })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain(
      `Uniswap API returned an unexpected swap transaction (${field}). The swap was not signed.`,
    )
    expect(t.sent).toHaveLength(0)
  })

  it('accepts a swap transaction without value or chainId and a lower-case address', async () => {
    const t = setup({ swap: { to: PROXY.toLowerCase(), data: goodSwap.data } })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(0)
    expect(t.sent).toHaveLength(1)
  })

  it('sends the approval, then refuses a bad swap', async () => {
    const t = setup({ allowance: 0n, swap: { ...goodSwap, value: '5' } })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('(value). The swap was not signed.')
    expect(t.sent).toHaveLength(1)
  })

  it('exits 1 on an API 401 and never prints the API key', async () => {
    const t = setup({ uniswapStatus: 401 })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    const all = [...errors, ...t.lines].join('\n')
    expect(all).toContain('401')
    expect(all).not.toContain(API_KEY)
  })

  it('exits 1 on a key file wider than 0600', async () => {
    const t = setup({ env: { AUPM_MAINTAINER_EVM_MNEMONIC: '' } })
    const dir = path.join(tmp, 'aupm')
    fs.mkdirSync(dir)
    const file = path.join(dir, 'maintainer-evm.key')
    fs.writeFileSync(file, `${PHRASE}\n`, { mode: 0o644 })
    fs.chmodSync(file, 0o644)
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('wider than 0600')
    expect(errors.join('\n')).not.toContain('junk')
    expect(t.sent).toHaveLength(0)
  })

  it('reads a 0600 key file', async () => {
    const t = setup({ env: { AUPM_MAINTAINER_EVM_MNEMONIC: '' } })
    const dir = path.join(tmp, 'aupm')
    fs.mkdirSync(dir)
    const file = path.join(dir, 'maintainer-evm.key')
    fs.writeFileSync(file, `${PHRASE}\n`, { mode: 0o600 })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(0)
  })

  it('exits 1 before any Uniswap request when UNISWAP_API_KEY is missing', async () => {
    const t = setup({ env: { UNISWAP_API_KEY: '' } })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(uniswapCalls(t.urls)).toHaveLength(0)
  })

  it('uses the chain default RPC when the env is unset or empty', async () => {
    const none = setup()
    expect(await runCashout(['alice.eth'], none.deps)).toBe(0)
    expect(none.rpcUrls).toEqual({
      ens: 'https://ethereum-sepolia-rpc.publicnode.com',
      evm: 'https://sepolia.base.org',
    })
    const empty = setup({ env: { ENS_RPC_URL: '', AUPM_EVM_RPC_URL: '' } })
    expect(await runCashout(['alice.eth'], empty.deps)).toBe(0)
    expect(empty.rpcUrls).toEqual(none.rpcUrls)
  })

  it('uses the mainnet default RPCs on a mainnet build', async () => {
    const main = setup({ testnet: false, preference: [entry(8453n, null)] })
    expect(await runCashout(['alice.eth'], main.deps)).toBe(0)
    expect(main.rpcUrls).toEqual({
      ens: 'https://ethereum-rpc.publicnode.com',
      evm: 'https://mainnet.base.org',
    })
    const eth = setup({ testnet: false, preference: [entry(1n, null)] })
    expect(await runCashout(['alice.eth'], eth.deps)).toBe(0)
    expect(eth.rpcUrls.evm).toBe('https://ethereum-rpc.publicnode.com')
  })

  it('lets the env RPC URLs win, also for the wallet', async () => {
    const set = setup({
      env: { ENS_RPC_URL: 'http://ens.test', AUPM_EVM_RPC_URL: 'http://evm.test' },
    })
    expect(await runCashout(['alice.eth', '--execute'], set.deps)).toBe(0)
    expect(set.rpcUrls).toEqual({
      ens: 'http://ens.test',
      evm: 'http://evm.test',
      wallet: 'http://evm.test',
    })
  })

  it('exits 1 with the retry message when the RPC never answers', async () => {
    const server = http.createServer(() => {})
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const t = setup()
      const url = `http://127.0.0.1:${port}`
      t.deps.evmClient = (chain) =>
        createPublicClient({
          chain: chain.viem,
          transport: rpcTransport(url, { timeout: 50, retryCount: 0 }),
        }) as never
      expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
      expect(errors.join('\n')).toContain('Retry, or set AUPM_EVM_RPC_URL.')
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('prints usage without a name', async () => {
    const t = setup()
    expect(await runCashout([], t.deps)).toBe(1)
  })
})

describe('aupm maintainer cashout error output', () => {
  it('prints the short message of an RPC error, never the RPC URL', async () => {
    const t = setup()
    const rpcError = Object.assign(
      new Error('HTTP request failed. URL: http://evm.test/secret-rpc-key'),
      {
        shortMessage: 'HTTP request failed.',
      },
    )
    t.deps.openWallet = () => ({
      address: RECIPIENT,
      send: async () => {
        throw rpcError
      },
    })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('HTTP request failed.')
    expect(errors.join('\n')).not.toContain('secret-rpc-key')
  })
})
