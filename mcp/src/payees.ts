// mcp/src/payees.ts
//
// Reviewed packages whose maintainer share goes to onboarded maintainers. The server sends
// the ENS names. An older server sends nothing; that reads as no payees.

export type Payee = { pkg: string; maintainers: string[] }

/** Longest list of payee lines that a summary prints before it counts the rest. */
export const MAX_PAYEE_LINES = 5

function isPayee(value: unknown): value is Payee {
  if (typeof value !== 'object' || value === null) return false
  const { pkg, maintainers } = value as Record<string, unknown>
  return (
    typeof pkg === 'string' &&
    Array.isArray(maintainers) &&
    maintainers.length > 0 &&
    maintainers.every((name) => typeof name === 'string' && name !== '')
  )
}

/** Reads a server `payees` field. A field that is not a list of valid entries gives `[]`. */
export function parsePayees(value: unknown): Payee[] {
  if (!Array.isArray(value) || !value.every(isPayee)) return []
  return value.map(({ pkg, maintainers }) => ({ pkg, maintainers: [...maintainers] }))
}

/** Reads a server `maintainers` field. A field that is not a list of strings gives `[]`. */
export function parseMaintainers(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((name) => typeof name === 'string')) return []
  return [...value]
}

/** One line per payee entry, at most `MAX_PAYEE_LINES`, then one line for the rest. */
export function payeeLines(payees: Payee[]): string[] {
  const lines = payees
    .slice(0, MAX_PAYEE_LINES)
    .map(({ pkg, maintainers }) => `Maintainer share of ${pkg} goes to ${maintainers.join(', ')}.`)
  const rest = payees.length - MAX_PAYEE_LINES
  if (rest > 0) {
    lines.push(`… and ${rest} more reviewed packages with an onboarded maintainer.`)
  }
  return lines
}
