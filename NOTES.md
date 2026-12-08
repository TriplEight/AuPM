# AuPM changelog

This file lists merged changes. The session log is not in this repository.

## 2026-12-08
- 0.7.2 release: `aupm-cli` and `aupm-mcp` 0.7.2; the deployed image is `v0.2.26`.
- #185 `feb4c60`: Sepolia ENS reads in the maintainer sync and in `aupm maintainer cashout` go to
  the Universal Resolver of the previous ENSv2 deployment, which still reads the names that the
  2026-12-07 redeploy dropped. Tag `v0.2.26`.
- #183 `eeda73d`: hackathon summary, spec and prompts in `docs/hackathon/`.

## 2026-12-05
- 0.7.1 release: `aupm-cli` and `aupm-mcp` 0.7.1; the deployed image is `v0.2.25`.
- #181 `7ab9f33`: `aupm maintainer cashout` uses an explicit public RPC per chain when
  `ENS_RPC_URL` or `AUPM_EVM_RPC_URL` is unset, with a 20 s timeout, so it no longer hangs.
- #180 `9f52c77`: the maintainer sync deletes the payout address when the ENS record is gone or
  names an address that cannot receive USDC; link reads time out; a bad issuer origin or
  `ENS_CHAIN` turns the sync off and leaves the nightly payouts running. Tag `v0.2.25`.
- #179 `5670b9e`: `aupm maintainer cashout` takes the wallet USDC balance as the default amount,
  approves exactly the amount, checks the swap transaction before it signs, and prints the
  output amount with its decimals.
- #178 `bfc0204`: `credit-plan` applies the gates of the nightly credit step. `record-review.mjs`
  accepts `--network` before the txid. Tag `v0.2.25`.
- #177 `0c74466`: `GET /maintainer/<name>` serves the maintainer link page. Tag `v0.2.25`.

## 2026-12-04
- #176: `aupm-cli` and `aupm-mcp` 0.7.0.
- #175 `ecfd5db`: `aupm maintainer cashout <ens-name>` reads the ENS payment preference and EVM
  address of a maintainer and swaps USDC on that chain through the Uniswap API. Dry run by default.
- #174 `833223e`: the deployed image is `v0.2.22`.

## 2026-12-03
- #173 `eece05d`: `check_audit_status`, the MCP attest and paid install results, `aupm install`
  and `aupm attest` show the ENS names that receive the maintainer share. Tag `v0.2.22`.
- #172 `a6ef0de`: the status answer has `maintainers`; attest answers have `payees`, outside the
  signed attestation. Tag `v0.2.22`.
- #171 `1c49b79`: `GET /api/v1/earnings/ens/:name` returns the earnings of one maintainer by ENS
  name, never an address. Tag `v0.2.22`.
- #170 `603d8d0`: the deployed image is `v0.2.21`.
- #169 `5bda0a6`: an unread TestNet review starts its scope with `unread`, so the server sees it.
  The server also refuses a `read: unread` scope off TestNet. Tag `v0.2.21`.
- #168 `56fa9b7`: `pnpm -C proxy credit-plan [--no-cap]` prints the next credit batch as JSON.
  It writes nothing. Tag `v0.2.21`.
- #167 `0af6403`: the deployed image is `v0.2.20`.
- #166 `e9322b6`: AuPM syncs the maintainers of each reviewed package from their funding links,
  each night and on `POST /api/v1/maintainers/sync`. `aupm maintainer check <package>` runs the
  sync. The routes and the nightly step run only when `ENS_CHAIN` and `ENS_RPC_URL` are set.
  Tag `v0.2.20`.
- #163 `03979c2`: `proxy/src/maintainers/ens.ts` reads the Algorand payout address (coin type
  283) of an ENS name through the ENSv2 universal resolver. New dependency `viem` 2.58.8.
- #164 `87c9570`: the maintainer share goes to the onboarded maintainers of a package, split
  equally, else to the treasury. New `maintainers` table.
- #165 `04be129`: `proxy/src/maintainers/links.ts` finds maintainer funding links in the npm
  `funding` field and in `.github/FUNDING.yml` of the GitHub repository.

## 2026-10-28
- #162: `pnpm -C proxy auditor rotate` replaces the review key of an auditor. The `auditor_keys`
  table keeps each key with its round range. `record-review` checks the anchor round.

## 2026-10-26
- #160 `6d5362e`: the nightly job compares the ledger with the PaymentRouter totals after the
  credit step and logs `ledger check OK` or `ledger check MISMATCH`. `down` also means a batch
  mismatch, a ledger excess, or a skipped inflow of the last 48 hours. Tag `v0.2.19`.
- #158 `189fb31`: the nightly credit step reads the payout cap of the PaymentRouter. It pays
  only the payees whose balance fits in the room of the cap period. The others wait in the
  ledger. Ops and treasury money is credited either way. Tag `v0.2.18`.
