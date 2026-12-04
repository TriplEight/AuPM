import { type Context, Hono } from 'hono'
import { EnsNameError, normalizeEnsName } from './ens.js'

const DOCS_URL = 'https://github.com/TriplEight/AuPM/blob/main/docs/ONBOARDING.md#6-maintainer'

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'",
  'cache-control': 'public, max-age=300',
} as const

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function document(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body>
${body}
</body>
</html>
`
}

function sponsorPage(name: string): string {
  const safe = escapeHtml(name)
  const earnings = `/api/v1/earnings/ens/${encodeURIComponent(name)}`
  return document(
    `${safe} - AuPM maintainer`,
    `<h1>${safe}</h1>
<p>This maintainer receives the maintainer share of AuPM donations for the packages that link this page.</p>
<ul>
<li><a href="${escapeHtml(earnings)}">Earnings (JSON)</a></li>
<li><a href="${DOCS_URL}">How AuPM donations work</a></li>
</ul>
<p>To onboard, add this page as a <code>custom:</code> line in <code>.github/FUNDING.yml</code> and set an Algorand address (ENS coin type 283) on your ENS name.</p>`,
  )
}

/**
 * Free link page for a maintainer. It reads no ledger, calls no RPC and shows no address.
 */
export function createMaintainerPageRouter(): Hono {
  const router = new Hono()
  const handler = (c: Context) => {
    let name: string
    try {
      name = normalizeEnsName(c.req.param('name') ?? '')
    } catch (err) {
      if (!(err instanceof EnsNameError)) throw err
      return c.body(document('Invalid name', '<p>invalid ENS name</p>'), 400, HEADERS)
    }
    return c.body(sponsorPage(name), 200, HEADERS)
  }
  router.get('/maintainer/:name', handler)
  router.get('/maintainer/:name/', handler)
  return router
}
