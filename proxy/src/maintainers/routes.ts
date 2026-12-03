import type { Context } from 'hono'
import { Hono } from 'hono'
import type { AppVariables } from '../app.js'
import type { RateLimiter } from '../attest/ratelimit.js'
import { clientIp } from '../routes/attest.js'
import { EnsReadError } from './ens.js'
import { LinkReadError } from './links.js'
import { listActiveMaintainers, type SyncDeps, syncPackageMaintainers } from './sync.js'

const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/
const MAX_NAME_LENGTH = 214

export type MaintainerRoutesOptions = { deps: SyncDeps; rateLimiter: RateLimiter }

function validName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= MAX_NAME_LENGTH && PACKAGE_NAME.test(name)
}

/**
 * Free routes that list and sync the maintainers of a package. They return maintainer
 * names and flags, never a payout address.
 */
export function createMaintainerRouter(
  options: MaintainerRoutesOptions,
): Hono<{ Variables: AppVariables }> {
  const router = new Hono<{ Variables: AppVariables }>()

  const list = (c: Context<{ Variables: AppVariables }>, name: string) => {
    if (!validName(name)) return c.json({ error: 'invalid package name' }, 400)
    return c.json({ maintainers: listActiveMaintainers(name) })
  }
  router.get('/api/v1/maintainers/:scope/:name', (c) =>
    list(c, `${c.req.param('scope')}/${c.req.param('name')}`),
  )
  router.get('/api/v1/maintainers/:name', (c) => list(c, c.req.param('name')))

  router.post('/api/v1/maintainers/sync', async (c) => {
    if (!options.rateLimiter.attempt(clientIp(c))) {
      return c.json({ error: 'rate limit exceeded for the maintainer sync route' }, 429)
    }
    const body: unknown = await c.req.json().catch(() => null)
    const name = (body as { package?: unknown } | null)?.package
    if (!validName(name)) {
      return c.json({ error: 'body must be {"package": "<npm package name>"}' }, 400)
    }
    try {
      return c.json(await syncPackageMaintainers(name, options.deps))
    } catch (err) {
      if (err instanceof LinkReadError || err instanceof EnsReadError) {
        console.error('[aupm] maintainer sync failed —', err.message)
        return c.json({ code: 'upstream_unreadable', reason: err.message }, 502)
      }
      throw err
    }
  })

  return router
}
