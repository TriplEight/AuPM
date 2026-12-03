// proxy/src/claims/schema.ts
//
// The off-chain ledger schema: accruals, batches, payouts,
// plus the nightly job's own run history and lease. Uses the
// shared better-sqlite3 handle exported by proxy/src/db.ts — this module
// never modifies db.ts, it only imports the handle it already exposes and
// creates its own tables on it.

import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Attribution, AttributionEntry } from '../attest/attribution.js'
import db from '../db.js'
import { buildAccrualInputs, holdMsFromEnv, NO_MAINTAINERS } from './attribution-rules.js'

db.exec(`
  CREATE TABLE IF NOT EXISTS accruals (
    settle_txid  TEXT NOT NULL,
    route        TEXT NOT NULL,
    pkg          TEXT NOT NULL,
    version      TEXT NOT NULL,
    role         TEXT NOT NULL,
    identity     TEXT NOT NULL,
    amount_micro INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (settle_txid, role, pkg, version)
  )
`)

// Upgrade guard: an existing audit.db predates the `repo`, `batch_seq` and
// `batch_app_id` columns. Add them in place rather than
// recreating the table, so a deployed database upgrades without losing its
// rows. Each ALTER runs only when its column is still missing. `repo` is the
// GitHub `owner/repo` (or `npm:<name>`) key the accrual's package was
// reviewed under, resolved from `audit_status` at write time (see ledger.ts's
// resolveRepoForPackage); an unassigned row (no package) carries `''`.
// `batch_app_id` and `batch_seq` are NULL until the nightly credit step
// assigns the row to a numbered batch of one PaymentRouter app — they are never set at write time.
const accrualColumns = db.prepare('PRAGMA table_info(accruals)').all() as { name: string }[]
if (!accrualColumns.some((column) => column.name === 'repo')) {
  db.exec('ALTER TABLE accruals ADD COLUMN repo TEXT')
}
if (!accrualColumns.some((column) => column.name === 'batch_seq')) {
  db.exec('ALTER TABLE accruals ADD COLUMN batch_seq INTEGER')
}

// One row per numbered credit() batch of one PaymentRouter app. A row with `credit_txid` still NULL means the
// crediter assigned accrual rows to this batch but the on-chain call has not
// yet confirmed — a crash in that window. The nightly credit step resends
// exactly that batch; it never opens a new one while one is pending (see
// credit.ts).
const BATCHES_DDL = `
  CREATE TABLE batches (
    app_id             INTEGER NOT NULL,
    batch_seq          INTEGER NOT NULL,
    attributed_micro   INTEGER NOT NULL,
    unattributed_micro INTEGER NOT NULL,
    credit_txid        TEXT,
    created_at         INTEGER NOT NULL,
    PRIMARY KEY (app_id, batch_seq)
  )
`

/**
 * Brings `batches` and the accrual batch columns to the per-app shape of
 * Batches keyed by `(app_id, batch_seq)`, accruals pointing at
 * their batch by `batch_app_id` and `batch_seq`. A database that has the old
 * shape keeps every row, and every existing batch and batched accrual goes
 * to `legacyAppId`, the one app that received every credit before this
 * change. SQLite cannot change a primary key in place, so the old table is
 * rebuilt inside one transaction. A database already in the new shape is
 * not touched, so the upgrade is safe on every boot.
 *
 * A row in a batch with a NULL `batch_seq` never exists; rows still waiting
 * for a batch keep `batch_app_id` NULL.
 */
