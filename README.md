# Autotape 3000

| Light | Dark |
|-------|------|
| ![App — light theme](docs/screenshots/app-light.png) | ![App — dark theme](docs/screenshots/app-dark.png) |

A Windows desktop app that records system audio per track. It watches the Windows **Global System Media Transport Controls (GSMTC)** (the same API that powers taskbar controls and browser media players) and splits recordings each time the track changes. GSMTC supplies the metadata (artist, title, album, cover art), so tagging only works if the source app exposes that information.

> [!IMPORTANT]
> Windows 10 / 11 only. GSMTC and DirectShow audio capture are Windows-exclusive features.

---

## Features

- **Per-track recording**: starts and stops on every track change; no manual splitting needed
- **Any GSMTC source**: popular music streaming apps, browser players, or anything else that exposes media controls
- **System audio capture**: captures from a DirectShow audio device via ffmpeg
- **Warm pre-roll recorder**: ffmpeg stays running in the background to eliminate spawn latency on track changes
- **ID3 metadata & album art**: tags each file with artist, title, album, and cover art; files stay untagged if the source doesn't expose that metadata
- **MP3, FLAC, Opus, AAC (M4A) and WAV output**: pick the format and, for MP3, Opus and AAC, the bitrate. Title, artist, album and cover are saved inside the file in one step (Opus keeps no cover)
- **Track details on hover**: point at a recording's picture or name for one second to see its full title, artist, album and recorded time, plus a saved song's length, format, file name and folder
- **Audio trimming**: drag-to-select waveform editor; re-encodes in place
- **Session filter**: lock recording to a specific source or follow whichever app is active
- **Folder sorting**: save recordings into subfolders by artist, album, or date, or with your own pattern
- **Duplicate handling**: skip, overwrite, or auto-increment filenames
- **Minimum save duration**: discard clips below a threshold you set
- **Mid-song start**: press record partway into a song and choose to restart it, wait for the next one, or record from here. Songs saved from the middle are marked as started late
- **Whole-song check**: each saved song shows a mark for complete, started late, skipped early, cut off, or not checked when your player doesn't report the song's length
- **Incomplete songs**: keep songs that miss their start or end like the rest, move them to a `_partial` folder, or don't save them

---

## Requirements

| Requirement | Notes |
|---|---|
| Windows 10 / 11 | GSMTC + DirectShow audio capture |
| ffmpeg | Bundled with the app; falls back to a system install |

---

## Getting Started

