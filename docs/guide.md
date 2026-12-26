# Autotape 3000 guide

Everything the [README](../README.md) leaves out. To build the app yourself, see [Development](development.md).

Autotape listens to the Windows media controls (**GSMTC**, the Global System Media Transport Controls behind the play buttons in the taskbar) and starts a new file when the song changes. Title, artist, album and cover come from there too, so a song only gets the tags its player shares.

## Audio Device Setup

On Windows 11, leave the audio device on **Music player only**. Autotape then records the app that plays your music and nothing else, and you need no extra software. When you pause that app and play music in another one, Autotape moves along after about 5 seconds. Only the first moment of the new song is missing.

Keep in mind:

- Leave your player's volume up in the Windows **Volume mixer**. Turning it down there makes your recordings quieter, and muting it makes them silent. Use your speakers' volume instead.
- In a browser, Autotape records all tabs, not only the one with your music.
- If Autotape can't tell which program is playing, it doesn't record the song. The list says so, and you can use a virtual cable instead.

### Recording from a device

On Windows 10, or if you'd rather record from a device, use a virtual audio cable. It carries the sound of the app you send through it. Autotape can only record from audio *inputs*, so your speakers are not in the list, and a microphone records the room. "Stereo Mix" works too if your sound driver has it, but it records everything your PC plays.

The **Automatic** choice (the default on Windows 10) uses a virtual cable or Stereo Mix if it finds one, otherwise the first device Windows lists, which may be a microphone. Its label in Settings shows which device it picked.

