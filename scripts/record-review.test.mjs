import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { anchorTxidFrom, maintainerSyncVia, runRecordReview } from './record-review.mjs'
import { encodeReviewNote } from './review-anchor.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(__dirname, 'record-review.mjs')

const GOOD_NOTE_FIELDS = {
  name: 'ms',
  version: '2.1.3',
  integrity: 'sha512-known-good',
  reviewer: 'github:alice',
  scope: 'source read, no build',
}

/** A minimal indexer stub whose lookupTransactionByID always returns `tx`. */
function stubIndexer(tx) {
  return {
    lookupTransactionByID: (_id) => ({
      do: async () => ({ transaction: tx }),
    }),
  }
}

function goodTx(overrides = {}) {
  return {
    txType: 'pay',
    sender: 'ADDR1',
    paymentTransaction: { amount: 0n, receiver: 'ADDR1' },
    confirmedRound: 100n,
    note: encodeReviewNote(GOOD_NOTE_FIELDS),
    ...overrides,
  }
}

function stubFetch(packument) {
  return async () => ({ ok: true, json: async () => packument })
}

const GOOD_PACKUMENT = {
  repository: 'https://github.com/vercel/ms',
  versions: { '2.1.3': { dist: { integrity: 'sha512-known-good' } } },
}

/** Fake key table: identity -> review address, or identity -> key rows. Records the lookups. */
function stubRegistry(rows) {
  const lookups = []
  return {
    lookups,
    getAuditorKeys: (identity) => {
      lookups.push(identity)
      const row = rows[identity]
      if (row === undefined) return []
      if (typeof row !== 'string') return row
      return [{ review_address: row, valid_from_round: 0, valid_until_round: null }]
    },
  }
}

const REGISTRY_ARGS = stubRegistry({ 'github:alice': 'ADDR1' })

function recordedRows(store) {
  const rows = []
  return {
    store: {
      setStatus: (...args) => {
        rows.push(args)
        store?.(...args)
      },
    },
    rows,
  }
}

test('a successful run prints the fields, prompts, and writes the row on "yes"', async () => {
  const { store, rows } = recordedRows()
  const result = await runRecordReview({
    anchorTxid: 'TXID1',
    indexerClient: stubIndexer(goodTx()),
    fetchImpl: stubFetch(GOOD_PACKUMENT),
    prompt: async () => 'yes',
    statusStore: store,
    ...REGISTRY_ARGS,
    log: () => {},
  })
  assert.equal(result.recorded, true)
  assert.equal(result.pkg, 'ms')
  assert.equal(result.version, '2.1.3')
  assert.equal(result.repo, 'vercel/ms')
  assert.equal(result.reviewer, 'alice')
  assert.deepEqual(rows[0], [
    'ms',
    '2.1.3',
    'COMMUNITY_REVIEWED',
    'ADDR1',
    'TXID1',
    'sha512-known-good',
    'alice',
    'source read, no build',
    'vercel/ms',
  ])
})

test('declining the prompt writes nothing', async () => {
  const { store, rows } = recordedRows()
  const result = await runRecordReview({
    anchorTxid: 'TXID1',
    indexerClient: stubIndexer(goodTx()),
    fetchImpl: stubFetch(GOOD_PACKUMENT),
    prompt: async () => 'no',
    statusStore: store,
    ...REGISTRY_ARGS,
    log: () => {},
  })
  assert.equal(result.recorded, false)
  assert.equal(rows.length, 0)
})

test('a reviewer login without a review address throws and writes nothing', async () => {
  const { store, rows } = recordedRows()
  await assert.rejects(
    runRecordReview({
      anchorTxid: 'TXID1',
      indexerClient: stubIndexer(goodTx()),
      fetchImpl: stubFetch(GOOD_PACKUMENT),
      prompt: async () => 'yes',
      statusStore: store,
      ...stubRegistry({}),
      log: () => {},
    }),
    /github:alice has no review key/,
  )
  assert.equal(rows.length, 0)
})

test('a sender that differs from the review address throws and writes nothing', async () => {
  const { store, rows } = recordedRows()
  await assert.rejects(
    runRecordReview({
      anchorTxid: 'TXID1',
      indexerClient: stubIndexer(
        goodTx({ sender: 'ADDR2', paymentTransaction: { amount: 0n, receiver: 'ADDR2' } }),
      ),
      fetchImpl: stubFetch(GOOD_PACKUMENT),
      prompt: async () => 'yes',
      statusStore: store,
      ...REGISTRY_ARGS,
      log: () => {},
    }),
    /was not a review key of github:alice in round 100/,
  )
  assert.equal(rows.length, 0)
})

