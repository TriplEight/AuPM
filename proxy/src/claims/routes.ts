// proxy/src/claims/routes.ts
//
// The earnings ledger's HTTP surface:
//   GET  /api/v1/earnings/github/:login  — public, free
//   GET  /api/v1/earnings/ens/:name      — public, free
//
// This router uses full absolute paths and is meant to be mounted at root
// (`app.route('/', claimsRouter)`), matching how these paths are written in
// the spec.

import { Hono } from 'hono'
import { EnsNameError, normalizeEnsName } from '../maintainers/ens.js'
import { getEarningsForIdentity } from './ledger.js'

/** Build the earnings router. */
export function createClaimsRouter(): Hono {
  const router = new Hono()

  // Public, free — never exposes another identity's data: the login in the
  // path is the only identity this handler ever reads or returns.
  router.get('/api/v1/earnings/github/:login', (c) => {
    const login = c.req.param('login')
    return c.json(getEarningsForIdentity(`github:${login}`))
  })

  // Public, free, no RPC call: the name is only normalized, never resolved.
  // The reply holds whether a payout address is set, never the address.
  router.get('/api/v1/earnings/ens/:name', (c) => {
    let name: string
    try {
      name = normalizeEnsName(c.req.param('name'))
    } catch (err) {
      if (err instanceof EnsNameError) return c.json({ error: 'invalid ENS name' }, 400)
      throw err
    }
    return c.json(getEarningsForIdentity(`ens:${name}`))
  })

  return router
}
