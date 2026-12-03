// proxy/src/index.ts
//
// Production entrypoint. Boots the facilitator connection before the port
// ever opens: the spec requires the server to refuse to boot when the
// facilitator's supported kinds lack MainNet "exact" (see boot() in
// proxy/src/x402/server.ts). serve() runs only after boot() resolves.
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { buildInfo } from './build-info.js'
import { buildRealNightlyDeps } from './claims/nightly-wiring.js'
import { type SchedulerHandle, startNightlyScheduler } from './claims/scheduler.js'
import {
  assertValidIssuerUrl,
  assertValidKeyValidFrom,
  assertValidPayTo,
  FACILITATOR_URL,
} from './config.js'
import db from './db.js'
import { buildMaintainerRoutes } from './maintainers/wiring.js'
import { assertValidSecretSources } from './secret.js'
import { installShutdownHandlers } from './shutdown.js'
import { boot } from './x402/server.js'

const PORT = Number(process.env.PORT ?? 4873)

type NightlyMode = 'on' | 'off'

/**
 * Boot guard (pure function, no I/O). AUPM_NIGHTLY controls only the
 * in-process nightly scheduler (item N1) — unset or "on" runs
 * it, "off" disables it and logs one line instead. Any other value refuses
 * to boot, the same fail-fast style as assertValidPayTo and the other
 * guards below: a typo here must never silently disable the schedule.
 */
function resolveNightlyMode(value: string | undefined): NightlyMode {
  if (value === undefined || value === 'on') return 'on'
  if (value === 'off') return 'off'
  throw new Error(
    `x402 boot guard: AUPM_NIGHTLY must be "on" or "off" (got ${JSON.stringify(value)}); ` +
      'unset it or set it to "on" to run the nightly scheduler, or "off" to disable it',
  )
}

async function main(): Promise<void> {
  // Local boot guards: cheap, no I/O — checked before the facilitator boot
  // guard's network call. payTo is the leaderboard key; AUPM_ISSUER_URL and AUPM_KEY_VALID_FROM are published on every signed
  // attestation and cannot be corrected after the fact.
  // A missing or malformed value must stop boot here, not surface as an
  // unpayable 402 or a bad attestation to a real caller. A separate
  // try/catch keeps this failure's log free of the facilitator, which was
  // never contacted.
  let nightlyMode: NightlyMode
  try {
    assertValidPayTo()
    assertValidIssuerUrl()
    assertValidKeyValidFrom()
    assertValidSecretSources()
    nightlyMode = resolveNightlyMode(process.env.AUPM_NIGHTLY)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    // WARNING: never call serve() here. An invalid payTo must stop the
    // process before the port binds, not fail a paying caller's first
    // request.
    console.error(`[x402] boot failed: ${reason}`)
    process.exit(1)
    return
  }

  try {
    const { httpServer } = await boot()
    const app = createApp(httpServer, {
      maintainers: buildMaintainerRoutes(process.env) ?? undefined,
    })

    const server = serve({ fetch: app.fetch, port: PORT }, () => {
      console.log(
        `AuPM proxy ${buildInfo.version} (${buildInfo.commit ?? 'no commit'}) ` +
          `listening on http://localhost:${PORT}`,
      )
    })

    // The in-process nightly scheduler (item N1): daily at 03:17
    // UTC, plus a start-up catch-up run when the last successful run is
    // more than 24 hours old or none exists. Never awaited — a slow or
    // failing run must never delay the port opening above, and
    // runNightlyWithLease itself never throws (item N1.3).
    let scheduler: SchedulerHandle | null = null
    if (nightlyMode === 'off') {
      console.log('aupm-nightly: scheduler off (AUPM_NIGHTLY=off)')
    } else {
      scheduler = startNightlyScheduler(buildRealNightlyDeps())
    }

    // Clean shutdown on SIGTERM/SIGINT (item F4): stop the scheduler, close
    // the server, give an in-flight nightly run a bounded window, then
    // close SQLite. See shutdown.ts for why the deadline sits below
    // Docker's default stop_grace_period.
    installShutdownHandlers({
      stopScheduler: () => scheduler?.stop(),
      waitForNightlyIdle: () => scheduler?.waitForIdle() ?? Promise.resolve(),
      closeServer: () => {
        // server.close()'s own callback fires only once every connection has
        // ended — shutdown.ts's runShutdown never waits on this past its
        // deadline, but closing idle keep-alive sockets now (Node >= 18.2)
        // still helps this promise settle sooner instead of lingering for
        // no reason once the deadline has already moved on.
        const closed = new Promise<void>((resolve) => server.close(() => resolve()))
        const withCloseIdle = server as { closeIdleConnections?: () => void }
        withCloseIdle.closeIdleConnections?.()
        return closed
      },
      closeDb: () => db.close(),
      exit: (code) => process.exit(code),
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    // WARNING: never call serve() here. A misconfigured facilitator must
    // stop the process before the port binds, not fail a paying caller's
    // first request.
    console.error(`[x402] boot failed: facilitator ${FACILITATOR_URL} refused to boot: ${reason}`)
    process.exit(1)
  }
}

void main()
