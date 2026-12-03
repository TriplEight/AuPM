// proxy/src/db.ts

import path from 'node:path'
import BetterSqlite3 from 'better-sqlite3'

const DB_PATH = process.env.SQLITE_PATH ?? path.join(process.cwd(), 'audit.db')

const db = new BetterSqlite3(DB_PATH)

db.exec(`
  CREATE TABLE IF NOT EXISTS audit_status (
    pkg          TEXT NOT NULL,
    version      TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'UNREVIEWED',
    auditor_addr TEXT,
    anchor_txid  TEXT,
    ts           INTEGER,
    PRIMARY KEY (pkg, version)
  )
`)

// Upgrade guard: an existing audit.db predates the `integrity` column. Add
// it in place rather than recreating the table, so a deployed database
// upgrades without losing its rows. Safe to run on every boot — it only
// runs the ALTER when the column is still missing.
const existingColumns = db.prepare('PRAGMA table_info(audit_status)').all() as { name: string }[]
if (!existingColumns.some((column) => column.name === 'integrity')) {
  db.exec('ALTER TABLE audit_status ADD COLUMN integrity TEXT')
}

// Upgrade guard: an existing audit.db predates the `reviewer` column. Add it
// in place, same pattern as `integrity` above. `reviewer` is the human
// reviewer's bare GitHub login (e.g. "alice") — never "github:alice" and
// never an Algorand address. `auditor_addr` records a different fact (the
// on-chain attesting address) and stays untouched. Without this
// column, the auditor revenue share has no GitHub identity to accrue
// against and is stranded.
if (!existingColumns.some((column) => column.name === 'reviewer')) {
  db.exec('ALTER TABLE audit_status ADD COLUMN reviewer TEXT')
}

// Upgrade guard: an existing audit.db predates the `review_scope` and `repo`
// columns. Add them in place, same pattern as `integrity`/`reviewer` above.
// `record-review.mjs` (scripts/record-review.mjs) is the only writer of
// both: `review_scope` is the auditor's free-text review
// scope from the anchor note, and `repo` is the GitHub `owner/repo` (or
// `npm:<name>`) key the repo pool accrues under.
if (!existingColumns.some((column) => column.name === 'review_scope')) {
  db.exec('ALTER TABLE audit_status ADD COLUMN review_scope TEXT')
}
if (!existingColumns.some((column) => column.name === 'repo')) {
  db.exec('ALTER TABLE audit_status ADD COLUMN repo TEXT')
}

export type StatusRow = {
  pkg: string
  version: string
  status: string
  auditor_addr: string | null
  anchor_txid: string | null
  ts: number | null
  /** The known-good npm `integrity` string for the reviewed tarball, or null
   * when no independent integrity has been stored — see status.ts's
   * isReviewedWithIntegrity(). Never fabricated. */
  integrity: string | null
  /** Bare GitHub login of the human reviewer (e.g. "alice"), or null when
   * unknown. Never "github:alice" here — status.ts's reviewerIdentity()
   * applies that prefix. Never an Algorand address; see auditor_addr. */
  reviewer: string | null
  /** The auditor's free-text review scope from the anchor note,
   * or null when unknown. Set only by scripts/record-review.mjs. */
  review_scope: string | null
  /** The repo-pool key: GitHub `owner/repo`, or `npm:<name>`.
   * Resolved and stored only by scripts/record-review.mjs at review time —
   * never fetched at payment time. */
  repo: string | null
}

export const getStatus = db.prepare<[string, string], StatusRow>(
  'SELECT * FROM audit_status WHERE pkg = ? AND version = ?',
)

export const getReviewsByReviewer = db.prepare<[string], StatusRow>(
  `SELECT * FROM audit_status
   WHERE reviewer = ? COLLATE NOCASE
   ORDER BY pkg, version`,
)

export const listReviewedPackages = db.prepare<[], { pkg: string }>(
  "SELECT DISTINCT pkg FROM audit_status WHERE status = 'COMMUNITY_REVIEWED' ORDER BY pkg",
)

export const upsertStatus = db.prepare<
  [
    string,
    string,
    string,
    string | null,
    string | null,
    number | null,
    string | null,
    string | null,
    string | null,
    string | null,
  ]
>(
  `INSERT INTO audit_status
     (pkg, version, status, auditor_addr, anchor_txid, ts, integrity, reviewer, review_scope, repo)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(pkg, version) DO UPDATE SET
     status        = excluded.status,
     auditor_addr  = excluded.auditor_addr,
     anchor_txid   = excluded.anchor_txid,
     ts            = excluded.ts,
     integrity     = excluded.integrity,
     reviewer      = excluded.reviewer,
     review_scope  = excluded.review_scope,
     repo          = excluded.repo`,
)

export default db