- #156 `b1c515e`: the nightly job sends one push to an Uptime Kuma Push monitor after each
  run (`AUPM_NIGHTLY_PUSH_URL`). `down` means a backlog alert, a failed run, or a missing app id
  or crediter key. Tag `v0.2.17`.

## 2026-10-25
- #152 `75cbbab`: the pool schema upgrade rebuilds each uncredited accrual of the previous split
  with the current split. The next batch credits the rebuilt rows. A payment that does not
  rebuild to its price stops the upgrade. Tag `v0.2.16`.

## 2026-10-24
- #143 `235b3a3`: the GitHub Action section of `docs/ONBOARDING.md` is shorter. The full
  procedure is in `aupm-action-demo`.
- #144 and #145 `e5dffc1`: the public texts show one split, 40/10/25/20/5. The shares of the
  contributor and the maintainer go to the treasury until these roles are onboarded. The
  PaymentRouter pays each payee in `credit()`. `aupm auditor claim` is removed.
  `aupm auditor balance` shows the held, matured unpaid, frozen and paid amounts. The earnings
  route returns these amounts and never a payout address. `/api/v1/contract` no longer returns
  `minClaim`.
- #147 `695c727`: stateful property tests for the push-payout PaymentRouter, on the emulator and
  optionally on LocalNet. The contract source does not change.
- #148 `d2d99d2`: `record-review` reads the review address from a new `auditors` table in the
  proxy ledger. `pnpm -C proxy auditor add` and `auditor list` manage the table. The review
  address can differ from the payout address.
- `cli-v0.6.0` at `d2d99d2`: `aupm-cli` and `aupm-mcp` 0.6.0 with the `balance` command.

## 2026-10-20
- #142 `5117241`: `aupm-cli` and `aupm-mcp` 0.5.0 ship the donor multiplier. The GitHub Action
  has a `multiplier` input from 0.1 to 100 with at most one fraction digit.
- #140 `ebf4571`: the base donation is $0.01 per reviewed package. A donor sets a multiplier
  from x0.1 ($0.001) to x100 in the header `X-AuPM-Multiplier`; the default is x1. A paid
  attestation signs the price in `predicate.donation`. CLI 0.4.5 stops paying after the next
  proxy deploy.

## 2026-10-16
- #133 `d6ca46e`: a new PaymentRouter with a pool per package version, a rolling hold and
  freeze state per share. `credit()` checks the fixed ops and treasury shares per batch and the
  pool shares on running totals. Its `executeRelease` moves no USDC. The nightly job keys
  batches by app id. The live contract does not change until the release.
- #134 `bf52ede`: the `setIdentity` builder names the `id:`, `bal:`, `pa:` and `pr:` boxes.
  The new contract rejected a call that named only `id:`.

## 2026-10-11
- #99 `e82bab7`: the trust-layer design is recorded. The target split
  becomes 40/10/25/20/5, with a pool per package version. The live contract still pays auditor
  30% and ops 70%.

## 2026-10-08
- #95 `ab9e9a7`: the README opens with the developer problem, a donation call to action and a
  free quick start without a wallet. Payment details move lower.
- #96 `0d0ca8f`: the `aupm` service runs with an init process (`init: true`) that reaps zombie
  processes.

## 2026-10-07
- #83 `fbeddac`: the CLI prints one install summary with four counts and the donation amount. A
  malformed count shows as `unknown`. `AUPM_DONATE`, `~/.config/aupm/config.toml` and
  `aupm config set donate true` turn donation on; `--no-donate` turns it off for one run.
- #84 `be02b43`: `GET /api/v1/health` returns the release `version` and `commit` of the image.

## 2026-10-06
- #72 `0f17e33`: `aupm donor init` creates a donor wallet with a 0600 key file. `aupm donor optin`
  opts it in to USDC.
- #73 `9755164`: the CLI and `aupm-mcp` build to `dist/`. A `cli-v*` tag publishes both to npm
  through trusted publishing, with provenance.
- #74 `ba8dd77`: the empty lockfile body check runs in linear time.
- #75 `d56e168`: `POST /v1/attest/lockfile` accepts `pnpm-lock.yaml` (lockfileVersion 9.0). The
  YAML parse runs in a worker with a 5 s limit, a 2 MiB cap and one parse at a time.
- #76 `cacba3c`: `aupm pnpm` and `aupm npx`. The MCP server and `aupm verify` read pnpm lockfiles.
- #77 `5e3e3ac`: donor onboarding guides without waiting: `init`, a one-check `optin`, a
  read-only `status`. The key file holds the 25 words. The CI secret is
  `AUPM_DONOR_MNEMONIC_MAINNET`.
- #78 `9c10f9a`: release `v0.2.9`.
- #79 `8500958`: the CLI package is `aupm-cli`, because npm refused `aupm`. The command is still
  `aupm`. `aupm-cli` and `aupm-mcp` 0.3.1 are on npm.

