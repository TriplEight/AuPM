import { afterEach, describe, expect, test, vi } from 'vitest'

async function load(issuer: string | undefined) {
  vi.resetModules()
  if (issuer === undefined) delete process.env.AUPM_ISSUER_URL
  else process.env.AUPM_ISSUER_URL = issuer
  return import('./wiring.js')
}

const ENV = { ENS_CHAIN: 'sepolia', ENS_RPC_URL: 'https://rpc.example' }

afterEach(() => {
  vi.restoreAllMocks()
})

describe('buildSyncDeps', () => {
  test.each([
    ['empty', ''],
    ['not a URL', 'not a url'],
    ['trailing slash', 'https://issuer.example/'],
    ['a path', 'https://issuer.example/x'],
  ])('an issuer origin that is %s turns the sync off with one log line', async (_n, issuer) => {
    const { buildSyncDeps } = await load(issuer)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(buildSyncDeps(ENV)).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]?.[0])).toContain('maintainer sync off')
  })

  test('a valid issuer origin builds the deps', async () => {
    const { buildSyncDeps } = await load('https://issuer.example')
    expect(buildSyncDeps(ENV)).not.toBeNull()
  })

  test('missing ENS settings turn the sync off', async () => {
    const { buildSyncDeps } = await load('https://issuer.example')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(buildSyncDeps({})).toBeNull()
    expect(String(log.mock.calls[0]?.[0])).toContain('maintainer sync off')
  })
})

describe('tryBuildSyncDeps', () => {
  test('a bad ENS_CHAIN logs one line and gives null', async () => {
    const { tryBuildSyncDeps } = await load('https://issuer.example')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(tryBuildSyncDeps({ ...ENV, ENS_CHAIN: 'Mainnet' })).toBeNull()
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]?.[0])).toContain('ENS_CHAIN')
  })
})
