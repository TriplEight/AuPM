import algosdk from 'algosdk'
import { createRateLimiter } from '../attest/ratelimit.js'
import { buildAlgodPayoutChecker } from '../claims/credit.js'
import { assertValidIssuerUrl, ISSUER, USDC_ASA_ID } from '../config.js'
import { NPM_REGISTRY } from '../proxy.js'
import { viemEnsReader } from './ens.js'
import { findMaintainerLinks } from './links.js'
import type { MaintainerRoutesOptions } from './routes.js'
import type { SyncDeps } from './sync.js'

const DEFAULT_ALGOD_SERVER = 'https://mainnet-api.algonode.cloud'
const SYNC_WINDOW_MS = 60 * 60 * 1000
const SYNC_MAX_PER_WINDOW = 30

/**
 * Builds the maintainer sync dependencies, or returns null (after one log line) when
 * ENS_CHAIN or ENS_RPC_URL is not set, or the issuer origin is not valid.
 */
export function buildSyncDeps(env: NodeJS.ProcessEnv): SyncDeps | null {
  if (!env.ENS_CHAIN || !env.ENS_RPC_URL) {
    console.log(
      'aupm-maintainers: maintainer sync off (ENS_CHAIN and ENS_RPC_URL are not both set)',
    )
    return null
  }
  try {
    assertValidIssuerUrl(ISSUER)
  } catch (err) {
    console.log(`aupm-maintainers: maintainer sync off (${(err as Error).message})`)
    return null
  }
  const algod = new algosdk.Algodv2(
    env.ALGOD_TOKEN ?? '',
    env.ALGOD_SERVER ?? DEFAULT_ALGOD_SERVER,
    Number(env.ALGOD_PORT ?? 443),
  )
  return {
    findLinks: (pkg) =>
      findMaintainerLinks(pkg, { fetchFn: fetch, origin: ISSUER, registryUrl: NPM_REGISTRY }),
    ens: viemEnsReader(env),
    chain: { checkPayoutAddress: buildAlgodPayoutChecker(algod, BigInt(USDC_ASA_ID)) },
  }
}

/**
 * Like `buildSyncDeps`, but a build error (for example an unknown ENS_CHAIN) logs one
 * line and gives null, so the caller keeps running without the sync.
 */
export function tryBuildSyncDeps(env: NodeJS.ProcessEnv): SyncDeps | null {
  try {
    return buildSyncDeps(env)
  } catch (err) {
    console.log(`aupm-maintainers: maintainer sync off (${(err as Error).message})`)
    return null
  }
}

/** Builds the maintainer route options, or null when the sync dependencies are off. */
export function buildMaintainerRoutes(env: NodeJS.ProcessEnv): MaintainerRoutesOptions | null {
  const deps = buildSyncDeps(env)
  if (!deps) return null
  return {
    rateLimiter: createRateLimiter({ windowMs: SYNC_WINDOW_MS, max: SYNC_MAX_PER_WINDOW }),
    deps,
  }
}