**Recommended: [VB-Cable Virtual Audio Device](https://vb-audio.com/Cable/)** (free)

1. Install VB-Cable.
2. Send your music player's sound to **CABLE Input**, in the player's own settings or in Windows Sound settings under **Volume mixer** (**App volume and device preferences** on Windows 10). Windows may list it as **CABLE In 16 Ch**.
3. In Autotape 3000, select **CABLE Output** as the audio device in Settings. It is the other end of the same cable.

> [!TIP]
> If you want to hear audio while recording, enable "Listen to this device" on CABLE Output in Windows Sound settings, or use VB-Cable's companion app [VoiceMeeter](https://vb-audio.com/Voicemeeter/) for more flexible routing.

## Getting Started

1. Download the latest release from the [Releases](https://github.com/Chelyocarpus/autotape-3000/releases) page: `Autotape3000-win-Setup.exe` for the installer or `Autotape3000-win-Portable.zip` for the portable version (unzip it anywhere, no install needed).
2. Run the installer, or open `Autotape 3000.exe` in the unzipped portable folder. Neither needs admin rights. [Installer or portable?](#installer-or-portable) compares the two.
3. On first launch, setup asks what to record and where to save it. On Windows 11, play a song while the first step is open: it shows up there when Autotape finds your player. You can open setup again from **Settings**.
4. Hit the record button, then play music in any GSMTC-enabled app. Recordings split with each track change.
5. To stop, click the button once to finish the current song and then stop, or click it twice to stop right away.

If you press record more than a few seconds into a song, Autotape asks what to do. **Restart this song** jumps your player back to 0:00 and records the whole song, **Wait for the next song** skips this one, and **Record from here** saves the rest and marks it as started late. Restart only shows for players that allow jumping to a position, so live streams and some browser players don't offer it. Settings has a default if you don't want to be asked.

![The question Autotape asks when recording starts partway into a song: restart it, wait for the next one, or record from here](media/mid-song.png)

Autotape compares each recording with the song length your player reports and marks the row in the recordings list. A green check means the whole song is there. An hourglass means the start is missing. A fast-forward means your player moved on before the song ended, and an octagon with an X means recording stopped before it ended. A question mark means your player gave no length, so the song wasn't checked. Point at a song's picture or name to see how much is missing. The check allows a gap of a few seconds (or 2% of a long song), so a song with a silent tail still counts as complete. It compares recording time with song length, so a changed playback speed or jumping around inside a song can give a wrong mark.

Under **Settings → Songs**, **Incomplete songs** decides what happens to a song that is missing its start or end. **Keep with the rest** is the default. **Move to a _partial folder** saves them in `_partial` inside your output folder, with your folder template applied inside it. **Don't save them** drops them, and the row says why. Autotape can only check the end of a song when your player reports its length, so a song with no known length is judged by its start alone. "Don't save them" drops songs your player skipped past and songs you start recording more than a few seconds in, including the second half of a song you paused. A recording you end yourself, with stop or pause, goes to `_partial` instead of being deleted, even if it started partway in. Only a song that is known to have played to its end is dropped for its missing start, also when you press stop right after it. With **If the file already exists** set to **Don't record it again**, a song is not recorded again when a whole copy already exists, even if this time it would only be partial.

> [!NOTE]
> ffmpeg is bundled with the app. If the bundled binary fails, install [ffmpeg](https://ffmpeg.org/download.html) separately and point the app to it in **Settings → App → ffmpeg**.

## Installer or portable?

Both downloads are the same app. They differ in where the files live.

| | Installer (`Autotape3000-win-Setup.exe`) | Portable (`Autotape3000-win-Portable.zip`) |
|---|---|---|
| Setup | Installs for your Windows user and adds Desktop and Start menu shortcuts | Nothing to install. Unzip it into any folder and run `Autotape 3000.exe` |
| Settings, theme, window position, log | `%APPDATA%\autotape3000` | `Autotape3000-data` next to `Autotape 3000.exe` |
| Moving to another PC | Copy your settings by hand | Copy the whole folder, including `Autotape3000-data` |
| Updating | Autotape updates itself. See [Updates](#updates) | Autotape updates itself. See [Updates](#updates) |
| Removing | Uninstall in Windows Settings. Your settings stay in `%APPDATA%` until you delete them | Delete the folder |

**Pick the installer** if the app stays on one PC. You get shortcuts and an uninstaller.

**Pick portable** if you can't install software, want to try the app first, or want it on a USB stick or a synced folder along with its settings.

Things to know about portable:

- **Recordings are not in the data folder.** They go to the output folder you chose in Settings, which defaults to `Music\Autotape 3000` on the PC you run it on. Choose a folder on the same stick if you want them to travel with the app.
- **It starts with fresh settings.** To bring over settings from the installed version, copy `settings.json` from `%APPDATA%\autotape3000` into `Autotape3000-data`. Pick the audio device again on a different PC, because device names differ between machines.
- **The folder must be writable.** On a disc, a locked network share or a protected folder like `Program Files`, Autotape falls back to `%APPDATA%\autotape3000` and writes the reason to the log.
- **Updates keep your data.** An update replaces the `current` folder inside the portable folder. `Autotape3000-data` and the files beside it stay.
- **Moving from the old portable exe.** Unzip the new version, then copy the old `Autotape3000-data` folder next to `Autotape 3000.exe`.

## Updates

Autotape checks GitHub for a new version 30 seconds after it starts, then every six hours. When one exists, a window opens with the version's release notes, and **Settings → App** says so too. Press **Download**, then **Restart to update**. Autotape downloads only the parts that changed when it can, and the whole package when it can't. A release that changes only the app's own code is a small download. One that changes Electron, ffmpeg or the player helper is larger. The first update of a portable copy is always the whole package (about 180 MB), because the zip doesn't include the package that a small update builds on.

![The update window: the new version, its size, what is new and a Download button](media/update-prompt.png)

- **The window waits.** It never opens over a recording, a trim, the setup wizard or the silence warning. It opens when you are done. **Later**, Escape or a click outside closes it, and that version doesn't open it again by itself. **Settings → App** still offers the update.
- **Recording is safe.** **Restart to update** refuses while you record, while a song saves or while a trim runs. Stop recording first.
- **You decide.** Autotape downloads nothing until you press **Download**, and installs nothing until you press **Restart to update**.
- **Privacy.** Each check contacts GitHub, which sees your IP address. Switch off **Check for updates automatically** to stop the background checks. **Check for updates** still works.
- **If an update fails,** Settings says the update didn't install and keeps you on your current version. The log has the details (`[Update]` lines).
- **Versions before this feature can't update themselves.** Install the new version once by hand. With the installer, run the new `Autotape3000-win-Setup.exe`, then remove the old copy in Windows Settings. Your settings stay, because both use the same `%APPDATA%\autotape3000` folder.
- **Copies started from source** (`pnpm dev`) can't update. Settings → App says so.

## Audio Trimming

You can trim any recorded track after Autotape saves it. Open a track from the **Recording Log** to launch the waveform editor.

![The trim editor: a waveform with a draggable start and end](media/trim-editor.png)

- **Drag to select** the region you want to keep on the waveform
- Re-encodes the file in place and discards the original

## Calibrating Cuts

Players report a new song a moment before you hear it, and how long that takes depends on your player and audio device. If your songs start with a bit of the one before, or lose their first moment, set the cut yourself:

1. Record a few songs. Let some play to the end, and change some by hand.
2. Stop recording and press **Calibrate cuts** under **Settings → Songs**. Each row shows the sound around one song change: the old song left of the line, the new one right of it.
3. Drag the line into the silence, or press **Use suggested**. You can also move it with the arrow keys. The buttons beside each row play the end of the old song and the start of the new one.
4. Do the same in the other tab. **Song ran out** and **Changed by hand** have separate lines, because players act differently in the two cases. If your player pauses between songs, as Firefox can, look under **Changed by hand** too: a song that started by itself can be listed there.
5. Press **Save**. The new cut applies from the next song change. Songs you already saved stay as they are.

![The calibration window with the last five song changes as waveforms: the line starts inside the music, is dragged into the silence between the songs, and the warnings go away](media/cut-calibration.gif)

A suggestion needs three song changes with a silence they share. Songs that blend into each other have none, so there you place the line by ear. **Reset** brings back the defaults.

Autotape keeps the sound of the last five changes of each kind in memory, and drops it when you close the app.

## Configuration

All settings are in the **Settings** tab:

![The Settings tab: sound, song, file, look and app settings on one page](media/settings.png)

| Setting | Default | Description |
|---|---|---|
| **Sound** | | |
| Audio device | Music player only (Windows 11), Automatic (Windows 10) | What Autotape records. `Music player only` takes the sound of the app that plays your music. Automatic picks a virtual cable or Stereo Mix if found, otherwise the first device listed. Settings warns you when the device may be a microphone, which records the room |
| Player to follow | Automatic | Lock to one app, or stay with the player whose song is playing. On Automatic, another player takes over about 5 seconds after that one stops. Some desktop apps don't share their own name and are listed as `Chromium-based app` |
| **Songs** | | |
| Starting mid-song | Ask me | `Ask me`, `Restart the song`, `Wait for the next song`, or `Record from here`. Restarting jumps your player back to 0:00, so you hear it |
| Incomplete songs | Keep with the rest | `Keep with the rest`, `Move to a _partial folder`, or `Don't save them`. Applies to songs missing their start or end |
| Skip recordings under | `0` seconds | Discard clips shorter than this, up to 3600. Pieces under 1 s that a song change or a pause leaves behind are never saved |
| Where songs are cut | 1.3 s, by hand 0.25 s | How long after your player reports a new song the cut falls, from 0 to 2.5 s. See [Calibrating Cuts](#calibrating-cuts) |
| **Files** | | |
| Save to | `~/Music/Autotape 3000` | Where recordings are saved (a full path, like `C:\Music`) |
| Sort into folders | One folder | Sort recordings into subfolders: by artist, artist then album, date, year then month, date then artist, or a custom pattern. Patterns use `{artist}`, `{album}`, `{date}`, `{year}`, `{month}` and `{day}`, for example `{artist}/{album}` |
| Format | MP3 | MP3, FLAC, Opus, AAC (M4A) or WAV. FLAC and WAV are lossless. Opus files carry title, artist and album but no cover picture. WAV files carry no tags |
| Bitrate (next to Format) | `320 kbps` | MP3, Opus and AAC only. Opus offers 64–192 kbps, the others 128–320 kbps. Changing the format moves the bitrate to the closest choice the new format offers |
| If the file already exists | Save a numbered copy | `Save a numbered copy`, `Replace the old file` (deletes the older recording once the new one is saved; if another program has the old file open, the new one is saved as a numbered copy and marked in the list), or `Don't record it again`. A song on repeat counts as an existing file from its second play on |
| **Look** | | |
| Record button | Cassette tape | `Cassette tape` or `Vinyl record` |
| Covers in the list | Big | `Small`, `Medium` or `Big` |
| **App** | | |
| Check for updates automatically | On | Looks for a new version when Autotape starts and every six hours. Nothing downloads until you press **Download** |
| ffmpeg | _(found automatically)_ | Leave blank to find it automatically, or enter the full path to `ffmpeg.exe` |

## Troubleshooting

### A song could not be saved

If a song can't be saved, for example because the disk is full or the output drive is gone, its row in the list says why. Autotape keeps the whole recording as a WAV file, which can also have sound from before the song. The folder button in the row takes you to it. The files are here:

```
%APPDATA%\autotape3000\unsaved
```

The portable version keeps them in `Autotape3000-data\unsaved` next to the exe instead. Copy what you need and delete the rest. When the folder grows past 5 GB, Autotape deletes the oldest recordings in it. If a recording can't be moved there, Autotape tries to leave it in the Windows temp folder for 30 days, with a name that starts with `autotape_`. The row only says that a recording was kept when that worked. Autotape does the same with a song that is still not saved two and a half minutes after you closed the window.

### Log file

Autotape writes a log file you can attach to a bug report:

```
%APPDATA%\autotape3000\logs\autotape.log
```

The portable version writes it to `Autotape3000-data\logs\autotape.log` next to the exe instead.

It records startup, each update check, each song that starts or stops recording, and any error with its details. The folder keeps the current file and up to three older ones (`autotape.1.log` to `autotape.3.log`), about 4 MB in total. Old lines are deleted automatically.

The log includes song titles and artist names, plus the folder paths Autotape saves to. Look it over before you post it.

## Features

- **Per-track recording**: starts and stops on every track change; no manual splitting needed
- **Any GSMTC source**: desktop players, browser players, or anything else that exposes media controls
- **Music player only**: records the sound of one app through Windows process loopback, and follows you to another player (Windows 11)
- **Device capture**: records from a DirectShow audio device via ffmpeg, such as a virtual cable
- **Warm pre-roll recorder**: a second recorder stays running in the background to eliminate spawn latency on track changes. It stops 30 seconds after the music stops and deletes its temp file, and when no song is being recorded it is replaced by a fresh one once it is five minutes old
- **ID3 metadata & album art**: tags each file with artist, title, album, and cover art; files stay untagged if the source doesn't expose that metadata
- **MP3, FLAC, Opus, AAC (M4A) and WAV output**: pick the format and, for MP3, Opus and AAC, the bitrate. Title, artist, album and cover are saved inside the file in one step (Opus keeps no cover)
- **Song timeline**: see where the song is and how long it lasts. The bar turns red while Autotape records the song. For a player that doesn't share its time, a counter under the record button shows how much of the song is recorded
- **Session strip**: a row of blocks under the list shows your session, oldest song on the left. Longer songs get wider blocks, and a dashed part marks a missing start or end
- **Track details on hover**: point at a recording's picture or name for one second to see its full title, artist, album and recorded time, plus a saved song's length, format, file name and folder
- **Audio trimming**: drag-to-select waveform editor; re-encodes in place
- **Cut calibration**: see your last song changes as waveforms and drag the cut into the silence between the songs
- **Player to follow**: lock recording to a specific source, or let Autotape stay with the player whose song is playing
- **Folder sorting**: save recordings into subfolders by artist, album, or date, or with your own pattern
- **Duplicate handling**: skip, overwrite, or auto-increment filenames
- **Minimum save duration**: discard clips below a threshold you set
- **Mid-song start**: press record partway into a song and choose to restart it, wait for the next one, or record from here. Songs saved from the middle are marked as started late
- **Whole-song check**: each saved song shows a mark for complete, started late, skipped early, cut off, or not checked when your player doesn't report the song's length
- **Incomplete songs**: keep songs that miss their start or end like the rest, move them to a `_partial` folder, or don't save them
- **Kept when saving fails**: if the disk is full or the output drive is gone, the recording moves to a folder in Autotape's data folder, and its row in the list takes you there

