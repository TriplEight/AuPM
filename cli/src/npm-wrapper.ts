// cli/src/npm-wrapper.ts
//
// `aupm <npm args>` is a drop-in for `npm <npm args>`: it runs the real npm
// against the AuPM registry, passes every npm argument and npm's own exit
// code through unchanged, and inherits stdio. `aupm pnpm <args>` and
// `aupm npx <args>` do the same for pnpm and npx, and `aupm yarn <args>` for
// yarn classic (v1; a yarn berry install exits 2 before it runs). AuPM adds
// only its own flags (`--donate`, `--no-donate`, `--attest-out <path>`), stripped before
// the tool sees argv, and — after a successful install-like command — one
// free lockfile summary line, using the same `attest_lockfile` MCP handler
// as `aupm attest`. npx has no lockfile: it takes neither flag.
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConfigError, resolveDonate, resolveMultiplier } from 'aupm-mcp/config'
import { YARN_BERRY_MESSAGE } from 'aupm-mcp/lockfile-entries'
import { proxyUrl } from 'aupm-mcp/proxy-url'
import { type AttestLockfileOutcome, attestLockfileTool } from 'aupm-mcp/tools/attest'
import { runNpmPrefix } from './npm-prefix.js'
import { countsFromSummary, donorKeyExists, type LockfileCounts, summaryLines } from './summary.js'

export type Tool = 'npm' | 'pnpm' | 'npx' | 'yarn'

const LOCKFILE_NAMES: Record<Tool, string | null> = {
  npm: 'package-lock.json',
  pnpm: 'pnpm-lock.yaml',
  yarn: 'yarn.lock',
  npx: null,
}

// Subcommands that can add or change a reviewed package in the lockfile, so
// a post-run donation summary is worth showing. npx has no lockfile.
const INSTALL_LIKE_COMMANDS: Record<Tool, Set<string>> = {
  npm: new Set(['install', 'i', 'ci', 'add']),
  pnpm: new Set(['install', 'i', 'add']),
  yarn: new Set(['install', 'add']),
  npx: new Set(),
}

export interface ParsedNpmArgv {
  npmArgs: string[]
  /** `--donate` is true, `--no-donate` is false, no flag is undefined. The last flag wins. */
  donateFlag?: boolean
  attestOutPath?: string
}

/**
 * Splits AuPM's own flags (`--donate`, `--no-donate`, `--attest-out <path>`) out of an npm
 * argv, wherever they appear. A literal `--` ends AuPM's own parsing: npm
 * treats everything after it as the target script's argv, so AuPM never
 * inspects those tokens either.
 */
export function parseNpmArgv(argv: string[]): ParsedNpmArgv {
  const npmArgs: string[] = []
  let donateFlag: boolean | undefined
  let attestOutPath: string | undefined
  let sawDoubleDash = false
  let index = 0
  while (index < argv.length) {
    const arg = argv[index]
    if (sawDoubleDash) {
      npmArgs.push(arg)
      index += 1
      continue
    }
    if (arg === '--') {
      sawDoubleDash = true
      npmArgs.push(arg)
      index += 1
    } else if (arg === '--donate' || arg === '--no-donate') {
      donateFlag = arg === '--donate'
      index += 1
    } else if (arg === '--attest-out') {
      attestOutPath = argv[index + 1]
      index += 2
    } else {
      npmArgs.push(arg)
      index += 1
    }
  }
  return { npmArgs, donateFlag, attestOutPath }
}

const YARN_NON_INSTALL_FLAGS = new Set(['--version', '-v', '--help', '-h'])

/** A bare `yarn` installs: no subcommand, only flags (`yarn --frozen-lockfile`). */
function isBareYarnInstall(args: string[]): boolean {
  return args.every((arg) => arg.startsWith('-') && !YARN_NON_INSTALL_FLAGS.has(arg))
}

export function isInstallLike(npmArgs: string[], tool: Tool = 'npm'): boolean {
  if (tool === 'yarn' && isBareYarnInstall(npmArgs)) return true
  const [subcommand] = npmArgs
  return subcommand !== undefined && INSTALL_LIKE_COMMANDS[tool].has(subcommand)
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  const signalNumber = os.constants.signals[signal]
  return 128 + (signalNumber ?? 0)
}

/**
 * Runs the real tool with the user's argv passed through exactly as given —
 * never with an appended `--registry`, which would land after a literal
 * `--` and reach the target script instead of the tool. The AuPM registry
 * goes through `npm_config_registry` in the child's env (npm, pnpm, npx and
 * yarn classic all read it); the tool's own `--registry` flag, if the user passes one,
 * wins over the env var.
 */
