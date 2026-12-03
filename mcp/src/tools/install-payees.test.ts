import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installTool, payeesFor } from './install.js'

describe('install_audited_package payees', () => {
  beforeEach(() => {
    vi.stubEnv('XDG_CONFIG_HOME', '/nonexistent')
    vi.stubEnv('AUPM_DONATE', '')
    vi.stubEnv('AUPM_PROXY_URL', 'http://localhost:4873')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  function serve(status: Record<string, unknown> | 'fail'): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input)
        if (!url.includes('/api/v1/status/')) {
          return new Response(new Uint8Array([1]), { status: 200 })
        }
        if (status === 'fail') throw new Error('network down')
        return new Response(JSON.stringify(status), { status: 200 })
      }),
    )
  }

  it('without a donation, carries no payees and makes no lookup', async () => {
    serve({ maintainers: ['a.eth'] })
    const result = await installTool.handler({ pkg: 'ms', version: '2.1.3' })
    expect(result).toMatchObject({ status: 'free', payees: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('looks up the maintainers of the package as one payee entry', async () => {
    serve({ status: 'COMMUNITY_REVIEWED', maintainers: ['a.eth'] })
    expect(await payeesFor('ms', '2.1.3')).toEqual([{ pkg: 'ms', maintainers: ['a.eth'] }])
  })

  it('reports [] when the status has no maintainers or the lookup fails', async () => {
    for (const status of [{ status: 'UNREVIEWED' }, { maintainers: [] }, 'fail' as const]) {
      serve(status)
      expect(await payeesFor('ms', '2.1.3')).toEqual([])
    }
  })
})
