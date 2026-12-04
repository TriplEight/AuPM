import { describe, expect, test } from 'vitest'
import { createMaintainerPageRouter } from './page.js'

const app = createMaintainerPageRouter()

describe('maintainer page', () => {
  test('valid name returns static HTML with the name and no address', async () => {
    const res = await app.request('/maintainer/alice.eth')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    const html = await res.text()
    expect(html).toContain('<h1>alice.eth</h1>')
    expect(html).toContain('/api/v1/earnings/ens/alice.eth')
    expect(html).not.toMatch(/\b[A-Z2-7]{58}\b/)
    expect(html).not.toMatch(/0x[0-9a-fA-F]{40}/)
    expect(html).not.toContain('<script')
  })

  test('trailing slash is served', async () => {
    expect((await app.request('/maintainer/alice.eth/')).status).toBe(200)
  })

  test('uppercase name is normalized', async () => {
    const html = await (await app.request('/maintainer/Alice.ETH')).text()
    expect(html).toContain('<h1>alice.eth</h1>')
  })

  test('invalid name returns 400', async () => {
    const res = await app.request('/maintainer/a%20b%3Cscript%3E')
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain('invalid ENS name')
    expect(html).not.toContain('<script')
  })

  test('nested and scoped-looking paths do not match', async () => {
    expect((await app.request('/maintainer/@scope/alice.eth')).status).toBe(404)
    expect((await app.request('/maintainer/alice.eth/extra')).status).toBe(404)
    expect((await app.request('/maintainer')).status).toBe(404)
  })
})