export function upgradeBatchSchema(handle: Database.Database, legacyAppId: number | null): void {
  const accrualNames = (
    handle.prepare('PRAGMA table_info(accruals)').all() as { name: string }[]
  ).map((column) => column.name)
  const batchNames = (handle.prepare('PRAGMA table_info(batches)').all() as { name: string }[]).map(
    (column) => column.name,
  )
  const upgrade = handle.transaction(() => {
    if (!accrualNames.includes('batch_app_id')) {
      handle.exec('ALTER TABLE accruals ADD COLUMN batch_app_id INTEGER')
    }
    if (batchNames.length === 0) {
      handle.exec(BATCHES_DDL)
      return
    }
    if (batchNames.includes('app_id')) return
    const legacy = handle.prepare('SELECT COUNT(*) AS n FROM batches').get() as { n: number }
    if (legacy.n > 0 && legacyAppId === null) {
      throw new Error(
        'upgradeBatchSchema: batches has rows from before per-app numbering but ' +
          'PAYMENT_ROUTER_APP_ID is unset. Set it to the app that received those credits, ' +
          'then boot.',
      )
    }
    handle.exec('ALTER TABLE batches RENAME TO batches_old')
    handle.exec(BATCHES_DDL)
    handle
      .prepare(
        `INSERT INTO batches (app_id, batch_seq, attributed_micro, unattributed_micro,
                              credit_txid, created_at)
         SELECT ?, batch_seq, attributed_micro, unattributed_micro, credit_txid, created_at
         FROM batches_old`,
      )
      .run(legacyAppId)
    handle.exec('DROP TABLE batches_old')
    handle
      .prepare('UPDATE accruals SET batch_app_id = ? WHERE batch_seq IS NOT NULL')
      .run(legacyAppId)
  })
  upgrade()
}

const configuredAppId = process.env.PAYMENT_ROUTER_APP_ID
upgradeBatchSchema(db, configuredAppId ? Number(configuredAppId) : null)

// The accrual table of the package-pool ledger. One row is one share of one
// payment: a payee share, an ops share, a treasury cut, a treasury
// `unallocated` share, or a `slash` or `forfeit` share that an event moved to
// treasury. `unlock_at` is the time (ms) after which a pool share can be
// credited; 0 means not held. `frozen` is 1 while a dispute holds a share.
// A row has two batch pointers. `batch_*` names the batch whose `newTotal`
// counted the payment. `paid_*` names the batch that credited the share to a
// payee or to treasury. Ops, cut and unattributed rows never get a `paid_*`.
const ACCRUALS_DDL = `
  CREATE TABLE accruals (
    settle_txid   TEXT NOT NULL,
    route         TEXT NOT NULL,
    pkg           TEXT NOT NULL,
    version       TEXT NOT NULL,
    repo          TEXT,
    role          TEXT NOT NULL,
    identity      TEXT NOT NULL,
    amount_micro  INTEGER NOT NULL,
    created_at    INTEGER NOT NULL,
    unlock_at     INTEGER NOT NULL DEFAULT 0,
    frozen        INTEGER NOT NULL DEFAULT 0,
    treasury_kind TEXT,
    batch_app_id  INTEGER,
    batch_seq     INTEGER,
    paid_app_id   INTEGER,
    paid_seq      INTEGER,
    PRIMARY KEY (settle_txid, role, pkg, version, identity)
  )
`

/** An accrual row of the previous shape that no batch credited. */
interface OpenAccrual {
  settle_txid: string
  route: string
  pkg: string
  version: string
  repo: string | null
  role: string
  identity: string
  amount_micro: number
  created_at: number
}

/** One package of an uncredited payment, with its repo key. */
type OpenPackage = AttributionEntry & { repo: string | null }

/** The identity that the previous split wrote for a role with no payee. */
const PREVIOUS_UNASSIGNED = 'unassigned'

/**
 * Reads one uncredited payment of the previous split back into its
 * attribution: the price is the sum of its rows, and the reviewer of each
 * package is the identity of its `auditor` row.
 */
function openPackages(rows: OpenAccrual[]): { priceMicro: number; packages: OpenPackage[] } {
  const packages = new Map<string, OpenPackage>()
  let priceMicro = 0
  for (const row of rows) {
    priceMicro += row.amount_micro
    const key = `${row.pkg}@${row.version}`
    const entry = packages.get(key) ?? {
      pkg: row.pkg,
      version: row.version,
      auditor: null,
      repo: row.repo,
    }
    if (row.role === 'auditor' && row.identity !== PREVIOUS_UNASSIGNED) entry.auditor = row.identity
    packages.set(key, entry)
  }
  return { priceMicro, packages: [...packages.values()] }
}

