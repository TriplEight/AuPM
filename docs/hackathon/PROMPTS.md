# Prompts

Each task went to a software factory as one prompt. The order is the order of the work.

## Rules in every prompt

> Write the failing tests first, then the code.
>
> Money is integer micro-USDC, never a float. Every network read fails closed: a read error
> never creates, changes or removes a row.
>
> No reply, log or error shows a secret, a payout address, an RPC URL, an API key or a
> recovery phrase.
>
> Keep functions short and simple. No comments that repeat the code.
>
> Before you report, run the type check, the tests, the linter, the pre-commit hooks and the
> invariant guard.

## Preparation sprint (before the hacking window)

### Read the maintainer payout address from ENS (#163)

> Read the Algorand payout address of an ENS name. Normalize the name first; an invalid name
> is an error. Read the coin type 283 address record through the ENS universal resolver, with
> the chain and the RPC URL from the environment. The record holds the 32-byte public key:
> turn it into an Algorand address. No record gives no address. A record of the wrong length,
> or not hex, gives no address and one log line. A reader failure is an error whose message
> never holds the RPC URL. Pin an exact viem version that resolves through ENSv2.

### Pay the maintainer share to onboarded maintainers (#164)

> Pay the maintainer share (250 of each 1,000) to the onboarded maintainers of a package, not
> to the treasury. Several maintainers split it equally; the remainder goes to the treasury.
> The rows of one paid request must still sum to the price. Add a maintainers table with the
> onboarding and revoke times. A maintainer balance without a payout address stays unpaid and
> does not block other payees. Payments from before this change keep the old split.

### Find maintainer funding links in npm and GitHub (#165)

> Find the maintainer funding links of an npm package. A link is
> `<AuPM origin>/maintainer/<ens-name>`. Read the `funding` field of the latest npm version,
> and the `custom` entries of `.github/FUNDING.yml` in the GitHub repository that the package
> names. The ENS name must come from these files, never from the caller: a package that names
> another person's repository can only name that repository's maintainer. Nothing is revoked
> on a read error.

### Sync maintainers from funding links and pay them nightly (#166)

> Connect the pieces. For one package: read the links, the ENS address of each maintainer,
> and the USDC opt-in of each new address. Then, in one transaction, add new maintainers,
> revoke those whose link is gone, and set the payout addresses that passed the opt-in check.
> Expose it as a rate-limited sync route and a route that lists the maintainers of a package,
> never with an address. Add `aupm maintainer check <package>`. Run the sync after a review is
> recorded and each night before the payouts. Update the public texts about the split.

### Add a read-only credit plan command (#168)

> Add an operator command that prints the payout batch that the nightly job would send next:
> the payouts, the unmapped and held payees, and the totals. It writes nothing, signs nothing
> and needs no key.

### Add a public earnings route by ENS name (#171)

> Add a free route that shows the earnings of one ENS name, in the same fields as the GitHub
> earnings route. Normalize the name, do not resolve it, and never return an address.

### Show the maintainer ENS names on status and attest answers (#172)

> Add the ENS names of the active maintainers to the status answer, and a `payees` list to
> the attestation answers. `payees` stays outside the signed envelope: prove that the signed
> bytes do not change. Do not change any 402 answer.

### Show who receives the maintainer share in MCP and CLI output (#173)

> Show the maintainer ENS names in the MCP tools and the CLI output: one line per package, at
> most five, then one line for the rest. An older server without these fields prints no line
> and raises no error.

## Hacking window

### Add aupm maintainer cashout with the Uniswap API (#175)

> Add `aupm maintainer cashout <ens-name>`. Read the ENSIP-31 payment preference of the name
> and pick the first supported chain whose asset is not USDC. Read the EVM address of the name
> for that chain. Quote the swap of USDC into that asset with the Uniswap Trading API, without
> Permit2, and refuse UniswapX routing. Without `--execute`, print the quote and stop. With
> `--execute`, sign only when the key address is the ENS address.

### Serve the maintainer link page (#177)

> The funding link of a maintainer opens a 404 today. Serve a small static page at that URL:
> the ENS name, what the maintainer receives, a link to the earnings, and how to onboard.
> No address, no script, no RPC call.

### Make credit-plan apply the nightly credit gates (#178)

> The credit plan ignores the checks of the nightly job: a pending batch, an exhausted payout
> cap, and the payTo rekey. Share these checks between the job and the plan, so that the plan
> shows what the job will really do. Also fix `record-review` when `--network` comes before
> the txid.

### Harden maintainer cashout: balance default, SwapProxy checks (#179)

> Never sign a transaction from the API without a check. Build the approval yourself, for
> exactly the swap amount. Before you sign the swap, decode it and check the target contract,
> the value, the chain, the router, the token and the amount. Take the default amount from the
> wallet balance, not from the paid total. Print the output amount with its decimals. Use a
> public RPC when none is set. Every error says what to do next.

Follow-up after a check against the live Sepolia swap:

> The live swap went through the Uniswap SwapProxy, not straight to the Universal Router.
> Approve the SwapProxy, and decode the SwapProxy call to check the router, the token and the
> amount.

### Harden the maintainer sync (#180)

> Fix four defects. When an ENS name drops its Algorand address, or points it at an address
> that cannot receive USDC, stop paying the old address. Put a timeout on every link read.
> A bad server origin must turn the sync off, not revoke every maintainer. A bad ENS chain
> setting must not stop the nightly payouts. Show that each new test fails on the old code.
