// cli/src/cashout/uniswap.ts
//
// A small client for the Uniswap Trading API: check_approval, quote and swap.
export const UNISWAP_API_BASE = 'https://trade-api.gateway.uniswap.org/v1'

// Approve-then-swap without Permit2: the approval goes to the router and /swap needs no signed
// permit. The agent header is the attribution the API asks of agent-built integrations.
const AGENT_INFO = JSON.stringify({
  decision_origin: 'human_mediated',
  integration_name: 'aupm-cli',
})

/** A transaction request as the API returns it. Fields can be absent. */
export interface UniswapTx {
  to: `0x${string}`
  from?: `0x${string}`
  data: `0x${string}`
  value?: string
  chainId?: number
}

export interface QuoteRequest {
  amount: string
  tokenInChainId: number
  tokenOutChainId: number
  tokenIn: string
  tokenOut: string
  swapper: string
  slippageTolerance: number
}

export interface QuoteResponse {
  routing: string
  quote: { output?: { amount?: string } } & Record<string, unknown>
  [key: string]: unknown
}

/** A non-2xx answer from the API. The message never holds the API key. */
export class UniswapApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | undefined,
    readonly detail: string | undefined,
  ) {
    super(
      `Uniswap API answered ${status}` +
        `${errorCode ? ` (${errorCode})` : ''}${detail ? `: ${detail}` : ''}`,
    )
    this.name = 'UniswapApiError'
  }
}

export interface UniswapClientOptions {
  apiKey: string
  fetchFn: typeof fetch
  baseUrl?: string
}

/** Builds a client. Each call sends the API key, the router version and the no-Permit2 header. */
export function uniswapClient({
  apiKey,
  fetchFn,
  baseUrl = UNISWAP_API_BASE,
}: UniswapClientOptions) {
  async function post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'x-universal-router-version': '2.0',
        'x-permit2-disabled': 'true',
        'x-agent-info': AGENT_INFO,
      },
      body: JSON.stringify(body),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const code = data.errorCode ?? data.error
      const detail = data.detail ?? data.message
      throw new UniswapApiError(
        res.status,
        typeof code === 'string' ? code : undefined,
        typeof detail === 'string' ? detail : undefined,
      )
    }
    return data as T
  }

  return {
    /** Returns the approval transaction, or null when the allowance is enough. */
    async checkApproval(req: {
      walletAddress: string
      token: string
      amount: string
      chainId: number
    }): Promise<UniswapTx | null> {
      const out = await post<{ approval?: UniswapTx | null }>('/check_approval', req)
      return out.approval ?? null
    },
    /** Requests an EXACT_INPUT quote. */
    quote(req: QuoteRequest): Promise<QuoteResponse> {
      return post<QuoteResponse>('/quote', { type: 'EXACT_INPUT', ...req })
    },
    /** Turns a quote into a swap transaction. */
    async swap(quote: QuoteResponse): Promise<UniswapTx> {
      const out = await post<{ swap: UniswapTx }>('/swap', { quote: quote.quote })
      return out.swap
    },
  }
}

export type UniswapClient = ReturnType<typeof uniswapClient>