/**
 * Writes the rows of one uncredited payment with the current split. The rows
 * keep the settlement time; a pool share unlocks one hold after it. They carry
 * no batch, so the next batch credits them. Throws when the rows do not sum to
 * the price of the payment.
 */
function rebuildOpenPayment(insert: Database.Statement, rows: OpenAccrual[], holdMs: number): void {
  const { settle_txid: txid, route } = rows[0] as OpenAccrual
  const { priceMicro, packages } = openPackages(rows)
  const createdAt = Math.min(...rows.map((row) => row.created_at))
  const inputs = buildAccrualInputs(
    {
      route: route as Attribution['route'],
      priceMicro,
      packages: packages.map(({ pkg, version, auditor }) => ({ pkg, version, auditor })),
    },
    NO_MAINTAINERS,
  )
  const total = inputs.reduce((sum, input) => sum + input.amountMicro, 0)
  if (total !== priceMicro) {
    throw new Error(
      `upgradePoolSchema: payment ${txid} rebuilds to ${total} micro-USDC, not ${priceMicro}.`,
    )
  }
  const repoOf = new Map(packages.map((entry) => [`${entry.pkg}@${entry.version}`, entry.repo]))
  for (const input of inputs) {
    insert.run(
      txid,
      input.route,
      input.pkg,
      input.version,
      repoOf.get(`${input.pkg}@${input.version}`) ?? null,
      input.role,
      input.identity.toLowerCase(),
      input.amountMicro,
      createdAt,
      input.held ? createdAt + holdMs : 0,
      input.treasuryKind,
    )
  }
}

