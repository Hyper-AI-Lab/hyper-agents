// The audit says which protected configuration arrived through a merge, so a
// report can say where each change was reviewed instead of claiming approvals
// for changes the task never made. Every such change is still a warning the
// report accounts for, and violations stay strict: a merge cannot bring in a
// change to an approved test.
import assert from 'node:assert/strict'
import net from 'node:net'
import path from 'node:path'
import { test } from 'node:test'
import { commitAll, git, read, repo, runtime, tempDir, writeFiles } from './helpers.mjs'

const pass = 'node -e "process.exit(0)"'
const files = {
  '.agent/checks.conf': `quick|unit|${pass}\n`,
  '.github/workflows/ci.yml': 'a\n',
  '.github/workflows/c.yml': 'x\n',
  'src/a.js': 'a\n',
  'test/a.test.js': 'ok\n',
}

function mergeWithConflict(dir, branch) {
  try {
    git(dir, 'merge', '-q', '--no-edit', branch)
  } catch {
    // A conflict: the test resolves it and commits the merge.
  }
}

// A remote holding a branch `dev` with other people's work, fetched as origin/dev.
function remoteWithDev(t, dir, main) {
  const remote = path.join(tempDir(t), 'origin.git')
  git(dir, 'init', '-q', '--bare', remote)
  git(dir, 'remote', 'add', 'origin', remote)
  git(dir, 'switch', '-q', '-c', 'dev')
  const work = async (changes) => {
    await writeFiles(dir, changes)
    const sha = commitAll(dir, 'dev work')
    git(dir, 'push', '-q', 'origin', 'dev')
    git(dir, 'switch', '-q', main)
    git(dir, 'branch', '-q', '-D', 'dev')
    git(dir, 'fetch', '-q', 'origin')
    return sha
  }
  // The pin of a commit of that dev branch, as the team's pin names a commit of its dev.
  work.pin = (sha) => `file://${remote}#${sha}`
  return work
}

test('the audit tells configuration changed by a merge from the task’s own changes', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  await remoteWithDev(t, dir, main)({ '.github/workflows/merged.yml': 'dev\n', '.github/workflows/c.yml': 'dev\n' })
  assert.equal(runtime(dir, 'task', 'start', '--slug', 'm', '--route', 'STANDARD', '--summary', 'x').code, 0)
  await writeFiles(dir, { '.github/workflows/ci.yml': 'own\n', '.github/workflows/c.yml': 'main\n' })
  commitAll(dir, 'own work')
  mergeWithConflict(dir, 'origin/dev')
  await writeFiles(dir, { '.github/workflows/c.yml': 'resolved\n' })
  commitAll(dir, 'merge dev')
  await writeFiles(dir, { '.cursor/hooks.json': '{}\n' })

  const json = JSON.parse(runtime(dir, 'audit', '--json').stdout)
  const origins = Object.fromEntries(json.warnings.map((w) => [w.path, w.origin]))
  assert.deepEqual(origins, {
    '.cursor/hooks.json': 'task',
    '.github/workflows/c.yml': 'task',
    '.github/workflows/ci.yml': 'task',
    '.github/workflows/merged.yml': 'merge',
  })
  const text = runtime(dir, 'audit').stdout
  assert.match(text, /WARN \.github\/workflows\/ci\.yml: protected configuration changed in this task\n/)
  assert.match(text, /WARN \.github\/workflows\/merged\.yml: protected configuration changed in this task, through a merge/)
  assert.doesNotMatch(text, /NOTE/)
  assert.match(text, /Audit clean \(4 configuration warning\(s\), 1 of them through a merge\)/)
  assert.match(runtime(dir, 'gate').stdout, /WARN protected configuration changed in this task, through a merge: \.github\/workflows\/merged\.yml/)
})

// A commit the gate fetches itself. Not origin/dev: the writer can make that ref.
async function devPin(t, files) {
  const dir = tempDir(t, 'paacm-pin-')
  git(dir, 'init', '-q')
  await writeFiles(dir, files)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'pin')
  const sha = git(dir, 'rev-parse', 'HEAD')
  return `file://${dir}/.git#${sha}`
}

async function withPin(dir, pin) {
  await writeFiles(dir, { '.agent/paacm.json': `${JSON.stringify({ gate: { devPin: pin } })}\n` })
  commitAll(dir, 'pin the dev commit')
}

test('a test file taken from the pinned dev commit, and never touched by the task, is not a violation', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  const dev = remoteWithDev(t, dir, main)
  await withPin(dir, dev.pin(await dev({ 'test/a.test.js': 'from-dev\n' })))
  assert.equal(runtime(dir, 'task', 'start', '--slug', 'p', '--route', 'STANDARD', '--summary', 'x').code, 0)
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'origin/dev')
  const r = runtime(dir, 'gate')
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /PROTECTED test\/a\.test\.js/)
})

