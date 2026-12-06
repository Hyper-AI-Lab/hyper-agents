// The commit named by gate.devPin. The gate fetches that URL itself. It does
// not read origin/dev, or any other ref in the project: the writer can create
// those. A missing pin, a pin that is not a URL plus a 40-character commit, or
// a fetch that fails means the audit keeps its strict rule.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { git } from './git.mjs'

export const DEV_PIN_RE = /^(file:\/\/\S+|https:\/\/\S+)#([0-9a-f]{40})$/

const EMPTY_GITCONFIG = path.join(tmpdir(), 'paacm-pin-empty.gitconfig')
writeFileSync(EMPTY_GITCONFIG, '')
const PIN_ENV = { GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG, GIT_CONFIG_NOSYSTEM: '1' }

export function openDevPin(pin) {
  const none = { status: 'absent', hash() { return null }, close() {} }
  if (pin == null || pin === '') return none
  const match = DEV_PIN_RE.exec(pin)
  if (!match) return { status: 'invalid', hash() { return null }, close() {} }
  const dir = mkdtempSync(path.join(tmpdir(), 'paacm-pin-'))
  const close = () => {
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    git(dir, ['init', '-q'], { env: PIN_ENV })
    const fetched = git(dir, ['-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-tags', match[1], match[2]], { allowFail: true, env: PIN_ENV })
    if (!fetched.ok) {
      close()
      return { status: 'unread', hash() { return null }, close() {} }
    }
    return {
      status: 'ok',
      hash(rel) {
        const r = git(dir, ['rev-parse', '--verify', '--quiet', `FETCH_HEAD:${rel}`], { allowFail: true, env: PIN_ENV })
        const hash = r.ok ? r.stdout.trim() : ''
        return hash || null
      },
      close,
    }
  } catch {
    close()
    return { status: 'unread', hash() { return null }, close() {} }
  }
}