/** Rebuilds every uncredited payment of `accruals_old` in the new `accruals` table. */
function rebuildOpenAccruals(handle: Database.Database, holdMs: number): void {
  const open = handle
    .prepare(
      `SELECT settle_txid, route, pkg, version, repo, role, identity, amount_micro, created_at
       FROM accruals_old WHERE batch_seq IS NULL ORDER BY settle_txid`,
    )
    .all() as OpenAccrual[]
  const payments = new Map<string, OpenAccrual[]>()
  for (const row of open)
    payments.set(row.settle_txid, [...(payments.get(row.settle_txid) ?? []), row])
  const insert = handle.prepare(
    `INSERT INTO accruals (settle_txid, route, pkg, version, repo, role, identity, amount_micro,
                           created_at, unlock_at, treasury_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const rows of payments.values()) rebuildOpenPayment(insert, rows, holdMs)
}

/**
 * Brings the ledger to the package-pool shape: `accruals` gets the hold,
 * freeze, treasury-kind and payout columns and a primary key that includes
 * `identity`; `batches` renames `attributed_micro` to `new_total_micro` and
 * gets `treasury_extra_micro`. A credited accrual stays as it is, and its
 * payout pointer copies its batch pointer, so the new job never pays it again.
 * An accrual that no batch credited was never paid: its payment is rebuilt
 * with the current split, and the next batch credits it. SQLite cannot change
 * a primary key in place, so the old table is rebuilt inside one transaction.
 * A database in the new shape is not touched, so the upgrade is safe on every
 * boot. On an error the transaction changes nothing.
 */
export function upgradePoolSchema(
  handle: Database.Database,
  holdMs: number = holdMsFromEnv(process.env),
): void {
  const names = (table: string): string[] =>
    (handle.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
  const upgrade = handle.transaction(() => {
    const batchNames = names('batches')
    if (batchNames.includes('attributed_micro')) {
      handle.exec('ALTER TABLE batches RENAME COLUMN attributed_micro TO new_total_micro')
    }
    if (!batchNames.includes('treasury_extra_micro')) {
      handle.exec('ALTER TABLE batches ADD COLUMN treasury_extra_micro INTEGER NOT NULL DEFAULT 0')
    }
    if (names('accruals').includes('unlock_at')) return
    handle.exec('ALTER TABLE accruals RENAME TO accruals_old')
    handle.exec(ACCRUALS_DDL)
    handle.exec(
      `INSERT INTO accruals (settle_txid, route, pkg, version, repo, role, identity, amount_micro,
                             created_at, batch_app_id, batch_seq, paid_app_id, paid_seq)
       SELECT settle_txid, route, pkg, version, repo, role, identity, amount_micro,
              created_at, batch_app_id, batch_seq, batch_app_id, batch_seq
       FROM accruals_old WHERE batch_seq IS NOT NULL`,
    )
    rebuildOpenAccruals(handle, holdMs)
    handle.exec('DROP TABLE accruals_old')
  })
  upgrade()
}

upgradePoolSchema(db)

// One row per manual, human-checked payout. Signed
// locally from the cold pool key, never by the server.
db.exec(`
  CREATE TABLE IF NOT EXISTS payouts (
    identity     TEXT NOT NULL,
    role         TEXT NOT NULL,
    amount_micro INTEGER NOT NULL,
    txid         TEXT NOT NULL,
    paid_at      INTEGER NOT NULL,
    PRIMARY KEY (identity, role, txid)
  )
`)

// One row per payee with a payout address. credit() pays the address
// directly. `last_optin_check` is the time (ms) of the last algod check of the
// address; 0 means never. `last_payout_at` is NULL until the first payout:
// the payout rules then count `onboarded_at` instead.
db.exec(`
  CREATE TABLE IF NOT EXISTS payees (
    identity         TEXT PRIMARY KEY,
    payout_address   TEXT NOT NULL,
    onboarded_at     INTEGER NOT NULL,
    last_optin_check INTEGER NOT NULL DEFAULT 0,
    last_payout_at   INTEGER
  )
`)

// One row per onboarded maintainer of a package. `source` tells which link
// proved the maintainer. A set `revoked_at` ends the accruals to this identity.
db.exec(`
  CREATE TABLE IF NOT EXISTS maintainers (
    pkg          TEXT NOT NULL,
    identity     TEXT NOT NULL,
    source       TEXT NOT NULL CHECK (source IN ('npm', 'repo')),
    onboarded_at INTEGER NOT NULL,
    revoked_at   INTEGER,
    PRIMARY KEY (pkg, identity)
  )
`)

// One row per review key of an auditor. A key signs the review anchors of that identity
// from the round `valid_from_round` to the round `valid_until_round`, both included.
// NULL in `valid_until_round` means the key is open. An identity has at most one open
// key. The address may differ from the payout address in `payees`.
// An ops action: record-review reads this table to check the anchor sender.
db.exec(`
  CREATE TABLE IF NOT EXISTS auditor_keys (
    identity          TEXT NOT NULL,
    review_address    TEXT NOT NULL,
    valid_from_round  INTEGER NOT NULL,
    valid_until_round INTEGER,
    added_at          INTEGER NOT NULL,
    PRIMARY KEY (identity, review_address)
  )
`)
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS auditor_keys_one_open
    ON auditor_keys (identity) WHERE valid_until_round IS NULL
`)

// Moves the rows of the old one-address `auditors` table into `auditor_keys`, then drops
// it. Each moved key is open and valid from round 0. Runs once: the table check skips it
// when `auditors` is gone.
export function migrateAuditors(handle: Database.Database): void {
  const old = handle
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auditors'")
    .get()
  if (!old) return
  handle.transaction(() => {
    handle.exec(
      `INSERT OR IGNORE INTO auditor_keys
         (identity, review_address, valid_from_round, valid_until_round, added_at)
       SELECT identity, review_address, 0, NULL, added_at FROM auditors`,
    )
    handle.exec('DROP TABLE auditors')
  })()
}

migrateAuditors(db)

// The payouts of one batch, written when the batch opens. A resend of a
// pending batch pays exactly these addresses and amounts, even when the payee
// table changed after the crash.
db.exec(`
  CREATE TABLE IF NOT EXISTS batch_payouts (
    app_id       INTEGER NOT NULL,
    batch_seq    INTEGER NOT NULL,
    identity     TEXT NOT NULL,
    address      TEXT NOT NULL,
    amount_micro INTEGER NOT NULL,
    PRIMARY KEY (app_id, batch_seq, identity)
  )
`)

// One row per UTC day: the matured, unfrozen, unpaid payee total at the end
// of the nightly credit step, and how many days in a row it grew.
db.exec(`
  CREATE TABLE IF NOT EXISTS backlog_days (
    day          INTEGER PRIMARY KEY,
    total_micro  INTEGER NOT NULL,
    grew_streak  INTEGER NOT NULL
  )
`)

export type PayeeRow = {
  identity: string
  payout_address: string
  onboarded_at: number
  last_optin_check: number
  last_payout_at: number | null
}

export type MaintainerRow = {
  pkg: string
  identity: string
  source: 'npm' | 'repo'
  onboarded_at: number
  /** NULL while the maintainer is active. */
  revoked_at: number | null
}

export type AuditorKeyRow = {
  identity: string
  review_address: string
  valid_from_round: number
  /** NULL while the key is open. */
  valid_until_round: number | null
  added_at: number
}

export type BacklogRow = {
  day: number
  total_micro: number
  grew_streak: number
}

export type AccrualRow = {
  settle_txid: string
  route: string
  pkg: string
  version: string
  /** GitHub `owner/repo`, `npm:<name>`, or `''` for an unassigned row. */
  repo: string | null
  role: string
  identity: string
  amount_micro: number
  created_at: number
  /** Time (ms) after which a pool share can be credited. 0 means not held. */
  unlock_at: number
  /** 1 while a dispute freezes the share; a frozen share is never credited. */
  frozen: number
  /** Set on a treasury income row: `cut`, `unallocated`, `slash` or `forfeit`. */
  treasury_kind: string | null
  /** NULL until a batch counts this payment in its `newTotal`. */
  batch_app_id: number | null
  /** NULL until a batch counts this payment in its `newTotal`. */
  batch_seq: number | null
  /** NULL until a batch credits this share. */
  paid_app_id: number | null
  /** NULL until a batch credits this share. */
  paid_seq: number | null
}

export type BatchRow = {
  app_id: number
  batch_seq: number
  /** `newTotal` of the credit() call: payments counted by this batch. */
  new_total_micro: number
  unattributed_micro: number
  treasury_extra_micro: number
  /** NULL until the on-chain credit() call for this batch confirms. */
  credit_txid: string | null
  created_at: number
}

export type PayoutRow = {
  identity: string
  role: string
  amount_micro: number
  txid: string
  paid_at: number
}

// ---------------------------------------------------------------------------
// Nightly job run history and lease (item N1). One row per run
// attempt (`nightly_runs`) and a single-row lease (`nightly_lease`) that
// stops two runs from overlapping — proxy/src/index.ts's in-process
// scheduler and proxy/src/claims/nightly-main.ts's manual entry point both
// take this same lease before a run and release it after.
// ---------------------------------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS nightly_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at  INTEGER NOT NULL,
    ended_at    INTEGER,
    result      TEXT,
    error       TEXT,
    batch_seq   INTEGER,
    credit_txid TEXT
  )