test('a mixed-case reviewer login matches a lower-case ledger row', async () => {
  const { store, rows } = recordedRows()
  const registry = stubRegistry({ 'github:alice': 'ADDR1' })
  const result = await runRecordReview({
    anchorTxid: 'TXID1',
    indexerClient: stubIndexer(
      goodTx({ note: encodeReviewNote({ ...GOOD_NOTE_FIELDS, reviewer: 'github:Alice' }) }),
    ),
    fetchImpl: stubFetch(GOOD_PACKUMENT),
    prompt: async () => 'yes',
    statusStore: store,
    ...registry,
    log: () => {},
  })
  assert.deepEqual(registry.lookups, ['github:alice'])
  assert.equal(result.reviewer, 'alice')
  assert.equal(rows[0][6], 'alice')
})

test('two different auditors both record from one ledger', async () => {
  const registry = stubRegistry({ 'github:alice': 'ADDR1', 'github:bob': 'ADDR2' })
  for (const [login, address] of [
    ['alice', 'ADDR1'],
    ['bob', 'ADDR2'],
  ]) {
    const { store, rows } = recordedRows()
    const result = await runRecordReview({
      anchorTxid: `TXID-${login}`,
      indexerClient: stubIndexer(
        goodTx({
          sender: address,
          paymentTransaction: { amount: 0n, receiver: address },
          note: encodeReviewNote({ ...GOOD_NOTE_FIELDS, reviewer: `github:${login}` }),
        }),
      ),
      fetchImpl: stubFetch(GOOD_PACKUMENT),
      prompt: async () => 'yes',
      statusStore: store,
      ...registry,
      log: () => {},
    })
    assert.equal(result.recorded, true)
    assert.equal(rows[0][6], login)
  }
})

test('an integrity mismatch against npm throws and writes nothing', async () => {
  const { store, rows } = recordedRows()
  const mismatched = {
    ...GOOD_PACKUMENT,
    versions: { '2.1.3': { dist: { integrity: 'sha512-different' } } },
  }
  await assert.rejects(
    runRecordReview({
      anchorTxid: 'TXID1',
      indexerClient: stubIndexer(goodTx()),
      fetchImpl: stubFetch(mismatched),
      prompt: async () => 'yes',
      statusStore: store,
      ...REGISTRY_ARGS,
      log: () => {},
    }),
    /does not match npm dist\.integrity/,
  )
  assert.equal(rows.length, 0)
})

test('an anchor that is not a confirmed 0-ALGO self-payment throws and writes nothing', async () => {
  const { store, rows } = recordedRows()
  await assert.rejects(
    runRecordReview({
      anchorTxid: 'TXID1',
      indexerClient: stubIndexer(
        goodTx({ paymentTransaction: { amount: 1000n, receiver: 'ADDR1' } }),
      ),
      fetchImpl: stubFetch(GOOD_PACKUMENT),
      prompt: async () => 'yes',
      statusStore: store,
      ...REGISTRY_ARGS,
      log: () => {},
    }),
    /not a 0-ALGO payment/,
  )
  assert.equal(rows.length, 0)
})

test('a malformed note throws and writes nothing', async () => {
  const { store, rows } = recordedRows()
  await assert.rejects(
    runRecordReview({
      anchorTxid: 'TXID1',
      indexerClient: stubIndexer(goodTx({ note: new TextEncoder().encode('not-an-arc2-note') })),
      fetchImpl: stubFetch(GOOD_PACKUMENT),
      prompt: async () => 'yes',
      statusStore: store,
      ...REGISTRY_ARGS,
      log: () => {},
    }),
    /ARC-2 prefix/,
  )
  assert.equal(rows.length, 0)
})

test('a recorded review calls the maintainer sync with the package name', async () => {
  const { store } = recordedRows()
  const synced = []
  const result = await runRecordReview({
    anchorTxid: 'TXID1',
    indexerClient: stubIndexer(goodTx()),
    fetchImpl: stubFetch(GOOD_PACKUMENT),
    prompt: async () => 'yes',
    statusStore: store,
    ...REGISTRY_ARGS,
    syncMaintainers: async (pkg) => {
      synced.push(pkg)
    },
    log: () => {},
  })
  assert.equal(result.recorded, true)
  assert.deepEqual(synced, ['ms'])
})