## 2026-10-05
- #65 `3a3d31b`: the Action `.github/actions/aupm` is a drop-in for `npm ci`. It installs through
  the AuPM registry, falls back to npm, and donates on opt-in (`donate`, `donor-secret`).
- #66 `cdcf953`: the testing skill names the new Action tests.
- #67 `230fb38`: a paid Action run shows the settlement txid with an explorer link, in the job
  summary and as step outputs.
- MainNet: `aupm-action-demo` runs the Action and donates. `10-verify.sh` and `verify.sh` pass,
  `e2e` included.

## 2026-09-29
- #38 `5e9d315`: multisig submit instructions POST to algod, not `algokit goal clerk rawsend`.
- #39 `f803173`: `.dockerignore` excludes nested `.claude/` directories.
- #40 `7af05bd`: Unread review records are allowed on TestNet only.
- #41 `1295f69`: one `credit()` call holds at most 3 entries (opcode budget 173 + 159 per entry).
  A pending batch over the limit is released and planned again.
- #42 `6a76338`: the CLI, `aupm install --donate` and the Action report the settled amount and
  txid.
- TestNet rehearsal, app 772851922: all phases pass. Credit batches 2–11, claims
  `[redacted-txid]` and
  `[redacted-txid]`.
- W1 `e2d7434`: `announceRelease(to)` targets the new app, never `payTo`. The runbook orders
  funding and checks box minimum balances.
- W5 `21b6900`: `GET /` serves the `og:` page. The `og:image` is at `/.well-known/aupm-og.png`.
  The CLI and MCP server default to `https://aupm.fyi`.
- W3 `b2c83e4`: the server reads the crediter mnemonic and the attestation key from files
  (`CREDITER_MNEMONIC_FILE`, `ATTEST_SIGNING_KEY_FILE`).

## 2026-09-28
- N0 `c11224c`: renamed the product from SPM to AuPM.
- Wave 7: P1 `7c1f182`, P7 `e62666c` `5a5e613` `8cd5b5f`, P8 contract `2416bbc`,
  P8 docs `3e2a56d`, P2 `eb7bc37`, P3 `b42cdfa`, P8a `bbe899e`, P8b `4bbffd7`,
  P5 `5eb4f73`, P6 `ff64c16`.
- Decisions: 2-of-3 multisig admin. Announce, then execute after 216,000 rounds. Sweep of
  unclaimed USDC goes to `treasury`.
- P8d `b918abf`: one 30/70 split on every network. The earlier TestNet app 772553842 is retired.
- P9 `f7304bb`: the CLI and the proxy import `aupm-mcp` through the workspace.
- Contract artifacts rebuilt `7e6291e`.

## 2026-09-27
- F2 `e3d349c`: Compose reads the issuer and key date only from the env file.
- F4 `e9aa06f`, `fedaa6c`, `c34839f`: clean shutdown on SIGTERM with an 8 s deadline.
- V1 `9de186e`: the verify e2e proxy takes a free port.

## 2026-09-25
- Release `v0.1.1` (`2a963e0`). Image digest
  `sha256:348ec591889f72ccf294be315bcc3e045b85d2cb80a009564647c0e874d13f4b`.
- F1 `68ed80d`: Compose pins `v0.1.1`.
- N1 `c4d07d4`: the proxy runs the nightly job at 03:17 UTC. `GET /api/v1/health`
  returns 503 after 26 h without a success.
- N2 `b971d8a`: image workflow. N3 `61dbb8a`: Compose pins the image tag.
- S1 `349de5c`: `@modelcontextprotocol/sdk` 1.30.1. T1 `c086ac2`: test ports.
- R4 `07ccce4`: TestNet rehearsal, part 2. App 772553842. Rekey
  `[redacted-txid]`. Review anchor `ms@2.1.3`
  `[redacted-txid]`. Nightly credit batch 1
  `[redacted-txid]`.
- The test env clears every `.env.example` key before proxy, mcp and cli tests.

## 2026-09-24
- R4 part 1 passed on TestNet (E2E 22/22). App 772551142
  (deploy `[redacted-txid]`).
- Rekey `[redacted-txid]`.
- Lockfile payment, 250 reviewed entries: `[redacted-txid]`.
- Nightly credit, batch 1: `[redacted-txid]`.
- Claims: auditor `[redacted-txid]`, ops
  `[redacted-txid]`.

## 2026-09-23
- Waves 1 to 4 (H1, Q1, Q5, R1, R3): hardening, tests and the release tooling.

## 2026-09-21
- Every client opts in to donation.
- Contract artifacts regenerated. The toolchain moves to pnpm.
- Launch tooling: `scripts/check-402.mjs` and `scripts/hit-rate.mjs`.
