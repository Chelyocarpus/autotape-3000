---
name: run-autotape3000
description: Build, run, and drive the Autotape 3000 Electron app on Windows. Use when asked to start or launch the app, test a change in the real app window, take a screenshot of its UI, click the record button, check window sizing, or interact with the running app.
---

Autotape 3000 is a Windows-only Electron app. Agents drive it with
`.claude/skills/run-autotape3000/driver.mjs`: one command per call, talking to the app over
the Chrome DevTools protocol (renderer on port 9333, main process on 9339). The driver runs
the app in a **throwaway profile** under `%TEMP%\autotape-run`, so it never touches the real
settings, window size or Music folder.

All paths are relative to the repo root.

## Prerequisites

Windows 10/11, Node 22+, pnpm, and the .NET SDK (only to build the media helper).

## Setup and build

```bash
pnpm install
pnpm build:gsmtc-helper   # resources/gsmtc-helper/GsmtcHelper.exe (gitignored, needs the .NET SDK)
pnpm build                # out/main, out/preload, out/renderer - the driver runs this build
```

Rebuild with `pnpm build` after every source change. The driver runs `out/`, not `src/`.

## Run (agent path)

```bash
D=.claude/skills/run-autotape3000/driver.mjs
node $D launch 860 560          # optional W H = a saved window size to start from
node $D shot 01-idle            # -> %TEMP%\autotape-run\shots\01-idle.png (look at it with Read)
node $D click ".record-button-cassette"
node $D eval "document.querySelector('.record-button-cassette').getAttribute('aria-label')"
node $D size 700 480            # prints the size the window actually took
node $D stop                    # kills the process tree, lists any leftovers
```

| command | what it does |
|---|---|
| `launch [W H] [--wizard]` | Fresh isolated profile, start the app, wait until it's ready. Setup wizard is skipped unless `--wizard`. Refuses if already running. |
| `eval "<js>"` | Evaluate in the page and print the JSON result. `await` works. |
| `main "<js>"` | Evaluate in the main process. Use `process.mainModule.require('electron')`. |
| `click "<css>"` | Click the first element matching a selector. |
| `size W H` | Resize the window (the minimum size still applies). |
| `shot [name]` | PNG of the page (no OS frame) into `%TEMP%\autotape-run\shots\`. |
| `status` | PID, profile path, window bounds, minimum size. |
| `stop` | Kill the app and its children, then list leftovers: `repo` lines were started from this checkout, `other` lines are GsmtcHelper/ffmpeg from elsewhere (probably not ours). A recorded PID that no longer belongs to `electron.exe` is never killed. |

Recordings go to `%TEMP%\autotape-run\out`. The app logs to `%TEMP%\autotape-run\app.log`.
Any failure prints `ERROR: ...` and exits with code 1, so check the exit code. If `launch` fails
part way, it kills the app and clears its state itself; just run `launch` again.
`AUTOTAPE_LAUNCH_TIMEOUT_MS` (default 30000) bounds each wait inside `launch`.

Useful selectors: `.record-button-cassette` / `.record-button-disc` (the record button),
`.record-button-key` (the cassette's REC/STOP key), `.record-button-stack` (button plus the
text under it), `[role=status]` (the idle status line), `[role=dialog]` (setup wizard).
Switch the button style with
`eval "localStorage.setItem('autotape-record-style','vinyl'); location.reload()"`.

## Test

```bash
pnpm test               # vitest, 277 tests, 15-45 s
pnpm typecheck:node
pnpm typecheck:web
```

## Gotchas

- **Never launch `electron .` directly for testing.** It uses the real profile in
  `%APPDATA%\autotape3000`, and the app saves window size and theme on startup. The driver
  starts the app through a generated wrapper entry that calls `app.setPath('userData')` first,
  then checks the path through the main process and kills the app if it doesn't match.
- **Overriding `APPDATA` does not isolate the profile.** Electron reads the folder from
  Windows itself, not from the environment variable.
- **`NODE_OPTIONS=--require hook.cjs` can't set the profile either.** The hook runs before
  Electron registers its module, so it fails with `Cannot find module 'electron'`. Backslash
  paths in `NODE_OPTIONS` also lose their backslashes, so use forward slashes.
- **The wrapper's package.json must carry the real version**, or `app.getVersion()` reports
  Electron's version (43.x). The driver copies `name` and `version` from `package.json`.
- **The app reacts to whatever is really playing on the PC** (GSMTC). "Ready to roll", "Paused"
  and the track shown depend on the user's player. Clicking record with nothing playing only
  arms it, so no file is saved.
- **The setup wizard shows on every fresh profile.** `launch` skips it by setting
  `localStorage['autotape-onboarding-done']='1'` and reloading.
- **Reading styles right after a change can catch a CSS transition halfway.** The record button
  has `transition-all duration-300`, so wait about 0.5 s before reading colours or shadows.
- **The recordings list is session-only.** It empties when the page reloads. That's current
  behavior, not a driver bug.

## Troubleshooting

- **`ERROR: already running (PID …); run "stop" first`**: an earlier `launch` is still up.
  Run `node $D stop`, then launch again.
- **`Cannot find module 'electron'` from a `--require` hook**: see the `NODE_OPTIONS` gotcha.
  Launch through the driver instead.
