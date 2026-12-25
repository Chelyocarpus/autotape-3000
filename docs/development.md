# Development

You only need this to build Autotape 3000 from source or to contribute.

Building needs [Node.js](https://nodejs.org/) 22 or newer, [pnpm](https://pnpm.io/) and the [.NET SDK](https://dotnet.microsoft.com/download) 9 or newer. The .NET SDK builds the small helper that reads what your player is playing, and runs `vpk`, the Velopack packer (`dotnet tool restore` installs the pinned version).

```bash
pnpm install              # install dependencies
pnpm build:gsmtc-helper   # build the player helper → resources/gsmtc-helper/
pnpm dev                  # start dev server with HMR
pnpm test                 # test the app
pnpm test:helper          # test the helper: picking a player, saving covers
pnpm build:win            # build the helper and the app, then pack with Velopack → dist/velopack/
```

`pnpm build:win` packs the version in `package.json` into `dist/velopack/`: the installer, the portable zip, the full update package (`Autotape3000-<version>-full.nupkg`) and `releases.win.json`. The release notes in the update window are this version's section of `changelog.md`. Write that section before you pack: without one, `pnpm pack:win` warns and the window says no notes were published. Upload every file to one GitHub release. The updater reads `releases.win.json` and the `.nupkg` files, so a release with only the `.exe` and `.zip` files offers no updates. To also make a small delta package for people on the last release, run the steps by hand and let the pack step download that release first:

```bash
pnpm build:gsmtc-helper
pnpm build
pnpm exec electron-builder --win
pnpm pack:win --fetch-previous
```

`pnpm dev` is not a Velopack install, so Settings → App reports that updates are off.

`pnpm dev` does not rebuild the helper. Run `pnpm build:gsmtc-helper` once after cloning, and again after you pull changes to `native/gsmtc-helper/`. If you forget, `pnpm dev`, `pnpm start` and `pnpm build` print a yellow warning just before they finish or open the app. Close the app before you build the helper, because Windows won't overwrite it while it runs. An old helper still plays and records, but it can't report song lengths, so every song shows "Not checked" and the mid-song restart offer can't work. It also jumps to whichever player Windows puts in front, sends no covers, and leaves the **Player to follow** list empty.

### README pictures

The pictures and animations in the README are taken from the real window by a script, so they stay current. After you change the interface, run this on Windows:

```bash
pnpm media   # build the window, retake every picture, rewrite README.md → docs/media/
```

It needs no music player or recording device. The window shows made-up songs, so nothing real ends up in a picture. A run takes under a minute. Commit the changed files in `docs/media/`.

When a change that touches the interface lands on `main`, the **README pictures** workflow runs the same command and commits any difference. Fonts differ a little between PCs, so a picture you retake may differ by a few pixels from the committed one. The workflow's version is the one that stays.

To add a picture, add it to `scripts/media/manifest.mjs`, add a scene for it in `scripts/media/host/scenes.cjs`, and put a `<!-- media:NAME -->` and `<!-- /media:NAME -->` pair in `README.md` where it belongs. Text between the markers is generated, so don't edit it by hand. `pnpm media:readme` rewrites those blocks without taking pictures.

A test fails when the app gets a new window that has no picture. Name the window in its picture's `window` field, or list it under `NO_PICTURE` in the manifest with the reason.

## Tech Stack

- [Electron](https://www.electronjs.org/) + [electron-vite](https://evite.netlify.app/)
- [React](https://react.dev/) 19 + [TypeScript](https://www.typescriptlang.org/)
- [Radix UI](https://www.radix-ui.com/) + [Tailwind CSS](https://tailwindcss.com/) v4
- [node-id3](https://github.com/Zazama/node-id3): ID3 metadata tagging
- [ffmpeg-static](https://www.npmjs.com/package/ffmpeg-static): bundled ffmpeg binary (ffmpeg 6.1.1, GPL build)
- [Velopack](https://velopack.io/): installer, portable build and self-updates
- .NET 9 + WinRT: song changes, positions and album art from GSMTC