export function runToolProcess(tool: Tool, npmArgs: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(tool, npmArgs, {
      stdio: 'inherit',
      env: { ...process.env, npm_config_registry: proxyUrl() },
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      resolve(signal ? exitCodeForSignal(signal) : (code ?? 1))
    })
  })
}

const YARN_CLASSIC_VERSION = /^1\.\d+\.\d+$/

/** `--cwd <dir>` moves yarn's project root, so the version check needs it too. */
function yarnCwdArgs(args: string[]): string[] {
  const index = args.findIndex((arg) => arg === '--cwd' || arg.startsWith('--cwd='))
  if (index < 0) return []
  return args[index] === '--cwd' ? args.slice(index, index + 2) : [args[index]]
}

function runVersionProcess(args: string[]): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn('yarn', [...yarnCwdArgs(args), '--version'], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, npm_config_registry: proxyUrl() },
    })
    let stdout = ''
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      resolve({ stdout, code: signal ? exitCodeForSignal(signal) : (code ?? 1) })
    })
  })
}

/**
 * Runs `yarn --version` with the install's executable, env and cwd. Yarn picks a per-project
 * version (`yarnPath`, Corepack), so only this check shows what the install will run.
 * Returns an error message, or null for yarn classic. Fails closed.
 */
export async function yarnClassicProblem(args: string[]): Promise<string | null> {
  let result: { stdout: string; code: number }
  try {
    result = await runVersionProcess(args)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `could not run \`yarn --version\` (${reason}); install yarn classic (v1) first.`
  }
  if (result.code !== 0) {
    return `\`yarn --version\` exited with code ${result.code}; AuPM cannot tell the yarn version.`
  }
  const version = result.stdout.trim()
  if (YARN_CLASSIC_VERSION.test(version)) return null
  const major = /^(\d+)\.\d+\.\d+/.exec(version)
  if (major !== null && Number(major[1]) >= 2) {
    return `yarn ${version} is not yarn classic. ${YARN_BERRY_MESSAGE}`
  }
  return `\`yarn --version\` printed "${version}", not a yarn classic version (1.x.y).`
}

/** Reads the four counts out of an attest_lockfile outcome. */
function outcomeCounts(outcome: AttestLockfileOutcome): LockfileCounts {
  const counts = countsFromSummary('summary' in outcome ? outcome.summary : undefined)
  if (counts.reviewed === 'unknown' && outcome.status === 'donation_required') {
    return { ...counts, reviewed: outcome.withheld ?? 0 }
  }
  return counts
}

/** Value of the last `--flag <v>`, `--flag=<v>` or short `-F <v>` before a literal `--`. */
function lastFlagValue(args: string[], names: string[]): string | undefined {
  const end = args.indexOf('--')
  const own = end < 0 ? args : args.slice(0, end)
  let value: string | undefined
  own.forEach((arg, index) => {
    if (names.includes(arg)) value = own[index + 1]
    const inline = names.find((name) => name.startsWith('--') && arg.startsWith(`${name}=`))
    if (inline !== undefined) value = arg.slice(inline.length + 1)
  })
  return value
}

function hasEntry(dir: string, names: string[]): boolean {
  return names.some((name) => fs.existsSync(path.join(dir, name)))
}

