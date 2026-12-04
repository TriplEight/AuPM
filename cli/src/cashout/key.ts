// cli/src/cashout/key.ts
//
// The maintainer EVM signing phrase: env AUPM_MAINTAINER_EVM_MNEMONIC, else the key file
// `$XDG_CONFIG_HOME/aupm/maintainer-evm.key` (mode 0600).
//
// WARNING: never print the phrase. Error messages name the path only.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MAINTAINER_EVM_MNEMONIC_ENV = 'AUPM_MAINTAINER_EVM_MNEMONIC'

export function maintainerKeyFilePath(env: NodeJS.ProcessEnv): string {
  const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(configHome, 'aupm', 'maintainer-evm.key')
}

function checkPhrase(value: string, where: string): string {
  const words = value.split(/\s+/).filter(Boolean)
  if (words.length !== 12 && words.length !== 24) {
    throw new Error(`${where} must hold a BIP-39 phrase of 12 or 24 words`)
  }
  return words.join(' ')
}

/** Returns the phrase from env or the key file. Throws when none exists or the mode is wide. */
export function loadMaintainerMnemonic(env: NodeJS.ProcessEnv): string {
  const fromEnv = env[MAINTAINER_EVM_MNEMONIC_ENV]
  if (fromEnv) return checkPhrase(fromEnv, `env ${MAINTAINER_EVM_MNEMONIC_ENV}`)
  const file = maintainerKeyFilePath(env)
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new Error(
      `No EVM key found. Set ${MAINTAINER_EVM_MNEMONIC_ENV}, or put the phrase in ${file}.`,
    )
  }
  if (process.platform !== 'win32' && (stat.mode & 0o177) !== 0) {
    const mode = (stat.mode & 0o777).toString(8).padStart(4, '0')
    throw new Error(`key file ${file} has mode ${mode}, wider than 0600. Fix: chmod 600 ${file}`)
  }
  return checkPhrase(fs.readFileSync(file, 'utf8'), `key file ${file}`)
}
