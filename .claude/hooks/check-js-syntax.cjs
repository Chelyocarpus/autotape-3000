#!/usr/bin/env node
'use strict';
// PostToolUse hook (matcher: Edit|Write): runs `node --check` on any .js file
// Claude just edited, so a syntax error is caught the instant it's
// introduced instead of at the next manual test run. .cjs extension is
// deliberate — this project's package.json sets "type": "module", and this
// script needs plain CommonJS (require) regardless of that setting.
//
// Robustness / pitfalls guarded against:
// - Malformed/empty stdin (no valid hook payload): exits 0 (no-op) rather
//   than throwing, so a hook-protocol change never breaks edits.
// - Non-.js files (this repo also has .json/.css/.md files edited via the
//   same Edit/Write tools): skipped rather than fed to `node --check`.
// - Shell injection / path-with-spaces: the file path is passed as a single
//   execFileSync argv element, never interpolated into a shell string —
//   this repo's own path ("Airline Tycoon Vibe Edition") already has a
//   space in it.
const { execFileSync } = require('child_process');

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
  if (!filePath || !filePath.endsWith('.js')) process.exit(0);

  try {
    execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
  } catch (err) {
    const detail = (err.stderr || err.stdout || Buffer.from(String(err.message))).toString().trim();
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: `node --check failed for ${filePath}:\n${detail}`,
    }));
  }
});
