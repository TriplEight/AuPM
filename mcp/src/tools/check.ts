// mcp/src/tools/check.ts
import { parseMaintainers } from '../payees.js'
import { proxyUrl } from '../proxy-url.js'
export type AuditStatusResult = {
  pkg: string
  version: string
  status: string
  auditor_addr: string | null
  anchor_txid: string | null
  ts: number | null
  /** ENS names of the onboarded maintainers. `[]` when the server sends none. */
  maintainers: string[]
}

export const checkTool = {
  name: 'check_audit_status',
  description:
    'Check the audit status of an npm package version via the AuPM proxy. ' +
    'Returns status (UNREVIEWED/COMMUNITY_REVIEWED/PEER_REVIEWED), auditor address, and attestation txid. ' +
    'Also returns the ENS names that receive the maintainer share of the package. ' +
    'Free — no payment required.',
  async handler({ pkg, version }: { pkg: string; version: string }): Promise<AuditStatusResult> {
    const encodedPkg = pkg.startsWith('@') ? pkg.replace('@', '%40') : encodeURIComponent(pkg)
    const url = `${proxyUrl()}/api/v1/status/${encodedPkg}/${version}`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Status check failed: ${res.status} ${await res.text()}`)
    const body = (await res.json()) as AuditStatusResult
    return { ...body, maintainers: parseMaintainers(body.maintainers) }
  },
}
