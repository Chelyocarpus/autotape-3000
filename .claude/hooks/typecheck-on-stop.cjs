#!/usr/bin/env node
'use strict';
// Stop hook: runs the project's `tsc --noEmit` typechecks ONCE, when Claude finishes a turn,
// instead of after every single edit.
//
// Why not per edit: a change usually takes several edits (add an import, then use it; rename a
// function, then its callers). Checked after each one, the half-finished state fails with false
// errors such as "declared but never read" and blocks the edit that would have fixed it. At the
// end of the turn the change is whole, so a failure is a real one.
//
// Which check runs: only when TypeScript files (or a tsconfig) are changed in the working tree,
// and only the half that covers them (node = src/main, src/preload, src/shared; web =
// src/renderer, src/shared). A change to src/shared, or any other file under src/, runs both.
//
// Robustness / pitfalls guarded against:
// - Blocking forever: a failing check exits 2, which makes Claude keep working and try again. The
//   next Stop arrives with `stop_hook_active: true`; then the result is only reported to the
//   user (a systemMessage, exit 0). So a check Claude cannot fix costs one retry, never a loop.
// - A hang: each `tsc` run has a hard timeout. A timeout is reported as "not verified" (exit 0,
//   no stamp), never as a pass and never as a failure.
// - Re-checking an unchanged tree every turn: after a passing run the hook stores a fingerprint
//   (path, size, mtime of each changed file) in the OS temp folder and skips while it is the same.
//   A failed, timed-out or unfinished run stores nothing, so it is checked again next time.
// - A tree with other people's or older uncommitted TypeScript changes: they are part of the
//   fingerprint too, so they are checked once and then left alone until they change.
// - git unavailable or erroring: the changed files cannot be listed, so both checks run (the
//   safe direction) and no fingerprint is stored.
// - Malformed/empty stdin (a hook-protocol change): exits 0, so the hook never blocks on a
//   payload it does not understand.
// - Shell injection / path-with-spaces: the commands are fixed; file names are never passed to a
//   shell, only used to decide which fixed command to run.
// - Flooding Claude with output: the report is cut to MAX_REPORT_CHARS.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const CHECK_TIMEOUT_MS = 100_000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_REPORT_CHARS = 4_000;
const ALL_SCRIPTS = ['typecheck:node', 'typecheck:web'];
const STAMP_FILE = path.join(
  os.tmpdir(),
  `autotape3000-typecheck-${crypto.createHash('sha1').update(ROOT).digest('hex').slice(0, 8)}.stamp`
);

/** Paths (repo-relative, forward slashes) that `git status` lists as changed, or null if git fails. */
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

const isTypeScript = (f) => /^src\/.+\.tsx?$/.test(f);
const isTsconfig = (f) => /^tsconfig[^/]*\.json$/.test(f);
const isViteConfig = (f) => /^electron\.vite\.config\.[^/]+$/.test(f);

/** The typecheck scripts that cover the given changed files. */
function scriptsFor(files) {
  const scripts = new Set();
  for (const f of files) {
    if (f.startsWith('src/renderer/')) scripts.add('typecheck:web');
    else if (f.startsWith('src/main/') || f.startsWith('src/preload/') || isViteConfig(f)) scripts.add('typecheck:node');
    else ALL_SCRIPTS.forEach((s) => scripts.add(s));
  }
  return ALL_SCRIPTS.filter((s) => scripts.has(s));
}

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
  try { fs.writeFileSync(STAMP_FILE, value); } catch { /* a missing stamp only costs a re-check */ }
};

/** Runs one script. Returns { ok: true } | { timedOut: true } | { ok: false, output }. */
function run(script) {
  try {
    execFileSync('pnpm', ['run', script], {
      cwd: ROOT,
      stdio: 'pipe',
      shell: process.platform === 'win32',
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024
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
  return t.length > MAX_REPORT_CHARS ? `${t.slice(0, MAX_REPORT_CHARS)}\n... (cut, run the typecheck for the rest)` : t;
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

  const changed = changedFiles();
  let scripts = ALL_SCRIPTS;
  let stamp = null;
  if (changed !== null) {
    const relevant = changed.filter((f) => isTypeScript(f) || isTsconfig(f) || isViteConfig(f));
    if (relevant.length === 0) return 0;
    scripts = scriptsFor(relevant);
    stamp = fingerprint(relevant);
    if (readStamp() === stamp) return 0;
  }

  const failures = [];
  const unverified = [];
  for (const script of scripts) {
    const result = run(script);
    if (result.timedOut) unverified.push(script);
    else if (!result.ok) failures.push(`Typecheck (${script}) failed:\n${clip(result.output)}`);
  }

  if (failures.length > 0) {
    if (alreadyRetried) {
      // Already asked once this turn: tell the user instead of looping.
      notifyUser(`Typecheck still fails after a retry. ${clip(failures.join('\n\n'))}`);
      return 0;
    }
    process.stderr.write(`${failures.join('\n\n')}\n\nThe typecheck runs once, when you finish. Fix these errors.\n`);
    return 2;
  }
  if (unverified.length > 0) {
    notifyUser(`Typecheck not verified: ${unverified.join(', ')} took longer than ${CHECK_TIMEOUT_MS / 1000}s.`);
    return 0;
  }
  if (stamp !== null) writeStamp(stamp);
  return 0;
}

let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => { process.exitCode = main(input); });