`)

// One row, id fixed at 1. `acquired_at` is the lease holder's own clock
// reading at acquire time (caller-supplied — never `Date.now()` read here —
// so a test never depends on a real clock). A lease older than
// NIGHTLY_LEASE_STALE_MS counts as released: a crashed run's lease does not
// block every later run forever.
db.exec(`
  CREATE TABLE IF NOT EXISTS nightly_lease (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    holder      TEXT NOT NULL,
    acquired_at INTEGER NOT NULL
  )
`)

export type NightlyRunResult = 'success' | 'failed'

export type NightlyRunRow = {
  id: number
  started_at: number
  /** NULL while the run is still in progress. */
  ended_at: number | null
  /** NULL while the run is still in progress. */
  result: NightlyRunResult | null
  /** The failure reason, or NULL on a successful (or still in-progress) run. */
  error: string | null
  /** The batch this run credited, or NULL when it did not reach or complete
   * the credit step. */
  batch_seq: number | null
  /** The credit() txid for `batch_seq`, or NULL on the same terms. */
  credit_txid: string | null
}

const insertNightlyRunStart = db.prepare<[number]>(
  'INSERT INTO nightly_runs (started_at) VALUES (?)',
)

/** Records a run's start; returns the new row's id, for recordNightlyRunEnd. */
export function recordNightlyRunStart(startedAt: number): number {
  const result = insertNightlyRunStart.run(startedAt)
  return Number(result.lastInsertRowid)
}

const updateNightlyRunEnd = db.prepare<
  [number, NightlyRunResult, string | null, number | null, string | null, number]
>(
  `UPDATE nightly_runs
     SET ended_at = ?, result = ?, error = ?, batch_seq = ?, credit_txid = ?
   WHERE id = ?`,
)

/** Records a run's end (item N1.5). `error`, `batchSeq` and `creditTxid` are
 * each NULL when the run never produced that fact. */
export function recordNightlyRunEnd(
  id: number,
  endedAt: number,
  result: NightlyRunResult,
  error: string | null,
  batchSeq: number | null,
  creditTxid: string | null,
): void {
  updateNightlyRunEnd.run(endedAt, result, error, batchSeq, creditTxid, id)
}

const selectLastNightlyRun = db.prepare<[], NightlyRunRow>(
  'SELECT * FROM nightly_runs ORDER BY id DESC LIMIT 1',
)

/** The most recent run, success or failure — for GET /api/v1/health. */
export function getLastNightlyRun(): NightlyRunRow | undefined {
  return selectLastNightlyRun.get()
}

const selectLastSuccessfulNightlyRun = db.prepare<[], NightlyRunRow>(
  "SELECT * FROM nightly_runs WHERE result = 'success' ORDER BY id DESC LIMIT 1",
)

/** The most recent successful run — drives both the start-up catch-up check
 * (item N1.2) and GET /api/v1/health's 200/503 decision (item N1.6). */
export function getLastSuccessfulNightlyRun(): NightlyRunRow | undefined {
  return selectLastSuccessfulNightlyRun.get()
}

/** A lease older than this counts as released (item N1.4). */
export const NIGHTLY_LEASE_STALE_MS = 60 * 60 * 1000

// Inserts the lease row if none exists yet, or steals it in place when the
// existing row is older than NIGHTLY_LEASE_STALE_MS — otherwise (a live
// lease held by someone else) this is a no-op: SQLite skips the DO UPDATE
// when its WHERE clause is false, and no row already exists to insert, so
// `changes` stays 0. One statement, no read-then-write race between two
// processes.
const acquireNightlyLeaseStmt = db.prepare<[string, number, number]>(
  `INSERT INTO nightly_lease (id, holder, acquired_at)
   VALUES (1, ?, ?)
   ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, acquired_at = excluded.acquired_at
   WHERE nightly_lease.acquired_at < ?`,
)

/**
 * Tries to acquire the single nightly-job lease. `now` is the caller's own
 * clock reading (milliseconds), never read from `Date.now()` here, so a
 * test controls staleness without a real wait. Returns a holder token to
 * pass to releaseNightlyLease on success, or null when the lease is
 * already held by a run less than NIGHTLY_LEASE_STALE_MS old.
 */
export function acquireNightlyLease(now: number): string | null {
  const holder = randomUUID()
  const staleBefore = now - NIGHTLY_LEASE_STALE_MS
  const result = acquireNightlyLeaseStmt.run(holder, now, staleBefore)
  return result.changes === 1 ? holder : null
}

const releaseNightlyLeaseStmt = db.prepare<[string]>(
  'DELETE FROM nightly_lease WHERE id = 1 AND holder = ?',
)

/** Releases the lease, only when `holder` still matches the current row —
 * so a run that held a since-stolen (stale) lease never deletes the new
 * holder's fresh one. */
export function releaseNightlyLease(holder: string): void {
  releaseNightlyLeaseStmt.run(holder)
}

export default db
