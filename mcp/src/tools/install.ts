// mcp/src/tools/install.ts
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DONATION_SETTING_TEXT, resolveDonate, resolveMultiplier } from '../config.js'
import {
  DonationFailure,
  type DonationFailureReport,
  type DonationFetchResult,
  type DonationReceipt,
  donationReceipt,
  EXPLORER_NETWORK,
  fetchWithDonation,
  IS_TESTNET,
  USDC_ASSET_ID,
} from '../donor.js'
import { type Payee, parseMaintainers } from '../payees.js'
import { proxyUrl } from '../proxy-url.js'

export type InstallOutcome =
  | {
      status: 'free' | 'paid'
      pkg: string
      version: string
      tarballPath: string
      txid: string | null
      /** The package and the ENS names of its onboarded maintainers, or `[]`. */
      payees?: Payee[]
      loraUrl: string | null
      /** Base price, multiplier and total of the donation. Set on a paid install. */
      receipt?: DonationReceipt
      /** Set when a donation was asked for and failed. The tarball is then the free one. */
      donationFailure?: DonationFailureReport
    }
  | {
      status: 'donation_required'
      pkg: string
      version: string
      priceMicro: number
      resourceUrl: string
      asset: string
      /** Base price, multiplier and the total that the donation would cost. */
      receipt?: DonationReceipt
      /** Set when a donation was asked for and failed. */
      donationFailure?: DonationFailureReport
    }

export type InstallResult = InstallOutcome

/** Looks up who receives the maintainer share. A failed lookup gives `[]`; the install stands. */
export async function payeesFor(pkg: string, version: string): Promise<Payee[]> {
  const encodedPkg = pkg.startsWith('@') ? pkg.replace('@', '%40') : encodeURIComponent(pkg)
  try {
    const res = await fetch(`${proxyUrl()}/api/v1/status/${encodedPkg}/${version}`)
    if (!res.ok) return []
    const body = (await res.json()) as { maintainers?: unknown }
    const maintainers = parseMaintainers(body.maintainers)
    return maintainers.length > 0 ? [{ pkg, maintainers }] : []
  } catch {
    return []
  }
}

export const installTool = {
  name: 'install_audited_package',
  description:
    'Install an npm package via AuPM. If COMMUNITY_REVIEWED or higher, this route returns ' +
    `402. Opt in to donate in USDC on Algorand ${IS_TESTNET ? 'TestNet' : 'MainNet'} (asset ${USDC_ASSET_ID}) as a ` +
    'plain asset transfer to the merchant payTo address. Without a donation opt-in, a 402 is reported ' +
    "back as status: 'donation_required' with the price and resource URL, and nothing is " +
    'signed. Returns tarball path and settlement txid on a paid or free install. ' +
    'A paid install carries receipt: { baseMicro, multiplier, totalMicro }. ' +
    'The result also carries payees: { pkg, maintainers } with the ENS names that receive ' +
    'the maintainer share, or []. ' +
    'When a donation was asked for and failed, the tarball is the free one and the result ' +
    'carries donationFailure: { code, reason }. Nothing was paid. ' +
    DONATION_SETTING_TEXT,

  async handler({
    pkg,
    version,
    allowDonation,
  }: {
    pkg: string
    version: string
    allowDonation?: boolean
  }): Promise<InstallResult> {
    const basePkg = pkg.split('/').pop() ?? pkg
    const tarballName = `${basePkg}-${version}.tgz`
    const pkgPath = pkg.startsWith('@') ? pkg.replace('@', '%40').replace('/', '%2F') : pkg
    const url = `${proxyUrl()}/${pkgPath}/-/${tarballName}`

    const donate = resolveDonate(allowDonation).value
    const multiplier = resolveMultiplier()
    let failure: DonationFailureReport | undefined
    let result: DonationFetchResult
    try {
      result = await fetchWithDonation(url, undefined, donate, 1, multiplier.tenths)
    } catch (error) {
      if (!donate || !(error instanceof DonationFailure)) throw error
      // The paid attempt failed. The free request below sends X-AuPM-Donate: 0 and cannot pay.
      failure = error.report()
      result = await fetchWithDonation(url, undefined, false)
    }
    const withFailure = <T extends InstallOutcome>(outcome: T): T =>
      failure ? { ...outcome, donationFailure: failure } : outcome

    if (result.kind === 'donation_required') {
      return withFailure({
        status: 'donation_required',
        pkg,
        version,
        priceMicro: result.requirement.priceMicro,
        resourceUrl: result.requirement.resourceUrl,
        asset: result.requirement.asset,
        receipt: donationReceipt(multiplier, result.requirement.priceMicro),
      })
    }

    const res = result.response
    if (!res.ok) {
      throw new Error(`Install failed: ${res.status}`)
    }

    const txid = result.settlement?.txid ?? null

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aupm-'))
    const tarballPath = path.join(tmpDir, tarballName)
    fs.writeFileSync(tarballPath, Buffer.from(await res.arrayBuffer()))

    return withFailure({
      pkg,
      version,
      status: txid ? 'paid' : 'free',
      tarballPath,
      txid,
      payees: txid ? await payeesFor(pkg, version) : [],
      loraUrl: txid ? `https://lora.algokit.io/${EXPLORER_NETWORK}/transaction/${txid}` : null,
      ...(result.settlement
        ? { receipt: donationReceipt(multiplier, result.settlement.amountMicro) }
        : {}),
    })
  },
}
