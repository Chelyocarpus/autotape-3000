#!/usr/bin/env node
'use strict';
// PostToolUse hook (matcher: Edit|Write): runs the project's `tsc --noEmit`
// typecheck scoped to whichever half of the split tsconfig (node vs web)
// the edited file belongs to, so a type error is caught the instant it's
// introduced instead of at the next manual `pnpm run typecheck:*` call.
//
// Robustness / pitfalls guarded against:
// - Malformed/empty stdin (no valid hook payload): exits 0 (no-op) rather
//   than throwing, so a hook-protocol change never breaks edits.
// - Non-.ts/.tsx files (this repo also has .json/.css/.md/.cjs files edited
//   via the same Edit/Write tools): skipped rather than fed to `tsc`.
// - Files outside src/ (e.g. this hook script itself, config files at the
//   repo root): skipped — tsconfig's `include` doesn't cover them anyway,
//   so running tsc would just report the project's normal include-boundary
//   noise, not a real regression from the edit.
// - Shell injection / path-with-spaces: no interpolation of the file path
//   into a shell string — the project command is fixed and the file path
//   is only used to decide *which* fixed command to run, never passed as
//   an argument.
// - Slow full-project typecheck on every keystroke-adjacent edit: this is
//   inherent to `tsc --noEmit` (no per-file incremental mode via the CLI
//   flags this project uses), so the timeout in settings.json must stay
//   generous enough for a full pass on this project's size.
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
  if (!filePath || !/\.tsx?$/.test(filePath)) process.exit(0);

  const normalized = filePath.split(path.sep).join('/');
  if (!normalized.includes('/src/')) process.exit(0);

  const script = normalized.includes('/src/renderer/') ? 'typecheck:web' : 'typecheck:node';

  try {
    execFileSync('pnpm', ['run', script], {
      cwd: path.join(__dirname, '..', '..'),
      stdio: 'pipe',
      shell: process.platform === 'win32'
    });
    process.exit(0);
  } catch (err) {
    const output = (err.stdout ? err.stdout.toString() : '') + (err.stderr ? err.stderr.toString() : '');
    process.stderr.write(`Typecheck (${script}) failed after editing ${filePath}:\n${output}\n`);
    process.exit(2);
  }
});
