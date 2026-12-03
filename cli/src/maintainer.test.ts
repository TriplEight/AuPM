import { afterEach, describe, expect, it, vi } from 'vitest'
import { runMaintainer } from './maintainer.js'

const ORIGIN = 'http://aupm.test'
let errors: string[] = []

function setup(reply: Response | Error) {
  const lines: string[] = []
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
    if (reply instanceof Error) throw reply
    return reply
  })
  const deps = {
    fetch: fetchMock as unknown as typeof fetch,
    origin: ORIGIN,
    print: (l: string) => lines.push(l),
  }
  vi.spyOn(console, 'error').mockImplementation((line: string) => {
    errors.push(line)
  })
  return { deps, lines, fetchMock }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => {
  errors = []
  vi.restoreAllMocks()
})

describe('aupm maintainer check', () => {
  it('posts the package and prints each maintainer with its payout state', async () => {
    const t = setup(
      json({
        added: [],
        revoked: [],
        payeesUpdated: [],
        maintainers: [
          { ens: 'alice.eth', source: 'npm', onboardedAt: 1, payoutReady: true },
          { ens: 'bob.eth', source: 'repo', onboardedAt: 2, payoutReady: false },
        ],
      }),
    )
    expect(await runMaintainer(['check', '@s/pkg'], t.deps)).toBe(0)
    const [url, init] = t.fetchMock.mock.calls[0] ?? []
    expect(url).toBe(`${ORIGIN}/api/v1/maintainers/sync`)
    expect(init?.body).toBe('{"package":"@s/pkg"}')
    expect(t.lines.join('\n')).toContain('alice.eth (npm): payout address ready')
    expect(t.lines.join('\n')).toContain('bob.eth (repo): no payout address ready')
  })

  it('says so when the package has no maintainer link', async () => {
    const t = setup(json({ added: [], revoked: [], payeesUpdated: [], maintainers: [] }))
    expect(await runMaintainer(['check', 'pkg'], t.deps)).toBe(0)
    expect(t.lines.join('\n')).toContain('no maintainer link')
  })

  it('exits 1 with the reason on a 502', async () => {
    const t = setup(json({ code: 'upstream_unreadable', reason: 'npm down' }, 502))
    expect(await runMaintainer(['check', 'pkg'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('npm down')
  })

  it('exits 1 when the server cannot be reached', async () => {
    const t = setup(new Error('offline'))
    expect(await runMaintainer(['check', 'pkg'], t.deps)).toBe(1)
    expect(errors.join('\n')).toContain('Cannot reach the AuPM server')
  })

  it('exits 1 with usage when the package is missing', async () => {
    const t = setup(json({}))
    expect(await runMaintainer(['check'], t.deps)).toBe(1)
    expect(t.fetchMock).not.toHaveBeenCalled()
    expect(errors.join('\n')).toContain('Usage: aupm maintainer check <package>')
  })
})
