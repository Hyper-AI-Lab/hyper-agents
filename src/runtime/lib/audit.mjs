// The protected-path audit. It catches edits that bypassed the protect hook,
// for example through shell commands.
//   - Test files changed since the approved test baseline are violations: the
//     writer must undo them or escalate (the gate fails with exit 4). A test
//     file the task never changed is not one when its blob is the blob at the
//     commit in gate.devPin, which the gate fetches itself. "Never changed"
//     means no commit between the baseline and HEAD, on any parent, changed it,
//     except commits that are in the pinned commit's own history (dev work from
//     before the pin). Remote-tracking refs prove nothing: the writer can make
//     them. No pin, a bad pin, a fetch that fails or times out, or a history
//     git cannot list leaves this rule strict. A file the task changed, or one
//     that is not that blob, stays a violation.
//   - The gate's own configuration (the check manifest and .agent/paacm.json, which
//     holds the protect patterns and the retry cap) changed since the approved
//     test baseline is a violation too: weakening a check or emptying the test
//     patterns would otherwise pass the gate. A change the human approved is
//     followed by paacm task reopen-tests (which the human confirms) and a new
//     paacm task approve-tests.
//   - Other executable configuration changed since the task started is reported
//     as a warning: such edits pass through the IDE's approval prompt, and the
//     completion report must account for each one. Each warning has an origin:
//     "task" for a change the task made itself (its own commits, a merge's
//     conflict resolution, a branch merged locally, uncommitted edits), "merge"
//     for one that arrived only by merging commits a remote-tracking branch has.
//     The origin is context for the report (where was it reviewed?), never an
//     exemption: git cannot tell who made a remote-tracking ref.
import { CONFIG_PATH, isProtectedConfig, isProtectedTest } from './config.mjs'
import { blobHash, changedSince, commitExists, ownChangesSince, taskChangedPaths } from './git.mjs'
import { openDevPin } from './pin.mjs'
import { CASE_INSENSITIVE_FS, matchesAny } from './glob.mjs'

const GATE_CONFIG = ['.agent/checks.conf', CONFIG_PATH]

const isTaskFile = (p) => p === '.agent/tasks' || p.startsWith('.agent/tasks/')

export function auditTask(projectDir, config, state) {
  const result = { violations: [], warnings: [], baseline: null }
  if (!state) return result
  if (state.testsApprovedAt) {
    if (!commitExists(projectDir, state.testsApprovedAt)) {
      result.violations.push({ path: '(baseline)', kind: 'tests', detail: `the approved test baseline ${state.testsApprovedAt} no longer exists (rewritten history); after the human re-approves the tests, run paacm task reopen-tests --reason "<what they approved>" and then paacm task approve-tests` })
    } else {
      result.baseline = state.testsApprovedAt
      const changed = changedSince(projectDir, state.testsApprovedAt)
      const tests = []
      for (const p of changed) {
        if (isTaskFile(p)) continue
        if (matchesAny(p, GATE_CONFIG, { ignoreCase: CASE_INSENSITIVE_FS })) result.violations.push({ path: p, kind: 'config' })
        else if (isProtectedTest(p, config)) tests.push(p)
      }
      const pin = tests.length && config.gate && config.gate.devPin ? openDevPin(config.gate.devPin) : null
      try {
        const trusted = pin && pin.status === 'ok' ? pin.ancestors() : null
        const own = trusted ? taskChangedPaths(projectDir, state.testsApprovedAt, tests, trusted) : null
        for (const p of tests) {
          if (own && !own.has(p)) {
            const head = blobHash(projectDir, 'HEAD', p)
            const pinned = pin.hash(p)
            if (head && pinned && head === pinned) continue
          }
          result.violations.push({ path: p, kind: 'tests' })
        }
      } finally {
        if (pin) pin.close()
      }
    }
  }
  if (state.baseCommit && commitExists(projectDir, state.baseCommit)) {
    const flagged = new Set(result.violations.map((v) => v.path))
    const changedConfig = changedSince(projectDir, state.baseCommit).filter((p) => !isTaskFile(p) && !flagged.has(p) && isProtectedConfig(p, config))
    const own = changedConfig.length ? ownChangesSince(projectDir, state.baseCommit) : new Set()
    for (const p of changedConfig) result.warnings.push({ path: p, kind: 'config', origin: own.has(p) ? 'task' : 'merge' })
  }
  return result
}