1. Download the latest release from the [Releases](https://github.com/Chelyocarpus/autotape-3000/releases) page: `Autotape3000-setup.exe` for the installer or `Autotape3000-portable.exe` for the portable version (no install needed).
2. Run the installer or launch the portable executable. It doesn't need admin rights. [Installer or portable?](#installer-or-portable) compares the two.
3. On first launch, a setup wizard prompts you to choose an audio device and output folder.
4. Hit the record button, then play music in any GSMTC-enabled app. Recordings split with each track change.
5. To stop, click the button once to finish the current song and then stop, or click it twice to stop right away.

If you press record more than a few seconds into a song, Autotape asks what to do. **Restart this song** jumps your player back to 0:00 and records the whole song, **Wait for the next song** skips this one, and **Record from here** saves the rest and marks it as started late. Restart only shows for players that allow jumping to a position, so live radio and some browser players don't offer it. Settings has a default if you don't want to be asked.

Autotape compares each recording with the song length your player reports and marks the row in the recordings list. A green check means the whole song is there. An hourglass means the start is missing. A fast-forward means your player moved on before the song ended, and an octagon with an X means recording stopped before it ended. A question mark means your player gave no length, so the song wasn't checked. Point at a song's picture or name to see how much is missing. The check allows a gap of a few seconds (or 2% of a long song), so a song with a silent tail still counts as complete. It compares recording time with song length, so a changed playback speed or jumping around inside a song can give a wrong mark.

Under **Settings → Behavior**, **Incomplete Songs** decides what happens to a song that is missing its start or end. **Keep them with the rest** is the default. **Move them to a _partial folder** saves them in `_partial` inside your output folder, with your folder template applied inside it. **Don't save them** drops them, and the row says why. Autotape can only check the end of a song when your player reports its length, so a song with no known length is judged by its start alone. "Don't save them" drops songs your player skipped past and songs you start recording more than a few seconds in, including the second half of a song you paused. A recording you end yourself, with stop or pause, goes to `_partial` instead of being deleted, even if it started partway in. With **Duplicate action** set to skip, a song is not recorded again when a whole copy already exists, even if this time it would only be partial.

> [!NOTE]
> ffmpeg is bundled with the app. If the bundled binary fails, install [ffmpeg](https://ffmpeg.org/download.html) separately and point the app to it in **Settings → ffmpeg Binary**.

---

## Installer or portable?

Both downloads are the same app. They differ in where the files live.

| | Installer (`Autotape3000-setup.exe`) | Portable (`Autotape3000-portable.exe`) |
|---|---|---|
| Setup | Installs for your Windows user and adds a Start menu entry | Nothing to install. Run the file from any folder |
| Starts | Quickly | A little slower. The exe unpacks itself into a temp folder on every launch |
| Settings, theme, window position, log | `%APPDATA%\autotape3000` | `Autotape3000-data` next to the exe |
| Moving to another PC | Copy your settings by hand | Copy the exe and its `Autotape3000-data` folder |
| Updating | Run the new installer. Your settings stay | Replace the exe. Keep the `Autotape3000-data` folder |
| Removing | Uninstall in Windows Settings. Your settings stay in `%APPDATA%` until you delete them | Delete the exe and the `Autotape3000-data` folder |
| Antivirus | ffmpeg and the helper program sit in the install folder | They appear in a temp folder on every launch, so antivirus tools may scan or block them |

**Pick the installer** if the app stays on one PC. It starts faster and gives you a Start menu entry and an uninstaller.

**Pick portable** if you can't install software, want to try the app first, or want it on a USB stick or a synced folder along with its settings.

Things to know about portable:

- **Recordings are not in the data folder.** They go to the output folder you chose in Settings, which defaults to `Music\Autotape 3000` on the PC you run it on. Choose a folder on the same stick if you want them to travel with the app.
- **It starts with fresh settings.** To bring over settings from the installed version, copy `settings.json` from `%APPDATA%\autotape3000` into `Autotape3000-data`. Pick the audio device again on a different PC, because device names differ between machines.
- **The folder must be writable.** On a disc, a locked network share or a protected folder like `Program Files`, Autotape falls back to `%APPDATA%\autotape3000` and writes the reason to the log.
- **You need to update it by hand.** Neither build updates itself yet.

---

## Audio Device Setup

Autotape 3000 records from a DirectShow audio *input* device, so the device you pick has to carry your music. A microphone records the room, not your PC. There is no "default output" to record from. Use a virtual audio cable (or "Stereo Mix", if your sound driver offers it). A cable also isolates music from the rest of your system audio (notifications, calls, browser tabs, etc.) when you route only your music app through it.

The **Automatic** choice (the default) uses a virtual cable or Stereo Mix if it finds one, otherwise the first device Windows lists, which may be a microphone. Its label in Settings shows which device it picked.

**Recommended: [VB-Cable Virtual Audio Device](https://vb-audio.com/Cable/)** (free)

1. Install VB-Cable and set **CABLE Output** as your default playback device in your music streaming app of choice.
2. In Autotape 3000, select **CABLE Output** as the audio device in Settings.
3. Autotape 3000 now captures audio played on your system.

> [!TIP]
> If you want to hear audio while recording, enable "Listen to this device" on CABLE Output in Windows Sound settings, or use VB-Cable's companion app [VoiceMeeter](https://vb-audio.com/Voicemeeter/) for more flexible routing.

---

## Audio Trimming

You can trim any recorded track after Autotape saves it. Open a track from the **Recording Log** to launch the waveform editor.

![Audio trimming editor](docs/screenshots/trim-editor.png)

- **Drag to select** the region you want to keep on the waveform
- Re-encodes the file in place and discards the original

---

## Configuration

All settings are in the **Settings** tab:

| Setting | Default | Description |
|---|---|---|
| Output folder | `~/Music/Autotape 3000` | Where recordings are saved (a full path, like `C:\Music`) |
| Save into folders | One folder | Sort recordings into subfolders: by artist, artist then album, date, year then month, date then artist, or a custom pattern. Patterns use `{artist}`, `{album}`, `{date}`, `{year}`, `{month}` and `{day}`, for example `{artist}/{album}` |
| Format | `mp3` | `mp3`, `flac`, `opus`, `m4a` or `wav`. FLAC and WAV are lossless. Opus files carry title, artist and album but no cover picture. WAV files carry no tags |
| Bitrate | `320 kbps` | MP3, Opus and AAC only. Opus offers 64–192 kbps, the others 128–320 kbps. Changing the format moves the bitrate to the closest choice the new format offers |
| Audio device | Automatic | DirectShow capture device. Automatic picks a virtual cable or Stereo Mix if found, otherwise the first device listed |
| Session filter | `auto` | Lock to one source or follow active media |
| Min save duration | `0 s` | Discard clips shorter than this |
| Duplicate action | `increment` | `skip`, `overwrite`, or `increment` |
| Incomplete songs | Keep them with the rest | `Keep them with the rest`, `Move them to a _partial folder`, or `Don't save them`. Applies to songs missing their start or end |
| When recording starts mid-song | Ask me | `Ask me`, `Restart the song`, `Wait for the next song`, or `Record from here`. Restarting jumps your player back to 0:00, so you hear it |
| ffmpeg binary | _(auto)_ | Leave blank to auto-detect, or enter the full path to `ffmpeg.exe` |

---

## Troubleshooting

Autotape writes a log file you can attach to a bug report:

```
%APPDATA%\autotape3000\logs\autotape.log
```

The portable version writes it to `Autotape3000-data\logs\autotape.log` next to the exe instead.

It records startup, each song that starts or stops recording, and any error with its details. The folder keeps the current file and up to three older ones (`autotape.1.log` to `autotape.3.log`), about 4 MB in total. Old lines are deleted automatically.

The log includes song titles and artist names, plus the folder paths Autotape saves to. Look it over before you post it.

---

## Development
This is optional and not needed to run the app, but if you want to build from source or contribute, here are the instructions:

Building needs [Node.js](https://nodejs.org/) 22 or newer, [pnpm](https://pnpm.io/) and the [.NET SDK](https://dotnet.microsoft.com/download) 9 or newer. The .NET SDK builds the small helper that reads what your player is playing.

```bash
pnpm install              # install dependencies
pnpm build:gsmtc-helper   # build the player helper → resources/gsmtc-helper/
pnpm dev                  # start dev server with HMR
pnpm build:win            # build the helper + package Windows installer → dist/
```

`pnpm dev` does not rebuild the helper. Run `pnpm build:gsmtc-helper` once after cloning, and again after you pull changes to `native/gsmtc-helper/`. Close the app first, because Windows won't overwrite the helper while it runs. An old helper still plays and records, but it can't report song lengths, so every song shows "Not checked" and the mid-song restart offer can't work.

---

## Tech Stack

- [Electron](https://www.electronjs.org/) + [electron-vite](https://evite.netlify.app/)
- [React](https://react.dev/) 19 + [TypeScript](https://www.typescriptlang.org/)
- [Radix UI](https://www.radix-ui.com/) + [Tailwind CSS](https://tailwindcss.com/) v4
- [node-id3](https://github.com/Zazama/node-id3): ID3 metadata tagging
- [ffmpeg-static](https://www.npmjs.com/package/ffmpeg-static): bundled ffmpeg binary (ffmpeg 6.1.1, GPL build)
- .NET 9 + WinRT: event-driven GSMTC integration
- PowerShell: one-shot GSMTC metadata and album art extraction
