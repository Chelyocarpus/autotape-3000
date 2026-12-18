#!/usr/bin/env node
'use strict';
// Stop hook: runs only the tests that depend on the TypeScript files changed in the working tree
// (`vitest related --run`), ONCE, when Claude finishes a turn. Sits beside typecheck-on-stop.cjs and
// follows the same rules, for the same reason: a change takes several edits, so checking after each
// one would fail on half-finished work.
//
// What runs: every changed or new `src/**/*.ts(x)` file that still exists is passed to
// `vitest related`, which runs the tests that import it, directly or through other modules. A
// changed test file runs itself. Nothing relevant changed -> nothing runs.
//
// Robustness / pitfalls guarded against:
// - Blocking forever: a failing run exits 2, which makes Claude keep working and try again. The next
//   Stop arrives with `stop_hook_active: true`; then the result is only reported to the user (a
//   systemMessage, exit 0). A failure Claude cannot fix costs one retry, never a loop.
// - A hang: the run has a hard timeout. A timeout is reported as "not verified" (exit 0, no stamp),
//   never as a pass and never as a failure.
// - Re-running an unchanged tree every turn: after a passing run the hook stores a fingerprint (path,
//   size, mtime of each changed file) in the OS temp folder and skips while it is the same. A failed,
//   timed-out or unfinished run stores nothing, so it runs again next time.
// - Unbounded work: the number of files is capped (MAX_FILES). Past the cap the whole suite runs
//   instead of a huge argument list, still under the same timeout.
// - A deleted file: skipped (it no longer exists, and `vitest related` has nothing to trace from it).
// - File names reaching a shell or an option parser: no shell is used. Vitest's entry script runs
//   under `node` with an argument array, and only paths matching `src/….ts(x)` are passed, so a name
//   can neither be interpreted by a shell nor start with `-` and look like an option.
// - No related tests: `--passWithNoTests`, so "nothing to run" is a pass, not an error.
// - git unavailable or erroring: the changed files cannot be listed, so the whole suite runs (the
//   safe direction) and no fingerprint is stored.
// - Malformed/empty stdin (a hook-protocol change): exits 0, so the hook never blocks on a payload
//   it does not understand.
// - Flooding Claude with output: colour codes are turned off and the report is cut to
//   MAX_REPORT_CHARS.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const VITEST = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const TEST_TIMEOUT_MS = 150_000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_REPORT_CHARS = 4_000;
const MAX_FILES = 200;
const STAMP_FILE = path.join(
  os.tmpdir(),
  `autotape3000-tests-${crypto.createHash('sha1').update(ROOT).digest('hex').slice(0, 8)}.stamp`
);

/** Changed paths (repo-relative, forward slashes) per `git status`, or null if git fails. */
function changedFiles() {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS
    });
    const entries = out.split('\0').filter(Boolean);
    const files = [];
    for (let i = 0; i < entries.length; i++) {
      const status = entries[i].slice(0, 2);
      files.push(entries[i].slice(3));
      // A rename or copy is followed by one more entry: the path it came from.
      if (status[0] === 'R' || status[0] === 'C') i++;
    }
    return files.map((f) => f.replace(/\\/g, '/'));
  } catch {
    return null;
  }
}

/** Source files whose tests are worth running: src/**.ts(x) that still exist. */
const isTestable = (f) => /^src\/.+\.tsx?$/.test(f) && fs.existsSync(path.join(ROOT, f));

function fingerprint(files) {
  return [...files]
    .sort()
    .map((f) => {
      try {
        const st = fs.statSync(path.join(ROOT, f));
        return `${f}:${st.size}:${Math.trunc(st.mtimeMs)}`;
      } catch {
        return `${f}:gone`;
      }
    })
    .join('|');
}

const readStamp = () => {
  try { return fs.readFileSync(STAMP_FILE, 'utf8'); } catch { return null; }
};
const writeStamp = (value) => {
  try { fs.writeFileSync(STAMP_FILE, value); } catch { /* a missing stamp only costs a re-run */ }
};

/** Runs vitest. `files` null = whole suite. Returns { ok: true } | { timedOut: true } | { ok: false, output }. */
function run(files) {
  const args = files === null
    ? [VITEST, 'run', '--passWithNoTests']
    : [VITEST, 'related', '--run', '--passWithNoTests', ...files];
  try {
    execFileSync(process.execPath, args, {
      cwd: ROOT,
      stdio: 'pipe',
      timeout: TEST_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', CI: '1' }
    });
    return { ok: true };
  } catch (err) {
    if (err && (err.code === 'ETIMEDOUT' || err.killed)) return { timedOut: true };
    const output = (err.stdout ? err.stdout.toString() : '') + (err.stderr ? err.stderr.toString() : '');
    return { ok: false, output };
  }
}

function clip(text) {
  const t = text.trim();
  // Failures are listed at the end of vitest's output, so keep the tail when cutting.
  return t.length > MAX_REPORT_CHARS ? `... (cut, run the tests for the rest)\n${t.slice(-MAX_REPORT_CHARS)}` : t;
}

const notifyUser = (message) => process.stdout.write(`${JSON.stringify({ systemMessage: message })}\n`);

/** Decides and reports; returns the exit code. Never calls process.exit, so output is flushed. */
function main(input) {
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    return 0;
  }
  const alreadyRetried = Boolean(payload && payload.stop_hook_active);

  if (!fs.existsSync(VITEST)) {
    notifyUser('Tests not run: vitest is not installed here (run pnpm install).');
    return 0;
  }

  const changed = changedFiles();
  let files = null; // null = whole suite
  let stamp = null;
  if (changed !== null) {
    const relevant = changed.filter(isTestable);
    if (relevant.length === 0) return 0;
    stamp = fingerprint(relevant);
    if (readStamp() === stamp) return 0;
    files = relevant.length > MAX_FILES ? null : relevant;
  }

  const result = run(files);
  if (result.timedOut) {
    notifyUser(`Tests not verified: the run took longer than ${TEST_TIMEOUT_MS / 1000}s.`);
    return 0;
  }
  if (!result.ok) {
    const report = `Tests failed (${files === null ? 'whole suite' : `${files.length} changed file(s) and what depends on them`}):\n${clip(result.output)}`;
    if (alreadyRetried) {
      // Already asked once this turn: tell the user instead of looping.
      notifyUser(`Tests still fail after a retry. ${report}`);
      return 0;
    }
    process.stderr.write(`${report}\n\nThe related tests run once, when you finish. Fix these failures.\n`);
    return 2;
  }
  if (stamp !== null) writeStamp(stamp);
  return 0;
}

let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => { process.exitCode = main(input); });
