import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toToolResult } from '../tool-result.js'
import { attestLockfileTool } from './attest.js'

const SUMMARY = { total: 1, reviewed: 1, unreviewed: 0, unresolvable: 0, integrityMismatch: 0 }
const ATTESTATION = { payloadType: 'application/vnd.in-toto+json', payload: 'e30=' }

describe('attest_lockfile payees', () => {
  let dir: string
  let lockfilePath: string

  beforeEach(() => {
    vi.stubEnv('XDG_CONFIG_HOME', os.tmpdir())
    vi.stubEnv('AUPM_DONATE', '')
    vi.stubEnv('AUPM_PROXY_URL', 'http://localhost:4873')
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aupm-payees-test-'))
    lockfilePath = path.join(dir, 'package-lock.json')
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/ms': { version: '2.1.3' } } }),
    )
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function serve(extra: Record<string, unknown>): void {
    const body = JSON.stringify({ summary: SUMMARY, attestation: ATTESTATION, ...extra })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    )
  }

  it('carries the payees of the server answer', async () => {
    const payees = [{ pkg: 'ms', maintainers: ['a.eth', 'b.eth'] }]
    serve({ payees })
    const result = await attestLockfileTool.handler({ lockfilePath })
    expect(result).toMatchObject({ status: 'attested', payees })
  })

  it('reports [] for an answer without payees or with malformed payees', async () => {
    for (const extra of [{}, { payees: 'x' }, { payees: [{ pkg: 'ms', maintainers: [1] }] }]) {
      serve(extra)
      const result = await attestLockfileTool.handler({ lockfilePath })
      expect(result).toMatchObject({ status: 'attested', payees: [] })
    }
  })

  it('adds one text line per payee entry to the tool result', async () => {
    const payees = [{ pkg: 'ms', maintainers: ['a.eth'] }]
    const result = await toToolResult(async () => ({ status: 'attested', payees }))
    expect(result.content.map((item) => item.text).slice(1)).toEqual([
      'Maintainer share of ms goes to a.eth.',
    ])
  })

  it('adds no extra text for a result without payees', async () => {
    const result = await toToolResult(async () => ({ status: 'attested', payees: [] }))
    expect(result.content).toHaveLength(1)
  })
})