test('a test file the task itself changed stays a violation when it matches the pin', async (t) => {
  const dir = await repo(t, { files })
  const pin = await devPin(t, { 'test/a.test.js': 'from-dev\n' })
  await withPin(dir, pin)
  runtime(dir, 'task', 'start', '--slug', 'w', '--route', 'STANDARD', '--summary', 'x')
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  await writeFiles(dir, { 'test/a.test.js': 'from-dev\n' })
  commitAll(dir, 'task edit')
  const r = runtime(dir, 'gate')
  assert.equal(r.code, 4, r.out)
  assert.match(r.out, /PROTECTED test\/a\.test\.js/)
})

test('origin/dev does not exempt a test file when the pin is missing or cannot be read', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  runtime(dir, 'task', 'start', '--slug', 'n', '--route', 'STANDARD', '--summary', 'x')
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  await remoteWithDev(t, dir, main)({ 'test/a.test.js': 'from-dev\n' })
  git(dir, 'merge', '-q', '--no-edit', 'origin/dev')
  const missing = runtime(dir, 'gate')
  assert.equal(missing.code, 4, missing.out)
  assert.match(missing.out, /PROTECTED test\/a\.test\.js/)

  const unread = `file://${tempDir(t, 'paacm-absent-')}/no-such.git#${'a'.repeat(40)}`
  await withPin(dir, unread)
  const failed = runtime(dir, 'gate')
  assert.equal(failed.code, 4, failed.out)
  assert.match(failed.out, /PROTECTED test\/a\.test\.js/)
})

test('a test file that differs from the pinned dev commit stays a violation', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  await withPin(dir, await devPin(t, { 'test/a.test.js': 'other\n' }))
  runtime(dir, 'task', 'start', '--slug', 'd', '--route', 'STANDARD', '--summary', 'x')
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  await remoteWithDev(t, dir, main)({ 'test/a.test.js': 'from-dev\n' })
  git(dir, 'merge', '-q', '--no-edit', 'origin/dev')
  const r = runtime(dir, 'gate')
  assert.equal(r.code, 4, r.out)
  assert.match(r.out, /PROTECTED test\/a\.test\.js/)
})

test('a merge cannot bring in a change to an approved test', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  git(dir, 'switch', '-q', '-c', 'side')
  await writeFiles(dir, { 'test/a.test.js': 'weakened\n' })
  commitAll(dir, 'side edit')
  git(dir, 'switch', '-q', main)
  runtime(dir, 'task', 'start', '--slug', 'v', '--route', 'STANDARD', '--summary', 'x')
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  git(dir, 'merge', '-q', '--no-edit', 'side')
  const r = runtime(dir, 'gate')
  assert.equal(r.code, 4, r.out)
  assert.match(r.out, /PROTECTED test\/a\.test\.js/)
})

test('a branch the writer made and merged itself does not turn its own changes into merge notes', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  assert.equal(runtime(dir, 'task', 'start', '--slug', 's', '--route', 'STANDARD', '--summary', 'x').code, 0)
  git(dir, 'switch', '-q', '-c', 'side')
  await writeFiles(dir, { '.github/workflows/ci.yml': 'weakened\n', '.claude/settings.json': '{}\n' })
  commitAll(dir, 'side work')
  git(dir, 'switch', '-q', main)
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'side')
  const origins = Object.fromEntries(JSON.parse(runtime(dir, 'audit', '--json').stdout).warnings.map((w) => [w.path, w.origin]))
  assert.deepEqual(origins, { '.claude/settings.json': 'task', '.github/workflows/ci.yml': 'task' })
})

test('a remote-tracking ref the writer makes itself does not exempt its own change from the report', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  assert.equal(runtime(dir, 'task', 'start', '--slug', 'f', '--route', 'STANDARD', '--summary', 'x').code, 0)
  await writeFiles(dir, { 'src/a.js': 'own\n' })
  commitAll(dir, 'own work')
  git(dir, 'switch', '-q', '-c', 'side', 'HEAD~1')
  await writeFiles(dir, { '.github/workflows/ci.yml': 'weakened\n' })
  const side = commitAll(dir, 'side work')
  git(dir, 'switch', '-q', main)
  git(dir, 'merge', '-q', '--no-edit', 'side')
  git(dir, 'update-ref', 'refs/remotes/origin/side', side)
  assert.match(runtime(dir, 'audit').stdout, /WARN \.github\/workflows\/ci\.yml: protected configuration changed in this task/)
  await writeFiles(dir, { 'src/a.js': 'own again\n' })
  const review = await read(dir, runtime(dir, 'task', 'review-input').stdout.trim())
  assert.match(review, /\.github\/workflows\/ci\.yml: protected configuration changed in this task/)
  assert.doesNotMatch(review, /reviewed there|not part of this change/)
})

// Review of the first pin version (Etienne, FUJI pull request 248). The first,
// the third and the fourth failed before the fixes; the second keeps a case that
// the old rule already refused.

