import { describe, expect, it, vi } from 'vitest'
import { findMaintainerLinks, LinkReadError } from './links.js'

const ORIGIN = 'https://issuer.example'
const REGISTRY = 'https://registry.example'
const RAW = 'https://raw.githubusercontent.com/o/r/HEAD/.github/FUNDING.yml'

type Reply = { status: number; body?: string }

function stub(routes: Record<string, Reply>) {
  const calls: string[] = []
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    const reply = routes[url] ?? { status: 404 }
    return new Response(reply.body ?? '', { status: reply.status })
  }) as typeof fetch
  return { fetchFn, calls }
}

function packument(manifest: Record<string, unknown>) {
  return {
    status: 200,
    body: JSON.stringify({
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': manifest, '0.9.0': { funding: `${ORIGIN}/maintainer/old.eth` } },
    }),
  }
}

async function find(routes: Record<string, Reply>, pkg = 'pkg') {
  const { fetchFn, calls } = stub(routes)
  const links = await findMaintainerLinks(pkg, { fetchFn, origin: ORIGIN, registryUrl: REGISTRY })
  return { links, calls }
}

const npmRoute = (manifest: Record<string, unknown>) => ({
  [`${REGISTRY}/pkg`]: packument(manifest),
})

describe('npm funding field', () => {
  const link = `${ORIGIN}/maintainer/alice.eth`
  it.each([
    ['string', link],
    ['object', { url: link }],
    ['array', [{ url: 'https://other.example/x' }, link]],
  ])('reads %s', async (_n, funding) => {
    const { links } = await find(npmRoute({ funding }))
    expect(links).toEqual([{ ens: 'alice.eth', source: 'npm' }])
  })

  it('ignores another origin', async () => {
    const { links } = await find(
      npmRoute({ funding: 'https://other.example/maintainer/alice.eth' }),
    )
    expect(links).toEqual([])
  })

  it('ignores a wrong path', async () => {
    const { links } = await find(
      npmRoute({
        funding: [`${ORIGIN}/maintainer/a.eth/x`, `${ORIGIN}/other/a.eth`, `${ORIGIN}/maintainer/`],
      }),
    )
    expect(links).toEqual([])
  })

  it('accepts a trailing slash and lowers a mixed-case name', async () => {
    const { links } = await find(npmRoute({ funding: `${ORIGIN}/maintainer/Alice.ETH/` }))
    expect(links).toEqual([{ ens: 'alice.eth', source: 'npm' }])
  })

  it('treats an invalid name as no link', async () => {
    const { links } = await find(npmRoute({ funding: `${ORIGIN}/maintainer/alice..eth` }))
    expect(links).toEqual([])
  })

  it('reads only the latest manifest', async () => {
    const { links } = await find(npmRoute({}))
    expect(links).toEqual([])
  })

  it('fetches a scoped package with an encoded slash', async () => {
    const { calls } = await find({}, '@scope/name')
    expect(calls[0]).toBe(`${REGISTRY}/@scope%2fname`)
  })
})

describe('repository forms', () => {
  it.each([
    ['github shorthand', 'github:o/r'],
    ['owner/repo shorthand', 'o/r'],
    ['git+https url', { url: 'git+https://github.com/o/r.git' }],
    ['url with directory', { url: 'git+https://github.com/o/r.git', directory: 'packages/x' }],
    ['ssh url', { url: 'git@github.com:o/r.git' }],
  ])('fetches FUNDING.yml for %s', async (_n, repository) => {
    const { calls } = await find({ ...npmRoute({ repository }) })
    expect(calls).toContain(RAW)
  })

  it('skips a non-GitHub repository but reads the npm side', async () => {
    const { links, calls } = await find(
      npmRoute({
        repository: { url: 'git+https://gitlab.com/o/r.git' },
        funding: `${ORIGIN}/maintainer/alice.eth`,
      }),
    )
    expect(links).toEqual([{ ens: 'alice.eth', source: 'npm' }])
    expect(calls).toHaveLength(1)
  })
})

