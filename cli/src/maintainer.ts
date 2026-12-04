// cli/src/maintainer.ts
//
// `aupm maintainer check <package>`: asks the AuPM server to read the funding links of a
// package and prints each maintainer and whether a payout address is ready.
import { proxyUrl } from 'aupm-mcp/proxy-url'

export const MAINTAINER_USAGE = 'Usage: aupm maintainer check <package> | cashout <ens-name>'

export interface MaintainerDeps {
  fetch: typeof fetch
  origin: string
  print: (line: string) => void
}

interface MaintainerView {
  ens: string
  source: string
  payoutReady: boolean
}

function defaultDeps(): MaintainerDeps {
  return { fetch: globalThis.fetch, origin: proxyUrl(), print: (line) => console.log(line) }
}

async function postSync(deps: MaintainerDeps, pkg: string): Promise<MaintainerView[]> {
  let res: Response
  try {
    res = await deps.fetch(`${deps.origin}/api/v1/maintainers/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ package: pkg }),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Cannot reach the AuPM server (${deps.origin}): ${reason}. Try again later.`)
  }
  const body = (await res.json().catch(() => ({}))) as {
    maintainers?: MaintainerView[]
    reason?: unknown
    error?: unknown
  }
  if (!res.ok) {
    const detail = body.reason ?? body.error
    throw new Error(
      `The AuPM server answered ${res.status}${typeof detail === 'string' ? ` (${detail})` : ''}.`,
    )
  }
  if (!Array.isArray(body.maintainers)) {
    throw new Error('The AuPM server sent an answer this CLI cannot read. Update the CLI.')
  }
  return body.maintainers
}

/** Runs `aupm maintainer check <package>`. Returns the process exit code. */
export async function runMaintainer(
  argv: string[],
  deps: MaintainerDeps = defaultDeps(),
): Promise<number> {
  const [action, pkg] = argv
  if (action === 'cashout') {
    const { runCashout } = await import('./cashout.js')
    return runCashout(argv.slice(1))
  }
  if (action !== 'check' || !pkg) {
    console.error(MAINTAINER_USAGE)
    return 1
  }
  try {
    const maintainers = await postSync(deps, pkg)
    if (maintainers.length === 0) {
      deps.print(`${pkg}: no maintainer link found`)
      return 0
    }
    for (const m of maintainers) {
      const state = m.payoutReady ? 'payout address ready' : 'no payout address ready'
      deps.print(`${m.ens} (${m.source}): ${state}`)
    }
    return 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}
