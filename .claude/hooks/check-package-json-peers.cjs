#!/usr/bin/env node
'use strict';
// PostToolUse hook (matcher: Edit|Write): after any edit to package.json,
// runs `pnpm install` (safe/idempotent when nothing actually changed) and
// surfaces any "unmet peer" warnings immediately, instead of only finding
// out when a build breaks later for a reason that doesn't obviously trace
// back to a version bump (see: vite@^8.1.3 silently violating
// electron-vite@5.0.0's peerDependencies.vite range of ^5||^6||^7, which
// went unnoticed at install time and broke Electron path resolution at
// runtime instead).
//
// Robustness / pitfalls guarded against:
// - Malformed/empty stdin (no valid hook payload): exits 0 (no-op) rather
//   than throwing, so a hook-protocol change never breaks edits.
// - Non-package.json files: skipped — this hook only fires for edits whose
//   file_path basename is exactly "package.json" (any package.json in the
//   repo, not just the root one, since a future workspace package would
//   want the same check).
// - pnpm's warning wording/format has changed across versions — this
//   greps case-insensitively for the substring "peer" rather than matching
//   a specific fixed message, so it degrades gracefully (reports the
//   surrounding line) instead of silently matching nothing on a pnpm
//   version this hook wasn't written against.
// - Non-blocking by design: an unmet peer is a strong signal, not
//   necessarily a hard error (some are pre-existing and accepted) — this
//   hook always exits 0 and only *surfaces* the warning as hook output for
//   the calling session to weigh, rather than blocking the edit outright.
// - Slow installs (e.g. a real version bump that needs to fetch/link new
//   packages): the timeout in settings.json must stay generous — this is
//   not a fast no-op check in that case.
const { execFileSync } = require('child_process');
const path = require('path');

let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    process.exit(0);
  }

  const filePath = payload && payload.tool_input && payload.tool_input.file_path;
  if (!filePath || path.basename(filePath) !== 'package.json') process.exit(0);

  let output = '';
  try {
    output = execFileSync('pnpm', ['install'], {
      cwd: path.join(__dirname, '..', '..'),
      stdio: 'pipe',
      shell: process.platform === 'win32'
    }).toString();
  } catch (err) {
    // `pnpm install` itself failing (e.g. a genuinely broken version range)
    // is worth surfacing too, not just peer warnings.
    output = (err.stdout ? err.stdout.toString() : '') + (err.stderr ? err.stderr.toString() : '');
  }

  const peerLines = output.split('\n').filter((line) => /peer/i.test(line));
  if (peerLines.length > 0) {
    process.stderr.write(
      `Peer dependency warnings after editing ${filePath} — verify these are expected:\n${peerLines.join('\n')}\n`
    );
  }
  process.exit(0);
});