describe('FUNDING.yml', () => {
  const routes = (yml: string) => ({
    ...npmRoute({ repository: 'github:o/r' }),
    [RAW]: { status: 200, body: yml },
  })

  it('reads custom as a string', async () => {
    const { links } = await find(routes(`custom: ${ORIGIN}/maintainer/Bob.eth\n`))
    expect(links).toEqual([{ ens: 'bob.eth', source: 'repo' }])
  })

  it('reads custom as a list', async () => {
    const { links } = await find(
      routes(`custom:\n  - https://x.example\n  - ${ORIGIN}/maintainer/bob.eth\n`),
    )
    expect(links).toEqual([{ ens: 'bob.eth', source: 'repo' }])
  })

  it('returns none without custom', async () => {
    const { links } = await find(routes('github: [o]\n'))
    expect(links).toEqual([])
  })

  it('returns none for malformed YAML', async () => {
    const { links } = await find(routes('custom: [unclosed\n  : :'))
    expect(links).toEqual([])
  })
})

describe('combination', () => {
  it('deduplicates the same name and keeps npm', async () => {
    const link = `${ORIGIN}/maintainer/alice.eth`
    const { links } = await find({
      ...npmRoute({ funding: link, repository: 'o/r' }),
      [RAW]: { status: 200, body: `custom: ${link}\n` },
    })
    expect(links).toEqual([{ ens: 'alice.eth', source: 'npm' }])
  })

  it('returns two links for different names, npm first', async () => {
    const { links } = await find({
      ...npmRoute({ funding: `${ORIGIN}/maintainer/alice.eth`, repository: 'o/r' }),
      [RAW]: { status: 200, body: `custom: ${ORIGIN}/maintainer/bob.eth\n` },
    })
    expect(links).toEqual([
      { ens: 'alice.eth', source: 'npm' },
      { ens: 'bob.eth', source: 'repo' },
    ])
  })

  it('takes the name from the linked file, never from the caller', async () => {
    const { links } = await find(
      {
        [`${REGISTRY}/victim`]: packument({ repository: 'victim/repo' }),
        'https://raw.githubusercontent.com/victim/repo/HEAD/.github/FUNDING.yml': {
          status: 200,
          body: `custom: ${ORIGIN}/maintainer/owner.eth\n`,
        },
      },
      'victim',
    )
    expect(links).toEqual([{ ens: 'owner.eth', source: 'repo' }])
  })
})

describe('errors', () => {
  it('returns [] on registry 404', async () => {
    expect((await find({})).links).toEqual([])
  })

  it('throws LinkReadError on registry 5xx', async () => {
    await expect(find({ [`${REGISTRY}/pkg`]: { status: 503 } })).rejects.toBeInstanceOf(
      LinkReadError,
    )
  })

  it('treats GitHub 404 as no repo link', async () => {
    const { links } = await find(npmRoute({ repository: 'o/r' }))
    expect(links).toEqual([])
  })

  it('throws LinkReadError on GitHub 5xx', async () => {
    await expect(
      find({ ...npmRoute({ repository: 'o/r' }), [RAW]: { status: 502 } }),
    ).rejects.toBeInstanceOf(LinkReadError)
  })

  it('throws LinkReadError when fetch rejects', async () => {
    const fetchFn = (async () => {
      throw new Error('down')
    }) as typeof fetch
    await expect(
      findMaintainerLinks('pkg', { fetchFn, origin: ORIGIN, registryUrl: REGISTRY }),
    ).rejects.toBeInstanceOf(LinkReadError)
  })
})

describe('read timeout', () => {
  it('turns a fetch that never answers into a LinkReadError', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort())
    const fetchFn = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) reject(new Error('aborted'))
        signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as unknown as typeof fetch
    await expect(
      findMaintainerLinks('pkg', { fetchFn, origin: ORIGIN, registryUrl: REGISTRY }),
    ).rejects.toBeInstanceOf(LinkReadError)
    expect(spy).toHaveBeenCalledWith(30_000)
    spy.mockRestore()
  })
})
