# Spec: maintainer payouts by ENS name

This is the spec that directed the hackathon work. Features 1 to 6 are the preparation sprint
before the hacking window. Features 7 and 8 and the review fixes are the work in the hacking
window.

## Goal

A maintainer adds one funding link that names their ENS name. From then on, AuPM pays the
maintainer share of each reviewed version of that package to that ENS name, not to the
treasury. The maintainer can then swap the USDC into the asset that their ENS name prefers.

## Rules for all features

- Money is integer micro-USDC. Never a float.
- The rows of one paid request sum to the price exactly.
- Public texts show the one split 40/10/25/20/5. The maintainer share goes to the onboarded
  maintainers of the package, else to the treasury.
- Every network read (npm, GitHub, ENS, Algorand) fails closed. A read error never adds,
  changes or revokes a maintainer or a payout address. The next sync tries again.
- No answer, log or error shows a payout address, an RPC URL, an API key or a recovery phrase.

## Decisions

| Question | Decision |
|---|---|
| Where is the link? | The `funding` field of the latest npm version, or a `custom:` entry in `.github/FUNDING.yml` of the GitHub repository that the package names |
| What is the proof of ownership? | Write access to the npm package or to the repository. No record on the ENS side is needed |
| Several maintainers? | An equal split; the remainder goes to the treasury |
| Payout address? | The Algorand address of the ENS name (coin type 283). It is not needed to onboard. A share without an address stays in the ledger |
| When does AuPM look? | Each night, when a review is recorded, and when a maintainer asks for a check |

## Feature 1: the maintainer share goes to maintainers

The ledger pays the maintainer share of a paid request to the active maintainers of that
package. With no maintainer, the share goes to the treasury, as before. A maintainer balance
without a payout address stays unpaid and does not block other payees.

Acceptance: one maintainer gets 250 of 1,000; two get 125 each; three get 83 each and the
treasury gets 1; every split sums to the price; a revoked maintainer gets nothing from a later
payment.

## Feature 2: the payout address comes from ENS

AuPM reads the Algorand address of an ENS name from the coin type 283 record, through the
ENSv2 universal resolver. A missing or malformed record gives no address.

Acceptance: the record of a real Sepolia name decodes to the expected Algorand address.

## Feature 3: AuPM finds the funding links

AuPM reads the npm `funding` field and the `FUNDING.yml` of the linked GitHub repository, and
takes the ENS names from links to its own maintainer URL. The name always comes from those
files. A package that names another person's repository can only pay that repository's
maintainer, never the publisher.

Acceptance: all common forms of `funding`, `repository` and `custom` give the same name; a 404
means "no link"; any other failure is an error and revokes nothing.

## Feature 4: the sync

For one package, the sync reads every input first, then writes in one transaction: it adds new
maintainers, revokes those whose link is gone, and sets a payout address only after that
address passes the USDC opt-in check. The sync runs each night before the payouts, after a
review is recorded, and on request (`aupm maintainer check <package>`, rate limited).

Acceptance: a removed link stops new accruals; a changed address follows only after the opt-in
check; a read error changes nothing.

## Feature 5: earnings and payees are visible

- `GET /api/v1/earnings/ens/<name>` shows the earnings of an ENS name, never an address.
- The status answer names the maintainers of a package. The attestation answers name the
  maintainers of each reviewed package (`payees`), outside the signed envelope.
- The MCP tools and the CLI print who receives the maintainer share.

Acceptance: no answer holds an address; the signed bytes do not change; an older server gives
no error in a newer client.

## Feature 6: operator credit plan

A read-only command prints the payout batch that the nightly job would send next.

## Feature 7: AuPM is discoverable by ENS name

`aupm.eth` has ENSIP-26 records: `agent-context` (what the service does) and
`agent-endpoint[web]` (where it is). A TestNet name points at TestNet endpoints.

Acceptance: an ENS text lookup of both keys returns the set values.

## Feature 8: cash-out by ENS payment preference

`aupm maintainer cashout <name>` swaps USDC that the maintainer holds on an EVM chain into the
asset that the ENS name prefers (ENSIP-31), through the Uniswap Trading API. The move of USDC
from Algorand to the EVM chain is the maintainer's step.

- The CLI picks the first preferred chain that it supports, and the ENS address on that chain.
- The default amount is the USDC balance of that address.
- Without `--execute`, it prints the quote and stops.
- With `--execute`, it signs only when the key address is the ENS address. It approves exactly
  the swap amount, and it checks the swap transaction before it signs.

Acceptance: a dry run and a real swap on Sepolia; a key for another address signs nothing; an
unexpected swap transaction from the API is refused.

## Review fixes

After the features, a code review and a security checklist ran on the whole change. The fixes:
the maintainer link page, the cash-out transaction checks, the balance as the default amount,
the removal of a stale payout address when the ENS record changes, timeouts on link reads, a
guard for the server origin, and a credit plan that follows the nightly gates.
