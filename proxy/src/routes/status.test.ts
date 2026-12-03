import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'

process.env.SQLITE_PATH = path.join(os.tmpdir(), `aupm-status-routes-test-${randomUUID()}.db`)

const { default: db } = await import('../db.js')
const { setStatus } = await import('../status.js')
const { revokeMaintainer, upsertMaintainer } = await import('../claims/ledger.js')
const { default: router } = await import('./status.js')

beforeEach(() => {
  db.exec('DELETE FROM audit_status')
  db.exec('DELETE FROM maintainers')
})

async function statusOf(url: string) {
  const res = await router.request(url)
  return (await res.json()) as { status: string; maintainers: string[] }
}

describe('status answer maintainers', () => {
  test('lists the active maintainers, sorted', async () => {
    setStatus('ms', '2.1.3', 'COMMUNITY_REVIEWED', null, null)
    upsertMaintainer('ms', 'ens:zed.eth', 'npm', 1)
    upsertMaintainer('ms', 'ens:abe.eth', 'repo', 1)
    expect((await statusOf('/ms/2.1.3')).maintainers).toEqual(['abe.eth', 'zed.eth'])
  })

  test('does not list a revoked maintainer', async () => {
    upsertMaintainer('ms', 'ens:abe.eth', 'npm', 1)
    upsertMaintainer('ms', 'ens:zed.eth', 'npm', 1)
    revokeMaintainer('ms', 'ens:zed.eth', 2)
    expect((await statusOf('/ms/2.1.3')).maintainers).toEqual(['abe.eth'])
  })

  test('answers an empty list when the package has none', async () => {
    const body = await statusOf('/ms/2.1.3')
    expect(body.status).toBe('UNREVIEWED')
    expect(body.maintainers).toEqual([])
  })

  test('scoped packages carry maintainers too', async () => {
    upsertMaintainer('@s/pkg', 'ens:abe.eth', 'npm', 1)
    expect((await statusOf('/@s/pkg/1.0.0')).maintainers).toEqual(['abe.eth'])
  })
})
