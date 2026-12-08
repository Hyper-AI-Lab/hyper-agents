// The commit named by gate.devPin. The gate fetches that URL itself. It does
// not read origin/dev, or any other ref in the project: the writer can create
// those. A missing pin, a pin that is not a URL plus a 40-character commit, or
// a fetch that fails or runs out of time means the audit keeps its strict rule.
//
// The fetch takes the commits and trees only, no file contents (the audit needs
// file hashes and commit ids): on the FUJI repository 3.8 MB in 2 seconds instead
// of 731 MB in 41. It uses an empty git configuration, so the developer's own
// settings never reach it, and never prompts. A repository that needs a login is read
// with a token from the environment (PAACM_PIN_TOKEN, else GITHUB_TOKEN or
// GH_TOKEN), sent only to https://github.com/ and never written to a file or a
// command line. Without a token the fetch of a private repository fails and the
// rule stays strict.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { git } from './git.mjs'

export const DEV_PIN_RE = /^(file:\/\/\S+|https:\/\/\S+)#([0-9a-f]{40})$/

const GITHUB = 'https://github.com/'
const DEFAULT_TIMEOUT_MS = 30_000

// The environment of the pin's git commands. Git reads configuration from
// GIT_CONFIG_COUNT/KEY/VALUE, so the token is not in the process arguments, where
// other users of the machine could read it. A transfer slower than 1000 bytes a
// second for 10 seconds is dropped, so that git's helper process ends together
// with the fetch that timed out.
export function pinGitEnv(url, { env = process.env, gitconfig } = {}) {
  const config = [
    ['http.lowSpeedLimit', '1000'],
    ['http.lowSpeedTime', '10'],
  ]
  const token = env.PAACM_PIN_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN
  if (token && url.startsWith(GITHUB)) {
    config.push([`http.${GITHUB}.extraheader`, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`])
  }
  const out = {
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    SSH_ASKPASS: 'true',
    GIT_CONFIG_COUNT: String(config.length),
  }
  config.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = key
    out[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return out
}

export function openDevPin(pin, { timeoutMs = Number(process.env.PAACM_PIN_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS } = {}) {
  const none = (status) => ({ status, hash() { return null }, ancestors() { return null }, close() {} })
  if (pin == null || pin === '') return none('absent')
  const match = DEV_PIN_RE.exec(pin)
  if (!match) return none('invalid')
  const root = mkdtempSync(path.join(tmpdir(), 'paacm-pin-'))
  const close = () => {
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const dir = path.join(root, 'repo')
    const gitconfig = path.join(root, 'empty.gitconfig')
    mkdirSync(dir)
    writeFileSync(gitconfig, '')
    const env = pinGitEnv(match[1], { gitconfig })
    git(dir, ['init', '-q'], { env })
    const fetched = git(dir, ['-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-tags', '--filter=blob:none', match[1], match[2]], { allowFail: true, env, timeout: timeoutMs })
    if (!fetched.ok) {
      close()
      return none('unread')
    }
    let history
    return {
      status: 'ok',
      hash(rel) {
        const r = git(dir, ['rev-parse', '--verify', '--quiet', `FETCH_HEAD:${rel}`], { allowFail: true, env })
        const hash = r.ok ? r.stdout.trim() : ''
        return hash || null
      },
      // The ids of the pinned commit and every commit before it: the commits
      // that reached dev before the pin. null when git cannot list them.
      ancestors() {
        if (history === undefined) {
          const r = git(dir, ['rev-list', 'FETCH_HEAD'], { allowFail: true, env, timeout: timeoutMs })
          history = r.ok ? new Set(r.stdout.split('\n').filter(Boolean)) : null
        }
        return history
      },
      close,
    }
  } catch {
    close()
    return none('unread')
  }
}
