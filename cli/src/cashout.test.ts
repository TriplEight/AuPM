import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PreferenceEntry } from './cashout/preference.js'
import { type CashoutDeps, runCashout } from './cashout.js'

const ORIGIN = 'http://aupm.test'
const RECIPIENT = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const WETH = '0x4200000000000000000000000000000000000006'
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const API_KEY = 'secret-api-key-value'
const PHRASE = 'test test test test test test test test test test test junk'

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
  paidMicro?: number
  routing?: string
  approval?: unknown
  uniswapStatus?: number
  walletAddress?: string
  env?: Record<string, string>
}

let errors: string[] = []
let tmp = ''

function setup(o: Opts = {}) {
  const lines: string[] = []
  const urls: string[] = []
  const bodies: Record<string, unknown> = {}
  const sent: { to: string }[] = []
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    urls.push(url)
    if (init?.body) bodies[new URL(url).pathname] = JSON.parse(String(init.body))
    if (url.startsWith(ORIGIN)) return json({ paidMicro: o.paidMicro ?? 5000 })
    if (o.uniswapStatus && o.uniswapStatus !== 200) {
      return json({ errorCode: 'ResourceNotFound', detail: 'bad key' }, o.uniswapStatus)
    }
    if (url.endsWith('/check_approval')) {
      return json({ approval: o.approval ?? null })
    }
    if (url.endsWith('/quote')) {
      return json({
        routing: o.routing ?? 'CLASSIC',
        quote: { output: { amount: '1234567890' } },
      })
    }
    return json({ swap: { to: '0xdddddddddddddddddddddddddddddddddddddddd', data: '0x01' } })
  })
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cashout-'))
  const deps: CashoutDeps = {
    fetch: fetchMock as unknown as typeof fetch,
    origin: ORIGIN,
    print: (l) => lines.push(l),
    testnet: true,
    env: {
      UNISWAP_API_KEY: API_KEY,
      ENS_RPC_URL: 'http://ens.test',
      AUPM_EVM_RPC_URL: 'http://evm.test',
      AUPM_MAINTAINER_EVM_MNEMONIC: PHRASE,
      XDG_CONFIG_HOME: tmp,
      ...o.env,
    },
    ensClient: () => ({}) as never,
    readPreference: async () => (o.preference === undefined ? [entry(84532n, WETH)] : o.preference),
    readAddress: async () => (o.address === undefined ? RECIPIENT : o.address),
    openWallet: () => ({
      address: o.walletAddress ?? RECIPIENT,
      send: async (tx) => {
        sent.push(tx)
        return `0x${String(sent.length).padStart(64, '0')}`
      },
    }),
  }
  vi.spyOn(console, 'error').mockImplementation((line: string) => {
    errors.push(line)
  })
  return { deps, lines, urls, bodies, sent, fetchMock }
}

afterEach(() => {
  errors = []
  vi.restoreAllMocks()
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

const uniswapCalls = (urls: string[]) => urls.filter((u) => u.includes('uniswap.org'))

describe('aupm maintainer cashout', () => {
  it('dry run prints the quote and sends no transaction', async () => {
    const t = setup()
    expect(await runCashout(['alice.eth'], t.deps)).toBe(0)
    const out = t.lines.join('\n')
    expect(out).toContain('alice.eth')
    expect(out).toContain('84532')
    expect(out).toContain(RECIPIENT)
    expect(out).toContain('0.005000 USDC')
    expect(out).toContain(`1234567890 (${WETH})`)
    expect(out).toContain('CLASSIC')
    expect(out).toContain('Dry run. Add --execute to swap.')
    expect(t.sent).toHaveLength(0)
    expect(t.urls.some((u) => u.endsWith('/swap'))).toBe(false)
  })

  it('exits 1 when no entry is supported or the entry is USDC itself', async () => {
    const none = setup({ preference: [entry(137n, WETH)] })
    expect(await runCashout(['alice.eth'], none.deps)).toBe(1)
    const usdc = setup({ preference: [entry(84532n, BASE_SEPOLIA_USDC.toLowerCase() as never)] })
    expect(await runCashout(['alice.eth'], usdc.deps)).toBe(1)
    const empty = setup({ preference: [] })
    expect(await runCashout(['alice.eth'], empty.deps)).toBe(1)
  })

  it('exits 1 on a malformed record', async () => {
    const t = setup({ preference: null })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('the payment-preference record is malformed')
  })

  it('exits 1 when the ENS name has no address for the chain', async () => {
    const t = setup({ address: null })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
  })

  it('exits 1 when nothing is paid and --amount is absent', async () => {
    const t = setup({ paidMicro: 0 })
    expect(await runCashout(['alice.eth'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('nothing paid yet; pass --amount')
  })

  it('uses --amount as the quote amount', async () => {
    const t = setup({ paidMicro: 0 })
    expect(await runCashout(['alice.eth', '--amount', '2500'], t.deps)).toBe(0)
    expect((t.bodies['/v1/quote'] as { amount: string }).amount).toBe('2500')
  })

  it('rejects a non-integer --amount', async () => {
    const t = setup()
    expect(await runCashout(['alice.eth', '--amount', '1.5'], t.deps)).toBe(1)
    expect(await runCashout(['alice.eth', '--amount', '0'], t.deps)).toBe(1)
  })

  it('refuses UniswapX routing', async () => {
    const t = setup({ routing: 'DUTCH_V2' })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(t.sent).toHaveLength(0)
  })

  it('exits 1 and signs nothing when the key address is not the recipient', async () => {
    const t = setup({ walletAddress: OTHER })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(1)
    expect(t.sent).toHaveLength(0)
  })

  it('sends the approval first, then the swap', async () => {
    const approval = { to: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', data: '0x02' }
    const t = setup({ approval })
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(0)
    expect(t.sent.map((s) => s.to)).toEqual([
      approval.to,
      '0xdddddddddddddddddddddddddddddddddddddddd',
    ])
    expect(t.lines.join('\n')).toContain('https://sepolia.basescan.org/tx/0x')
  })

  it('sends only the swap when no approval is needed', async () => {
    const t = setup()
    expect(await runCashout(['alice.eth', '--execute'], t.deps)).toBe(0)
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

  it('exits 1 when ENS_RPC_URL or AUPM_EVM_RPC_URL is missing', async () => {
    const noEns = setup({ env: { ENS_RPC_URL: '' } })
    expect(await runCashout(['alice.eth'], noEns.deps)).toBe(1)
    const noEvm = setup({ env: { AUPM_EVM_RPC_URL: '' } })
    expect(await runCashout(['alice.eth', '--execute'], noEvm.deps)).toBe(1)
    expect(noEvm.sent).toHaveLength(0)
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
