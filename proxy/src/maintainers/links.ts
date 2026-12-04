import { parse as parseYaml } from 'yaml'
import { NPM_UPSTREAM_TIMEOUT_MS } from '../proxy.js'
import { EnsNameError, normalizeEnsName } from './ens.js'

export type FoundLink = { ens: string; source: 'npm' | 'repo' }

export type LinkDeps = { fetchFn: typeof fetch; origin: string; registryUrl: string }

export class LinkReadError extends Error {}

const GITHUB_SLUG = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/
const GITHUB_URL = /^(?:git\+)?(?:https?|git|ssh):\/\/(?:git@)?github\.com\/(.+)$/
const GITHUB_SCP = /^git@github\.com:(.+)$/

type Reply = { status: number; text: string }

async function read(url: string, fetchFn: typeof fetch): Promise<Reply> {
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(NPM_UPSTREAM_TIMEOUT_MS) })
    const text = await res.text()
    return { status: res.status, text }
  } catch (err) {
    throw new LinkReadError(`cannot read ${url}: ${String(err)}`)
  }
}

function checked(url: string, reply: Reply): string | null {
  if (reply.status === 404) return null
  if (reply.status < 200 || reply.status >= 300) {
    throw new LinkReadError(`cannot read ${url}: status ${reply.status}`)
  }
  return reply.text
}

function ensFromUrl(raw: unknown, origin: string): string | null {
  if (typeof raw !== 'string') return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.origin !== origin) return null
  const m = /^\/maintainer\/([^/]+)\/?$/.exec(url.pathname)
  if (!m?.[1]) return null
  try {
    return normalizeEnsName(decodeURIComponent(m[1]))
  } catch (err) {
    if (err instanceof EnsNameError || err instanceof URIError) return null
    throw err
  }
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value]
}

function fundingUrls(funding: unknown): unknown[] {
  return asList(funding).map((f) =>
    f !== null && typeof f === 'object' ? (f as { url?: unknown }).url : f,
  )
}

function githubSlug(repository: unknown): string | null {
  const raw =
    repository !== null && typeof repository === 'object'
      ? (repository as { url?: unknown }).url
      : repository
  if (typeof raw !== 'string') return null
  const spec = raw.startsWith('github:') ? raw.slice('github:'.length) : raw
  const path = GITHUB_URL.exec(spec)?.[1] ?? GITHUB_SCP.exec(spec)?.[1] ?? spec
  if (path === spec && /^[a-z+]+:/i.test(spec)) return null
  const m = GITHUB_SLUG.exec(path)
  return m ? `${m[1]}/${m[2]}` : null
}

async function latestManifest(
  pkg: string,
  deps: LinkDeps,
): Promise<Record<string, unknown> | null> {
  const url = `${deps.registryUrl}/${pkg.replace('/', '%2f')}`
  const body = checked(url, await read(url, deps.fetchFn))
  if (body === null) return null
  let doc: { 'dist-tags'?: { latest?: string }; versions?: Record<string, unknown> }
  try {
    doc = JSON.parse(body)
  } catch (err) {
    throw new LinkReadError(`invalid packument from ${url}: ${String(err)}`)
  }
  const latest = doc['dist-tags']?.latest
  const manifest = latest ? doc.versions?.[latest] : undefined
  return manifest !== null && typeof manifest === 'object'
    ? (manifest as Record<string, unknown>)
    : null
}

function customUrls(yml: string): unknown[] {
  try {
    const doc: unknown = parseYaml(yml)
    if (doc === null || typeof doc !== 'object') return []
    const custom = (doc as { custom?: unknown }).custom
    return custom === undefined || custom === null ? [] : asList(custom)
  } catch {
    return []
  }
}

async function repoLinks(slug: string, deps: LinkDeps): Promise<string[]> {
  const url = `https://raw.githubusercontent.com/${slug}/HEAD/.github/FUNDING.yml`
  const body = checked(url, await read(url, deps.fetchFn))
  if (body === null) return []
  return names(customUrls(body), deps.origin)
}

function names(urls: unknown[], origin: string): string[] {
  const out: string[] = []
  for (const u of urls) {
    const ens = ensFromUrl(u, origin)
    if (ens) out.push(ens)
  }
  return out
}

/**
 * Finds the ENS names a package links to from its npm `funding` field and from
 * `.github/FUNDING.yml` of its GitHub repository. Names come only from those
 * fetched documents. Returns `[]` for a clear "no link"; throws `LinkReadError`
 * on any network error or non-404 failure status.
 */
export async function findMaintainerLinks(pkg: string, deps: LinkDeps): Promise<FoundLink[]> {
  const manifest = await latestManifest(pkg, deps)
  if (!manifest) return []
  const found: FoundLink[] = names(fundingUrls(manifest.funding ?? []), deps.origin).map((ens) => ({
    ens,
    source: 'npm' as const,
  }))
  const slug = githubSlug(manifest.repository)
  if (slug) {
    for (const ens of await repoLinks(slug, deps)) found.push({ ens, source: 'repo' })
  }
  const seen = new Set<string>()
  return found.filter((l) => !seen.has(l.ens) && seen.add(l.ens))
}