/** Nearest folder, from `start` up to the filesystem root, that holds one of `names`. */
function walkUpTo(start: string, names: string[]): string | null {
  let dir = start
  for (;;) {
    if (hasEntry(dir, names)) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Returns the folder where the tool writes its lockfile, or null if npm cannot tell.
 * npm: ask `npm prefix`, because npm workspaces put the lockfile in the root.
 * pnpm: start at `--dir` or `-C`; the nearest folder up with `pnpm-workspace.yaml`
 * wins; else the nearest folder up with `package.json`; else the start folder.
 * yarn: the current folder (not verified for subfolders).
 */
export async function findLockfileDir(
  tool: Tool,
  toolArgs: string[],
  cwd: string,
): Promise<string | null> {
  if (tool === 'npm') return runNpmPrefix(toolArgs)
  if (tool === 'pnpm') {
    const dir = lastFlagValue(toolArgs, ['--dir', '-C'])
    const start = dir === undefined ? cwd : path.resolve(cwd, dir)
    return walkUpTo(start, ['pnpm-workspace.yaml']) ?? walkUpTo(start, ['package.json']) ?? start
  }
  return cwd
}

/** A fixed pointer to the tool's own audit. AuPM reads no advisory data. */
function auditPointer(tool: Tool): string {
  return (
    `Known advisories: run \`${tool} audit\` (source: npm, GitHub Advisory Database). ` +
    'AuPM does not check advisories yet.'
  )
}

/**
 * Requests a lockfile attestation after a successful install-like npm
 * command and prints the lockfile summary (`summaryLines`): the four counts,
 * then the donation made or the donation on offer. Never throws: a failed
 * donation or a failed summary request logs one line here and lets the
 * caller keep npm's own exit code.
 */
export async function printPostInstallSummary(
  tool: Tool,
  lockfileDir: string,
  lockfileName: string,
  allowDonation: boolean,
  attestOutPath?: string,
): Promise<void> {
  const lockfilePath = path.join(lockfileDir, lockfileName)
  if (!fs.existsSync(lockfilePath)) {
    console.log(
      `aupm: no ${lockfileName} in ${lockfileDir} (the folder that ${tool} used). ` +
        'AuPM prints no review summary.',
    )
    return
  }
  if (lockfileDir !== process.cwd()) {
    console.log(`aupm: the review summary counts ${lockfilePath}.`)
  }

  let outcome: AttestLockfileOutcome
  try {
    outcome = await attestLockfileTool.handler({ lockfilePath, allowDonation })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const paid = allowDonation ? ' No donation was confirmed.' : ''
    console.log(
      `aupm: the install worked. AuPM could not get the review summary: ${reason}.${paid} ` +
        'Try again later.',
    )
    return
  }

  const settlement = outcome.status === 'attested' ? outcome.settlement : null
  const counts = outcomeCounts(outcome)
  const { donationFailure } = outcome
  const input = {
    counts,
    donate: allowDonation,
    settlement,
    hasDonorKey: donorKeyExists(),
    donationFailed: donationFailure !== undefined,
    multiplier: resolveMultiplier(),
    payees: outcome.payees,
  }
  summaryLines(input).forEach((line, index) => {
    console.log(`aupm: ${line}`)
    if (index === 0) console.log(`aupm: ${auditPointer(tool)}`)
  })
  if (donationFailure) console.log(`aupm: ${donationFailure.reason}`)

  if (attestOutPath && 'attestation' in outcome && outcome.attestation !== undefined) {
    fs.writeFileSync(attestOutPath, JSON.stringify(outcome.attestation, null, 2))
    console.log(`aupm: attestation written to ${attestOutPath}`)
  }
}

/**
 * Runs `aupm [pnpm|npx|yarn] <args>` end to end: strips AuPM's own flags, runs the
 * tool against the AuPM registry with its argv and exit code passed through
 * unchanged, and — only after a successful install-like command — prints
 * the lockfile summary. A malformed `AUPM_DONATE` or config file exits 2
 * before the tool runs. npx has no lockfile and no donation, so the AuPM flags
 * exit 2 before anything runs.
 */
export async function runWrapper(tool: Tool, argv: string[]): Promise<number> {
  const { npmArgs, donateFlag, attestOutPath } = parseNpmArgv(argv)
  if (tool === 'npx' && npmArgs.length !== argv.length) {
    console.error(
      'aupm: npx has no lockfile, so --donate, --no-donate and --attest-out do not apply. ' +
        'To pass a flag to the program, put it after `--`.',
    )
    return 2
  }
  let allowDonation = false
  if (tool !== 'npx') {
    try {
      allowDonation = resolveDonate(donateFlag).value
      if (allowDonation) resolveMultiplier()
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error
      console.error(`aupm: ${error.message} The command did not run.`)
      return 2
    }
  }
  if (tool === 'yarn') {
    const problem = await yarnClassicProblem(npmArgs)
    if (problem !== null) {
      console.error(`aupm: ${problem}`)
      return 2
    }
  }
  const exitCode = await runToolProcess(tool, npmArgs)
  const lockfileName = LOCKFILE_NAMES[tool]
  if (exitCode === 0 && lockfileName !== null && isInstallLike(npmArgs, tool)) {
    const lockfileDir = await findLockfileDir(tool, npmArgs, process.cwd())
    if (lockfileDir === null) {
      console.log(
        `aupm: AuPM could not find the folder that ${tool} used. AuPM prints no review summary.`,
      )
    } else {
      await printPostInstallSummary(tool, lockfileDir, lockfileName, allowDonation, attestOutPath)
    }
  }
  return exitCode
}