test('a failed maintainer sync warns and keeps the review record', async () => {
  const { store, rows } = recordedRows()
  const errors = []
  const original = console.error
  console.error = (line) => errors.push(line)
  try {
    const result = await runRecordReview({
      anchorTxid: 'TXID1',
      indexerClient: stubIndexer(goodTx()),
      fetchImpl: stubFetch(GOOD_PACKUMENT),
      prompt: async () => 'yes',
      statusStore: store,
      ...REGISTRY_ARGS,
      syncMaintainers: async () => {
        throw new Error('boom')
      },
      log: () => {},
    })
    assert.equal(result.recorded, true)
  } finally {
    console.error = original
  }
  assert.equal(rows.length, 1)
  assert.match(errors.join('\n'), /maintainer sync failed.*boom/)
})

test('a declined review does not call the maintainer sync', async () => {
  const { store } = recordedRows()
  let called = false
  await runRecordReview({
    anchorTxid: 'TXID1',
    indexerClient: stubIndexer(goodTx()),
    fetchImpl: stubFetch(GOOD_PACKUMENT),
    prompt: async () => 'no',
    statusStore: store,
    ...REGISTRY_ARGS,
    syncMaintainers: async () => {
      called = true
    },
    log: () => {},
  })
  assert.equal(called, false)
})

test('maintainerSyncVia posts the package to the issuer sync route', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push([url, init.method, init.body])
    return { ok: true, status: 200 }
  }
  await maintainerSyncVia('https://issuer.example/', fetchImpl)('@s/pkg')
  assert.deepEqual(calls, [
    ['https://issuer.example/api/v1/maintainers/sync', 'POST', '{"package":"@s/pkg"}'],
  ])
})

test('maintainerSyncVia throws on a non-200 answer', async () => {
  const fetchImpl = async () => ({ ok: false, status: 502 })
  await assert.rejects(maintainerSyncVia('https://issuer.example', fetchImpl)('pkg'), /502/)
})

// -- no TTY: the real script must refuse before any network or database
// access. Spawned with stdio piped (never a TTY) and no network
// reachable — a hang or a network/database attempt would fail this test.
test('record-review.mjs refuses immediately with no TTY on stdin', () => {
  const result = spawnSync(process.execPath, [SCRIPT, 'SOME_TXID'], {
    input: '',
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /requires an interactive TTY/)
})

const ROTATED_KEYS = {
  'github:alice': [
    { review_address: 'ADDR1', valid_from_round: 0, valid_until_round: 150 },
    { review_address: 'ADDR2', valid_from_round: 151, valid_until_round: null },
  ],
}

function senderTx(sender, confirmedRound) {
  return goodTx({
    sender,
    paymentTransaction: { amount: 0n, receiver: sender },
    confirmedRound,
  })
}

async function recordWith(tx, rows) {
  const { store, rows: written } = recordedRows()
  await runRecordReview({
    anchorTxid: 'TXID1',
    indexerClient: stubIndexer(tx),
    fetchImpl: stubFetch(GOOD_PACKUMENT),
    prompt: async () => 'yes',
    statusStore: store,
    ...stubRegistry(rows),
    log: () => {},
  })
  return written
}

test('an old-key anchor confirmed at the cutoff is recorded after the rotation', async () => {
  const written = await recordWith(senderTx('ADDR1', 150n), ROTATED_KEYS)
  assert.equal(written.length, 1)
  assert.equal(written[0][3], 'ADDR1')
})

test('an old-key anchor confirmed after the cutoff is refused', async () => {
  await assert.rejects(
    recordWith(senderTx('ADDR1', 151n), ROTATED_KEYS),
    /ADDR1 was not a review key of github:alice in round 151/,
  )
})

test('a new-key anchor confirmed before its start round is refused', async () => {
  await assert.rejects(
    recordWith(senderTx('ADDR2', 150n), ROTATED_KEYS),
    /ADDR2 was not a review key of github:alice in round 150/,
  )
})

test('a new-key anchor confirmed at its start round is recorded', async () => {
  const written = await recordWith(senderTx('ADDR2', 151n), ROTATED_KEYS)
  assert.equal(written[0][3], 'ADDR2')
})

test('anchorTxidFrom skips the values of --network and --issuer', () => {
  assert.equal(anchorTxidFrom(['--network', 'testnet', 'TXID']), 'TXID')
  assert.equal(anchorTxidFrom(['TXID', '--network', 'testnet']), 'TXID')
  assert.equal(
    anchorTxidFrom(['--issuer', 'https://x.example', '--network', 'testnet', 'TXID']),
    'TXID',
  )
  assert.equal(anchorTxidFrom(['--network', 'testnet']), undefined)
})
