// cli/src/cashout/uniswap.test.ts
import { describe, expect, it, vi } from 'vitest'
import { UniswapApiError, uniswapClient } from './uniswap.js'

const KEY = 'test-api-key-123'

function stubFetch(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }))
}

describe('uniswapClient', () => {
  it('sends the key, the router version and the no-Permit2 header on every call', async () => {
    const fetchFn = stubFetch(200, { routing: 'CLASSIC', quote: {} })
    const client = uniswapClient({ apiKey: KEY, fetchFn })
    await client.quote({
      amount: '1',
      tokenInChainId: 1,
      tokenOutChainId: 1,
      tokenIn: '0x2',
      tokenOut: '0x0',
      swapper: '0x1',
      slippageTolerance: 0.5,
    })
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(url).toBe('https://trade-api.gateway.uniswap.org/v1/quote')
    expect(headers['x-api-key']).toBe(KEY)
    expect(headers['x-universal-router-version']).toBe('2.0')
    expect(headers['x-permit2-disabled']).toBe('true')
    expect(JSON.parse(headers['x-agent-info'] ?? '{}')).toEqual({
      decision_origin: 'human_mediated',
      integration_name: 'aupm-cli',
    })
  })

  it('sends only the quote object to /swap', async () => {
    const fetchFn = stubFetch(200, { swap: { to: '0x3', data: '0x' } })
    const client = uniswapClient({ apiKey: KEY, fetchFn })
    await client.swap({ routing: 'CLASSIC', quote: { quoteId: 'q1' } })
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ quote: { quoteId: 'q1' } })
  })

  it('throws UniswapApiError with the error code and never the key', async () => {
    const fetchFn = stubFetch(401, { errorCode: 'Unauthorized', detail: 'bad key' })
    const client = uniswapClient({ apiKey: KEY, fetchFn })
    const err = await client
      .quote({
        amount: '1',
        tokenInChainId: 1,
        tokenOutChainId: 1,
        tokenIn: '0x2',
        tokenOut: '0x0',
        swapper: '0x1',
        slippageTolerance: 0.5,
      })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(UniswapApiError)
    expect((err as UniswapApiError).errorCode).toBe('Unauthorized')
    expect(String((err as Error).message)).not.toContain(KEY)
  })
})
