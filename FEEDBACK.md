# Feedback

Feedback on the Uniswap Trading API from building `aupm maintainer cashout`
([cli/src/cashout/uniswap.ts](cli/src/cashout/uniswap.ts), [cli/src/cashout.ts](cli/src/cashout.ts)).
We tested on Ethereum Sepolia: one dry run, then one swap of 1 test USDC to native ETH
(approval, then swap, both confirmed).

## What worked

- The production endpoints serve Sepolia and Base Sepolia. We needed no sandbox and no other
  base URL.
- `check_approval`, `quote` and `swap` fit a small client with one `post` helper.
- Error bodies carry `errorCode` and `detail`. We show both and never the request headers.
- The `x-permit2-disabled: true` header gives a plain approve-then-swap flow. A CLI with a local
  key then needs no EIP-712 signature step.
- A quote for USDC to the zero address (native ETH) on Sepolia came back as `CLASSIC` on the
  first try.

## What was hard

- Permit2 is the default, and the `/swap` reference lists `signature` and `permitData` as
  optional. Our first version sent only `quote`. In the default flow, that would have failed
  at swap time. We found the `x-permit2-disabled` header only in the header table of the
  reference pages, not in the integration guide.
- With `x-permit2-disabled: true`, the approval and the swap go to a router address that is not
  in the Universal Router table on the supported-chains page. On Sepolia it was
  `0x02e5be68d46dac0b524905bff209cf47ee6db2a9`. The docs name a "Proxy Universal Router" but
  list no address, so we could not check the spender before the first approval.

## Docs gaps

- The integration guide has no example of the no-Permit2 flow: which headers to send on which
  calls, and that the same headers must stay the same across `check_approval`, `quote` and
  `swap`.
- The supported-chains page gives no Proxy Universal Router addresses per chain.

## Requests

- Add the Proxy Universal Router address of each chain to the supported-chains page.
- Add a short no-Permit2 example (curl or TypeScript) to the integration guide.
