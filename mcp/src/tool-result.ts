// mcp/src/tool-result.ts
import { ConfigError } from './config.js'
import { parsePayees, payeeLines } from './payees.js'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true }

/** Runs a tool handler. A malformed donation setting becomes an error result, not a crash. */
export async function toToolResult(run: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const value = await run()
    const payees = parsePayees((value as { payees?: unknown } | null)?.payees)
    const lines = payeeLines(payees).map((text) => ({ type: 'text' as const, text }))
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }, ...lines] }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
}
