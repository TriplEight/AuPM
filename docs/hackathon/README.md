# ETHGlobal Agentic Markets: what I built

Event: ETHGlobal Agentic Markets, Continuity Track. Hacking window: 2026-12-03 12:00 ET to
2026-12-06 12:00 ET.

## Goal

AuPM pays a share of each donation for a reviewed npm package to the people who did the
work. The maintainer share is 25%. Before this work, maintainer user type was not onboarded and
their share went to the treasury.

The goal: a maintainer adds one funding link that names their ENS name. From then on, AuPM pays
the maintainer share of that package to that ENS identity. The payout address comes from the
ENS name. The maintainer can then swap the USDC into the asset that their ENS name prefers,
through the Uniswap API.

## What existed before the hacking window

There are two markers in the git history:

| Marker | Commit | What it marks |
|---|---|---|
| `hackathon-baseline` | `67922832dfc1` | AuPM before any maintainer-payout work |
| `hackathon-start` | `eece05dde597` | The end of the preparation sprint (merge of #173) |

1. **The AuPM project.** Everything up to `hackathon-baseline`: the npm registry overlay, the
   x402 donations on Algorand, the review records, the ledger and the PaymentRouter contract.
2. **The preparation sprint (2026-12-02 and 2026-12-03, before 12:00 ET).** The work in
   `hackathon-baseline..hackathon-start`. It made the maintainer share payable to ENS
   identities: Tasks 1 to 10 below. The commits of #171 to #173 were written before
   12:00 ET, and their merges are at 12:08 and 12:09 ET.

| Task | What it does | PR |
|---|---|---|
| 1 | The ledger pays the maintainer share to onboarded maintainers (equal split, remainder to treasury) | #164 |
| 2 | Reads the Algorand payout address of an ENS name (coin type 283) | #163 |
| 3 | Finds funding links in npm `funding` and in `.github/FUNDING.yml` of the linked GitHub repository | #165 |
| 4, 5 | Maintainer sync per package and each night, `POST /api/v1/maintainers/sync`, `aupm maintainer check`, public texts | #166 |
| 6 | Support for the TestNet demo: the scope of an unread TestNet review starts with `unread` | #169 |
| 7 | Read-only `credit-plan` command for the operator | #168 |
| 8 | `GET /api/v1/earnings/ens/<name>`: earnings by ENS name | #171 |
| 9 | `maintainers` on the status answer, `payees` on attestation answers | #172 |
| 10 | MCP and CLI output name who receives the maintainer share | #173 |

Releases in the sprint: server image `v0.2.20` and `v0.2.21` (#167, #170).

## What I built in the hacking window

All work in `hackathon-start..main`:

| Work | What it does | PR |
|---|---|---|
| TestNet run | A funding link on the demo package, the coin type 283 record on `getaupm.eth`, a review, a 0.01 USDC donation through x402, and a maintainer accrual of 2,500 µUSDC for `getaupm.eth` | - |
| Server release | Image `v0.2.22` with Tasks 8 to 10 (earnings, payee names), on TestNet and MainNet | #174 |
| ENS records | ENSIP-26 records `agent-context` and `agent-endpoint[web]` on `aupm.eth` (Sepolia): an agent finds the service by its ENS name | - |
| Cash-out | `aupm maintainer cashout`: reads the ENSIP-31 payment preference of the ENS name, quotes and swaps through the Uniswap Trading API (approve and swap, no Permit2). A live Sepolia swap of 1 USDC to ETH | #175 |
| Release | `aupm-cli` and `aupm-mcp` 0.7.0 on npm | #176 |
| Final review | Code review and a security checklist, then fixes: the maintainer link page, checks on each transaction before the cash-out signs it, the wallet balance as the default amount, a stale payee removed when the ENS record changes, network timeouts, and the `credit-plan` gates | #177 and later |

## What runs where

- Algorand TestNet: donations in USDC through x402 (GoPlausible facilitator), the ledger, and
  the maintainer accrual.
- Ethereum Sepolia: ENS names `aupm.eth` (ENSIP-26 records) and `getaupm.eth` (coin type 283
  address, ENSIP-31 payment preference), and the Uniswap cash-out swap.