test('a change the writer made on another branch and merged without fast-forward stays a violation, with or without a remote-tracking ref', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  const dev = remoteWithDev(t, dir, main)
  await withPin(dir, dev.pin(await dev({ 'test/a.test.js': 'from-dev\n' })))
  assert.equal(runtime(dir, 'task', 'start', '--slug', 'o', '--route', 'STANDARD', '--summary', 'x').code, 0)
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  git(dir, 'switch', '-q', '-c', 'side')
  await writeFiles(dir, { 'test/a.test.js': 'from-dev\n' })
  const side = commitAll(dir, 'the same bytes as the pin, in the writer’s own commit')
  git(dir, 'switch', '-q', main)
  await writeFiles(dir, { 'src/a.js': 'own\n' })
  commitAll(dir, 'own work')
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'side')
  const local = runtime(dir, 'gate')
  assert.equal(local.code, 4, local.out)
  assert.match(local.out, /PROTECTED test\/a\.test\.js/)
  git(dir, 'update-ref', 'refs/remotes/origin/side', side)
  const pushed = runtime(dir, 'gate')
  assert.equal(pushed.code, 4, pushed.out)
  assert.match(pushed.out, /PROTECTED test\/a\.test\.js/)
})

test('a merge that resolves a test file to the pinned bytes, which neither parent has, stays a violation', async (t) => {
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  const clone = path.join(tempDir(t), 'dev')
  git(dir, 'clone', '-q', dir, clone)
  await writeFiles(clone, { 'test/a.test.js': 'mid\n' })
  const earlier = commitAll(clone, 'dev work')
  await writeFiles(clone, { 'test/a.test.js': 'from-dev\n' })
  const pinned = commitAll(clone, 'dev work, the pinned one')
  await withPin(dir, `file://${clone}/.git#${pinned}`)
  assert.equal(runtime(dir, 'task', 'start', '--slug', 'e', '--route', 'STANDARD', '--summary', 'x').code, 0)
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  git(dir, 'fetch', '-q', `file://${clone}/.git`, 'HEAD')
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', earlier)
  await writeFiles(dir, { 'test/a.test.js': 'from-dev\n' })
  commitAll(dir, `merge ${earlier.slice(0, 7)}, resolved to the pinned bytes`)
  const r = runtime(dir, 'gate')
  assert.equal(r.code, 4, r.out)
  assert.match(r.out, /PROTECTED test\/a\.test\.js/)
  assert.equal(git(dir, 'show', 'HEAD:test/a.test.js'), 'from-dev')
})

test('a pin host that never answers is given up on, and the rule stays strict', async (t) => {
  const server = net.createServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const before = process.env.PAACM_PIN_TIMEOUT_MS
  process.env.PAACM_PIN_TIMEOUT_MS = '2000'
  t.after(() => {
    if (before === undefined) delete process.env.PAACM_PIN_TIMEOUT_MS
    else process.env.PAACM_PIN_TIMEOUT_MS = before
  })
  const dir = await repo(t, { files })
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  await withPin(dir, `https://127.0.0.1:${server.address().port}/team/dev.git#${'b'.repeat(40)}`)
  assert.equal(runtime(dir, 'task', 'start', '--slug', 't', '--route', 'STANDARD', '--summary', 'x').code, 0)
  assert.equal(runtime(dir, 'task', 'approve-tests').code, 0)
  await remoteWithDev(t, dir, main)({ 'test/a.test.js': 'from-dev\n' })
  await writeFiles(dir, { 'src/a.js': 'own\n' })
  commitAll(dir, 'own work, so that the merge is not a fast-forward')
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'origin/dev')
  const started = Date.now()
  const r = runtime(dir, 'gate')
  assert.equal(r.code, 4, r.out)
  assert.match(r.out, /PROTECTED test\/a\.test\.js/)
  assert.ok(Date.now() - started < 30_000, `the gate took ${Date.now() - started} ms`)
})

test('approve-tests tells the human when the task changed gate.devPin, and says nothing when it did not', async (t) => {
  const dir = await repo(t, { files })
  const first = `file://${tempDir(t, 'paacm-first-')}/a.git#${'a'.repeat(40)}`
  const second = `file://${tempDir(t, 'paacm-second-')}/b.git#${'b'.repeat(40)}`
  await withPin(dir, first)
  assert.equal(runtime(dir, 'task', 'start', '--slug', 'c', '--route', 'STANDARD', '--summary', 'x').code, 0)
  const same = runtime(dir, 'task', 'approve-tests')
  assert.equal(same.code, 0, same.out)
  assert.doesNotMatch(same.out, /devPin/)

  const other = await repo(t, { files })
  await withPin(other, first)
  assert.equal(runtime(other, 'task', 'start', '--slug', 'd', '--route', 'STANDARD', '--summary', 'x').code, 0)
  await withPin(other, second)
  const changed = runtime(other, 'task', 'approve-tests')
  assert.equal(changed.code, 0, changed.out)
  assert.match(changed.stdout, new RegExp(`NOTE: gate\\.devPin changed since the task started \\(was ${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, now ${second.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`))
})
