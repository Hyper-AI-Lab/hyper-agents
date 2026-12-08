// The environment of the pin fetch (gate.devPin): FUJI pull request 248 review.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pinGitEnv } from '../src/runtime/lib/pin.mjs'

test('a token for the pin fetch goes to github.com only, through the environment, and git never prompts', () => {
  const github = pinGitEnv('https://github.com/o/r.git', { env: { PAACM_PIN_TOKEN: 'secret' }, gitconfig: '/x' })
  const keys = Object.entries(github).filter(([k]) => k.startsWith('GIT_CONFIG_KEY_')).map(([, v]) => v)
  assert.ok(keys.includes('http.https://github.com/.extraheader'))
  assert.equal(github.GIT_TERMINAL_PROMPT, '0')
  const encoded = Buffer.from('x-access-token:secret').toString('base64')
  assert.ok(Object.values(github).some((v) => v.includes(encoded)))
  for (const url of ['https://example.com/o/r.git', 'file:///srv/dev/.git']) {
    const other = pinGitEnv(url, { env: { PAACM_PIN_TOKEN: 'secret', GITHUB_TOKEN: 'secret' }, gitconfig: '/x' })
    assert.ok(!JSON.stringify(other).includes(encoded), url)
    assert.equal(other.GIT_TERMINAL_PROMPT, '0')
  }
  const none = pinGitEnv('https://github.com/o/r.git', { env: {}, gitconfig: '/x' })
  assert.ok(!Object.values(none).some((v) => String(v).includes('extraheader')))
})
