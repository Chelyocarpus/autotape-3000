# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.8.0] - 2026-12-26

### Added

- **Record only your music player, without a virtual cable** Pick **Music player only** as the audio device. Calls, notification sounds and other apps stay out of your songs, and you hear your music as usual. When you switch to another player, Autotape moves along. New installs on Windows 11 start with it. If you already use Autotape, your audio device stays as it is until you change it in Settings. Windows 10 still needs a virtual cable.

### Changed

- **A simpler setup** Setup now has two steps instead of three. The first one shows the song you are playing, so you can see that Autotape found your player before you record.
- **A new audio device counts from the next song** The next song could still come from the old device.
- **Cleaner cuts when a song plays to its end** Some songs still had the first moment of the next one at their end. Autotape now goes by the moment your player jumps to the new song, and new installs cut at 1.3 seconds. If you already use Autotape, it keeps your own number, but some of these songs are now cut up to half a second earlier than before. If they start with a bit of the song before, press **Reset** under **Calibrate cuts**.

### Fixed

- **A song joined midway no longer starts with the one before** This could happen when you paused a song and then went on with another one partway through.

## [2.7.6] - 2026-12-25

### Changed

- **The list says when a WAV recording couldn't be cut to its song** Such a file can also have sound from before the song. You can trim it in the list.
- **The project page is short now** It shows the app in pictures and gets you started in a few steps. The details moved to a separate guide.
- **Neutral names in Settings** Under **Player to follow**, desktop apps that don't share their own name are now listed as **Chromium-based app**. The bitrate list no longer compares 160 kbps to a streaming service.

### Fixed

- **A file that is blocked for a moment no longer spoils a song** A virus scanner can briefly hold a new file. A WAV could then be saved with the song before it still in the file, and other songs could lose their cover. Autotape now waits and tries again.
- **A song that can't be saved is no longer thrown away** This happened when the disk was full or the output drive was gone. Autotape now keeps the whole recording in a folder named `unsaved`. The list says why the song wasn't saved, and its folder button takes you to the recording.
- **Closing Autotape no longer cuts off a song that is still being saved** The window closes right away, and Autotape ends once the song is saved, or after two and a half minutes at the latest.
- **The virtual cable steps name the right device** Your player plays into **CABLE Input**, and Autotape records from **CABLE Output**. The old steps named **CABLE Output** for both.

## [2.7.5] - 2026-12-24

### Added

- **See where the song is** A timeline under the song shows the time and the length. It turns red while Autotape records the song.
- **The song you are recording is in the list** It sits at the top with its time until it is saved.
- **Your session as a strip** Each saved song is a block under the list, and the song being recorded fills up on the right. A dashed part means that piece of the song is missing. Turn the mouse wheel over the strip to go back to older songs.

### Changed

- **New colors** The dark and light themes use warmer browns that are easier to read. In the dark theme, cards, fields and open lists now stand out from the background. Red now stands for recording and errors only.
- The cassette is dimmer in the dark theme, so the REC/STOP key stands out. Its red stripe is a clearer red.
- **One clock while recording** The timeline shows the time, so the number counter under the record button is gone. It only appears for players that don't share their time.
- **Search moved up next to the tabs** The list has more room. The number of recordings is on the tab, and no longer under the record button.
- **A folder icon opens the folder of a recording** It used to be an arrow.
- **Settings are easier to find and read** The page is shorter and has five groups: Sound, Songs, Files, Look and App. Some settings have new names: Media Source is now **Player to follow**, and Duplicate action is now **If the file already exists**.
- **You see what a choice does before you pick it** In the lists for song starts, incomplete songs, formats and existing files, each choice has a line under it. You see that "Replace the old file" deletes the older recording, or that "Restart the song" can be heard. Settings also warns you when your audio device may be a microphone, which records the room, and tells you when it couldn't read your devices.
- **Settings work better with a screen reader or keyboard** Every setting now has a name that screen readers read out, together with its help text and any error. Field outlines and the mark around the selected field are easier to see, and the arrows of the number field match the rest of the window. In a Windows contrast theme you can now see which field is selected and whether a switch is on.
- **Auto no longer puts Spotify first** When several players run at once, Autotape starts with the one that is playing a song. To always record Spotify, pick it under **Player to follow**, where its desktop app can be listed as **Chromium (Spotify or similar)**.

### Fixed

- **"Saving…" stays until the song is saved** When Autotape saved two songs at once, the first to finish also removed the "Saving…" row of the other. Each song now has its own row.
- **Songs are listed in the order they played, also after a pause** The next song could end up below the one you had paused and resumed, with a time that was too early. If you sort your recordings into date folders, a song right after midnight now goes into the folder of the new day.
- **The list stays where you left it when you open Settings** It used to jump back to the top.
- **The record button says "Paused" while the music is paused** It used to say "Recording" with turning reels, although Autotape records nothing during a pause.
- **Calibrate cuts also shows songs from players that pause in between** Firefox does this with YouTube, so its song changes were missing. Look under "Changed by hand" too: a video that started by itself can be listed there.
- **"Don't save them" no longer deletes a song you stopped yourself** It could happen when you started recording partway through a song and your player doesn't share its length. The song now goes to `_partial`.
- **"Replace the old file" keeps the old song until the new one is saved** If saving failed, both were gone. A WAV recording that can't be cut to its song is now saved next to the old one.
- **A new recording is no longer lost when the old song is open in another program** Autotape saves it as a numbered copy and marks it in the list.
- **Trimming keeps the part you picked** When you trimmed an MP3, AAC or Opus song soon after recording it, the file could end up with the wrong part, even with sound from the song before.
- **Two recordings of the same song no longer get mixed up** With "Replace the old file", this could happen when a song was saved while it was still being saved or trimmed. If a song is recorded again while its trim window is open, the trim is refused and you are told why.
- **"Stop after this song" no longer loses the song** It could happen when you pressed it in the first seconds of a song and your player told Autotape the song's position late.
- **You can clear "Skip recordings under" to type a new number** It used to jump to 0 as soon as it was empty.
- **A setting changed while Autotape looks for ffmpeg is kept** It used to jump back when the search finished.
- **No more 0-second files at a song change** Some players send the new title first and the right position a moment later. Autotape took that for two song changes and saved the instant between them as a file of its own. Pieces under a second that a song change or a pause leaves behind are no longer saved. If you press stop yourself, everything is still kept.
- **A song you skip right away keeps its own name** With the same players, a song skipped in its first 5 seconds was saved under the name of the next one.
- **Songs no longer lose their first moments while they load** Some players show a new song as paused for an instant. Autotape stopped recording at that point and started again too late, or skipped a short song as "too short". It now keeps recording.
- **A song on repeat is saved once per play** Autotape used to record all plays as one long song. Starting a song over by hand also begins a new recording, and "stop after this song" now stops when the song repeats. Set **If the file already exists** to **Don't record it again** if you only want the first play.

## [2.7.4] - 2026-12-23

### Added

- **Set where songs are cut, by eye** Every player and audio device has its own delay. Record a few songs, then press **Calibrate cuts** in Settings. You see your last song changes as waveforms and drag one line into the silence between the songs, or let Autotape suggest the spot. Songs that play to their end and songs you change by hand each have their own line, and you can listen to both sides before you save.

### Changed

- **Settings name the app next to its song** The Media Source list used to show only the song, so you couldn't tell which app you were picking. The app you picked now also stays visible while it is closed.

### Fixed

- **Autotape stays with the player whose song is playing** With Media Source on Auto, starting a video in another app could make Autotape jump to it and cut your song. It now stays with your player and moves on only about 5 seconds after that one stops.
- **A player that doesn't answer for a moment no longer ends your song** Autotape took one failed answer for "the music stopped" and split the recording. It now asks again for up to 2 seconds.
- **A restarted player is picked up again** Autotape could keep listening to the closed one.
- **Covers appear right away** Autotape used to start PowerShell at every song change to fetch the cover, and gave up when that took too long. Covers now follow right after the song change.
- **A song no longer gets another song's cover** This could happen when the song changed while Autotape was fetching the picture, or when the player still held the old one.
- **The rest of a song keeps its cover after a pause** It used to be saved without one.
- **Songs are cut closer to where the sound changes** When a song plays to its end, your player keeps sounding for about a second after it reports the next song. Autotape cut too early, so the end of one song could land at the start of the next file. It now cuts later when a song ran out, and right away when you pick a song or press next.
- **A song skipped right after it started is listed as skipped** If a song was over before its recording had begun, it could show up as an error.
- **A song keeps its end when another app takes over** If the next song was already well under way when it was reported, Autotape cut that much off the end of the song before it, or didn't save it at all.
- **Escape closes one window at a time** If the "no sound" warning opened over the trim window, Escape closed both.

## [2.7.3] - 2026-12-20

### Fixed

- **Autotape no longer leaves large temp files behind** The background recording that lets the next song start without a gap now stops 30 seconds after the music stops, and its file is deleted. When no song is being recorded, Autotape also swaps it for a fresh one after five minutes.
- **Cover art no longer piles up in your temp folder** Autotape saved a new copy of the cover image each time the song changed and each time you opened Settings, and never deleted them. Now each picture is saved once. Autotape also clears old cover files when it starts, and every hour removes any that haven't been used for three days.
- **A recorder that ends late can't disturb the next song** When one recording stopped and the next began right away, the old recorder could finish afterwards and make Autotape lose track of the new recording. Each recorder now acts only on its own recording.
- **Less work while recording a long song** Autotape did more work the longer a song ran. It now handles each piece of output once.
- **Closing the trim window early no longer leaves a sound connection open** Closing the trim window before its song had loaded left a sound connection open in the background, and each quick open and close added another. Autotape now closes it every time, including when the song fails to load.
- **The window says when the recorder has stopped** When the recorder stopped by itself during a song, the window kept showing "Recording" with a running counter although nothing was being saved. It now shows "Waiting for next song" and says why. The next song records as usual, and the button still stops everything.
- **A song the recorder lost isn't saved from the middle** If the recorder stopped before the player had sent the song's title, the title arriving started a new recording of the rest of that song, right after Autotape had said the song wasn't saved. Autotape now waits for the next song.
- **A recorder that fails to start no longer leaves a half-started recording** Autotape lists the song as not saved and waits for the next one.
- **Saving a setting no longer breaks "Automatic" recording** Saving any setting while Autotape was listening made it forget which device "Automatic" uses. The next song then tried to record from a device called "default", which doesn't exist. Autotape now keeps the device unless you change the ffmpeg path, and looks it up again right away when you do.
- **A slow ffmpeg is no longer taken for "no device" or "no ffmpeg"** If ffmpeg didn't answer in time when Autotape listed your audio devices or checked itself, Autotape treated that as "nothing found" and kept that answer until you restarted or saved. It now tries again after 30 seconds, so a cable you plug in or an ffmpeg you install is found without a restart. A device list that was cut short says "list may be incomplete" instead of looking complete.
- **"Automatic" says why it can't record** With no usable device, pressing record now shows a message that says why, and a song change no longer tries to record from a device that doesn't exist. Pressing record also looks for the device again, so a cable you unplugged is noticed instead of failing every song.
- **A settings file saved with a byte-order mark loads again** Some Windows tools add a hidden mark at the start of the file, and Autotape then ignored every setting without saying so. A settings file Autotape can't read at all is now noted in the log, and a copy of it is kept next to it before a later save replaces it.

## [2.7.2] - 2026-12-19

### Added

- **FLAC, Opus and AAC (M4A) output** Pick them under **Settings → Format**, next to MP3 and WAV. FLAC keeps the recording's full quality in a smaller file than WAV. Opus and AAC are small lossy files, and each has its own bitrate list. All three get the title, artist and album. FLAC and AAC also get the cover. Opus can't hold a cover, so its files have none. Trimming works for all of them, and a trimmed FLAC loses no quality.
- **A choice when you press record partway through a song** Before, Autotape saved only the rest of the song under its full title and cover, and nothing said the start was missing. Now it asks you. **Restart this song** jumps your player back to 0:00 and records the whole song. **Wait for the next song** skips this one and records from the next track change. **Record from here** saves the rest, as before. In the first few seconds of a song nothing is asked.
- **A setting for that choice** Under **Settings → Behavior**, "When Recording Starts Mid-Song" can ask every time (the default), always restart, always wait, or always record from here. Restarting makes your music jump, so it only happens when you pick it.
- **Late-started songs are marked** A song saved from the middle shows an hourglass in the recordings list, and its details say how much is missing.
- **Each song says whether it was recorded in full** Every saved song has a mark in the recordings list. A green check means the whole song is there. An hourglass means the start is missing. A fast-forward means your player moved to the next song before this one ended. An octagon with an X means recording stopped before the song ended. A question mark means your player didn't report the song's length, so Autotape couldn't check. Point at a song's picture or name to see how much is missing.
- **A setting for incomplete songs** Under **Settings → Behavior**, "Incomplete Songs" decides what happens to a song that is missing its start or end: keep it with the rest (the default), move it to a `_partial` folder, or don't save it. Without a reported length only the start can be checked, so a song you started partway through counts and one with an unknown end does not. "Don't save them" never deletes a recording you ended with stop or pause: it goes to `_partial` instead.
- **Autotape updates itself** When a new version is out, Autotape tells you and shows what's new. Press **Download**, then **Restart to update**. You can also do it under **Settings → Updates**. Autotape checks for a new version when it starts and every six hours. It won't restart while you record or while a song saves. Pick **Later** and the same version won't ask again. Switch off **Check for updates automatically** to stop the checks.

### Changed

- **Restart needs a player that can jump back** Live radio and some browser players can't, so the choice isn't offered there. If a player ignores the request, Autotape waits for the next song and tells you why. It never assumes the restart worked.
- **The song position is current** Autotape used to read the position from the player's last update, which could be minutes old. It now adds the time since then.
- **Saving a song takes one pass** Autotape used to save the song, then open the whole file again to add the title, artist and cover. One step does both now, so saving is quicker.
- **The bitrate list follows the format** Changing the format moves your bitrate to the closest choice the new format offers.
- **New installer and portable download** The installer is now `Autotape3000-win-Setup.exe`. It is about 184 MB, up from about 150 MB. The portable version is now a zip: unzip it and open `Autotape 3000.exe`. Earlier versions can't update themselves, so install this one by hand. With the installer, run it once and remove the old copy in Windows Settings. Your settings stay. With the portable version, copy your old `Autotape3000-data` folder next to the new exe.
- **The project page shows the app** The README now has an animation of recording and pictures of the main window, Settings, the trim editor and the update window. They are retaken from the real window whenever the interface changes.

### Fixed

- **A song you paused and resumed was saved as if it were whole** The part recorded after the resume now shows as started late. The part before the pause shows as cut off when its end is missing.
- **A resume after pausing twice could go unrecorded** If you paused, the player moved to the next song, and you paused again within a moment, the next time you pressed play nothing was recorded. It records now.
- **A song could be saved too short when the next song started paused** If your player loaded the next song paused, partway in, the end of the song before it was cut off. It is saved whole now.
- **A wrong song length no longer gives a wrong mark** If a player reports a length that doesn't fit the song (for example an old song's timeline), the song shows "not checked" instead of a made-up mark.
- **"Overwrite existing" no longer deletes the old file too early** The old file used to be deleted as soon as a recording of the same song began. If that recording was then dropped (too short, or incomplete), the old song was gone. Now the old file is only replaced when the new recording is about to be saved.
- **Extra background helpers after changing the audio source** Switching the source in Settings could leave a second media helper running. Only one runs now.
- **The record button said "after this song" while it was only waiting for you** It now says it stops right away.
- **Keyboard focus is kept when you answer the question** The question no longer takes focus while you type elsewhere, and focus goes back to the record button once you answer.
- **A settings file with a format or bitrate that doesn't fit is repaired** An unknown format becomes MP3, and a bitrate the format doesn't offer moves to the closest one. Before, the Settings screen could fail to open.
- **A failed save no longer leaves a broken file** Autotape writes each song under a temporary name and moves it into place once it is complete. If the computer crashes or the disk fills up midway, you won't find a half-finished MP3 that looks saved.

## [2.7.1] - 2026-12-18

### Changed

- **The built-in ffmpeg is up to date** The app shipped an ffmpeg from 2018. It now ships version 6.1.1, which has eight years of audio and bug fixes. Recording works the same. If you set your own ffmpeg path in Settings, nothing changes for you.

### Fixed

- **Cameras no longer show up as audio devices** Newer ffmpeg versions list devices in a different layout. The device list now reads both layouts and shows only audio devices, so a webcam never appears as a recording source.

## [2.7.0] - 2026-12-17

### Added

- **Track details on hover** — Point at a song's picture or name for one second (or tab to it) to see its full title, artist, album and recorded time. A saved song also shows its length, format, file name and folder. A skipped or failed song shows the reason.

### Changed

- **Stop now waits for the song to end** — Clicking the stop button once lets the song that is recording finish and saves it in full, then recording stops by itself. The button and the text below it say "Stops after song". Click it a second time to stop right away. If nothing is recording yet, one click stops at once. If the music stops or pauses while the app is waiting, recording stops too.

### Fixed

- **A song that already exists is listed once** — When "skip duplicates" was on, a song's album or artwork arriving late, or pausing and resuming it, could add a second "already exists" row and record the song again. It now shows once. A song that comes round again after a different song, or whose file is not there any more, is handled as new.
- **A skipped song stays skipped past midnight** — With a date folder, a song that kept playing after midnight was recorded again. It is now still recognised as the one already skipped.
- **Another release of a song is not skipped** — A song with the same title and artist but a different album was treated as the one already skipped. It now gets its own row and is recorded.
- **A missing output folder is reported** — If the output folder could not be reached when a song started, the song was dropped without a word. It now shows an error row with the reason.
- **Details for a song saved in the root of a drive** — The folder in the details card showed `C:` instead of `C:\`.
- **Failed recordings give a reason** — A recording that failed in an unusual way could show an error row with no reason. It now shows what is known, or "Unknown error" when nothing more is.
- **Two songs that finish together no longer get mixed up** — Two song rows added at the same instant could count as one, so trimming one song changed both. Each song's row now has its own identity.
- **The recordings list is now in song order** — A song that took a few seconds to save could appear above a later song that was skipped or failed right away. The list now puts the song that started last at the top, whatever order they finished in.
- **A crashed recording is now reported** — If the recording helper (ffmpeg) quits by itself while a song is recording, the recordings list now shows an error saying that song was not saved. Before, nothing was said. The app keeps listening and records again from the next song change. The computer is also no longer kept awake after such a crash.

## [2.6.2] - 2026-12-16

### Added

- **A log file for bug reports** — Autotape now writes what it does and what goes wrong to `%APPDATA%\autotape3000\logs\autotape.log`. Errors include their full details, crashes and window problems are recorded, and old logs are deleted so the folder stays under about 4 MB. The log lists song titles, so check it before you share it.

- **The portable version keeps its settings next to the exe** — It now stores settings, theme, window position and the log in an `Autotape3000-data` folder beside `Autotape3000-portable.exe`, so you can carry both on a USB stick. If that folder can't be written to, it uses the usual `%APPDATA%` folder and says why in the log. Recordings still go to the folder you chose in Settings. The README now compares the installer and the portable version.

### Fixed

- **"Nothing playing" no longer sticks after a song change** — When a song's name arrived a moment after the song started (for example when a track restarts or repeats), the app kept showing "Nothing playing" even though it was recording. The title and artist now appear as soon as they are known.
- **The text under the record button no longer jumps** — Pointing at the button used to push everything below it down a little when the hint appeared, and starting or stopping a recording did the same. The space is now kept free, so nothing moves.
- **You now see it when a recording fails to start or stop** — The failure shows up as an error in the recordings list. Clicking the record button twice quickly also no longer sends two requests, which could record the same song twice.
- **A setting that can't be saved now says so** — The change is undone and Settings shows a message, instead of showing a value that was never stored. A change made in the setup wizard is no longer overwritten by your next edit in Settings.
- **Setup no longer finishes without saving** — If your settings couldn't be loaded or saved, the setup wizard now stays open and tells you. Before, it closed and dropped your choices.
- **The trim window can't be closed while it saves** — The X button is now off during a save, like Cancel, so you always see whether the save worked.
- **A broken ffmpeg is named as the problem** — If ffmpeg can't run, the audio device list now says so and points you to the ffmpeg setting. Before, it claimed no capture device existed. Changing the ffmpeg location while the app is still starting also no longer leaves "Automatic" on a device the old ffmpeg found.
- **More artist names make valid folders** — Names like "COM¹", and very long names that end in an emoji, no longer produce folders Windows can't create.
- **The Settings text no longer promises FFmpeg setup** — The setup wizard never had an FFmpeg step.
- **Security updates** — The app's Electron engine and the tools used to build it are updated to fix known security problems.

### Changed

- **The cassette's key now says REC** — It used to say "Start" next to a play triangle, which looked like a button for playing the song. It now shows a dot and "REC", like the record key on a tape deck.
- **The sidebar stays full size in short windows** — The cover art and the record button used to shrink when the window was short. They now always keep their full size. To make room, the window can't be made shorter than 600 pixels (it was 480), and a window you had sized shorter opens at 600. On a screen with less room than that above the taskbar, the window can still shrink to fit the screen.
- **Plainer wording across the app** — The text under the record button, the silence warning, the empty recordings list and the trim tool say "recording" and describe what happens. "Ready to roll" now reads "Ready to record", and a song that is saving shows "Saving…" instead of "Rewinding…". Clicking the app title five times no longer shows the hidden "Tuned in." message.
- **The cassette's light glows while recording** — You can now tell the cassette is taping even with animations turned off in Windows.
- **The download is smaller** — The app no longer packs in development files and a second copy of the media helper. The installer and portable files drop from about 230 MB to about 147 MB.
- **The cassette's recording light is calmer** — It used to be a bright, pure red that didn't fit the app's warm palette. It now uses the app's recording tone (a soft terracotta), so it sits closer to the "Recording" dot and the pulsing ring. On the light theme the dot and ring are a deeper shade, so the light still looks a little brighter than they do.

## [2.6.1] - 2026-11-29

### Changed

- **The text under the record button now reacts instead of saying "Click to start"** — It tells you what's happening: "Waiting for music", "Paused", or "Ready to roll". When you point at the button (or tab to it) it says what pressing will do, and on the cassette the small light turns amber while music is playing and the deck is ready. The song's name isn't repeated there, since Now Playing already shows it. The rotating taglines are gone too: while recording it now simply says "Recording".
- **The cassette's hover shadow is fixed** — Pointing at the cassette used to show a wide, smudgy glow that was cut off at both sides. It now lifts slightly with a small, clean shadow underneath.
- **The recording pulse is calmer** — The red ring around the record button now fades in and out slowly and faintly instead of flashing, and the small red "live" lights blink more softly. Nothing animates if your system has "reduce motion" on.

### Removed

- **Trim presets are removed** — The trim editor no longer has "Save as preset" (per song or for all songs) or the "preset saved" badge, and recordings are no longer trimmed automatically from a saved preset. Presets you saved earlier are ignored.

### Security

- **The app is stricter about what it will accept and act on** — Links only open in your browser if they're ordinary web links. Trimming and playback preview only work on recordings made in the current session, trims with impossible ranges are refused, and the app only listens to its own window. Settings are checked when saved: the output folder and a custom ffmpeg location must be full paths (ffmpeg must be an .exe), and a value that isn't accepted now shows "Not saved" under the field instead of being quietly used.

### Fixed

- **"Default Audio Output" is now "Automatic", and it no longer misleads** — It never recorded your PC's default output; it picked whichever device Windows listed first, often a microphone. Automatic now picks a virtual cable or Stereo Mix if you have one, and its label shows exactly which device it chose (or says no virtual cable was found). Setup and Settings now explain that the device must carry your music, and the "WASAPI" label is gone. Your saved choice keeps working.
- **Why a recording was "Skipped" or failed is now readable without a mouse** — The reason used to appear only when hovering the label. You can now Tab to it, and screen readers read the reason along with the label.
- **Screen readers now announce each new recording** — When a track is saved, skipped or fails, you hear which track it was and what happened. The recording list is also now a proper numbered list, so a screen reader reports where you are in it ("3 of 120").
- **The trim and open-folder buttons are easier to see** — They used to be nearly invisible until you hovered a row; they now stay clearly visible.
- **Small text is easier to read** — The smallest text (10px) is now 11px, and the faintest grey text is a shade darker.
- **Tabbing no longer stops on the app title** — It's a hidden easter egg that only reacts to the mouse, so it no longer shows up as a button.

## [2.6.0] - 2026-10-01

### Added

- **Recordings can now be saved into folders** — A new "Save Into Folders" option in Settings sorts what you record into subfolders: by artist, by artist then album, by recording date, by year then month, by date then artist, or a pattern of your own (for example "{artist} ({year})"). File names stay the same, and folders are only created when a recording is actually saved. A song counts as a duplicate only if it's already in the folder it would be saved to, so the same song recorded on a different day isn't skipped when you sort by date. The default is still one folder.
- **A new "Record Button" option in Settings lets you swap the spinning vinyl record for a cassette tape** — Its two reels turn and a small red light glows while you're recording; otherwise it holds still (reels also stay still if your system has "reduce motion" on). The cassette is the default; the vinyl record is still there if you prefer it.
- **A new "Album Art Size" option in Settings lets you make the recording list's cover thumbnails Small, Medium or Big** — Big is the default; Small gives a more compact list.

### Changed

- **The app now uses far less processor power** — Sitting idle it costs almost nothing (before, a small animation ran non-stop and kept the processor busy), and while recording it uses roughly 60% less, with the record-button ring, the cassette and the tape counter looking the same as before. The tape's size now changes in tiny steps rather than a constant glide, which is too small to see.
- **The app's interface files are about 60% smaller** — They're now compressed, so the window loads a little faster.
- **Recording time on the cassette now looks like a tape counter** — Each digit sits in its own little drum and rolls over as the seconds tick by, and minutes are no longer padded ("0:22" instead of "00:22"). It holds still if your system has "reduce motion" on. The vinyl keeps its plain timer.
- **The wording now has a mixtape feel** — With the cassette on, the button reads "Press play on tape" and "Side A ready" (and "Side A rolling" while recording); a track that's just finished saving shows "Rewinding…"; the empty list says "No tapes yet"; the trim editor's handles hint "Fast-forward" and "Rewind" on hover, and saving says "Splicing…". The vinyl keeps its record-shop wording.
- **It's now much clearer that clicking the tape starts and stops recording** — The button on the cassette says "Start" or "Stop", gives a gentle pulse a few times after launch (unless your system has "reduce motion" on), shows a tooltip on hover, and the caption under it reads "Click to start".
- **The recording list now looks like the track listing on the back of a CD case** — Each recording is a single numbered line ("01  Title — Artist ········ 3:45") with a dotted line leading to its time, with an album-art thumbnail beside the title, instead of a large card. Track numbers follow recording order (oldest is 01), so a track keeps its number when you search. The list fits noticeably more recordings on screen.

### Fixed

- **Settings no longer flashes "Loading settings…" each time you open it** — Your settings are now read once when the app starts and reused, so the tab opens fully filled in. If they ever can't be read, it says so and offers a "Try again" button instead of waiting forever.
- **The app no longer freezes at launch while it checks for ffmpeg** — On the first start after a long idle (or when your antivirus is slow to open ffmpeg), the check used to hold up the whole window for several seconds. It now happens in the background.

## [2.5.5] - 2026-08-23

### Changed

- **"Skipped" and "Error" labels in the recording list are easier to spot at a glance** — They now use the same bold, uppercase style as other status labels in the app instead of small plain text that blended in with timestamps and other fine print.
- **Tooltips now have a small pointer connecting them to what they're describing, and a bit more visual lift** — Helpful once several small icon-only buttons sit close together, like the zoom controls in the trim editor or the trim/open-folder buttons in the recording list.
- **The recording time in the recording list could be mistaken for the duration next to it** — Both were shown as plain "M:SS"-style numbers with nothing to tell them apart, especially on 24-hour clocks. The recording time now has a small clock icon in front of it.
- **The recording list's timestamp/status and its Trim/Open buttons ran together as one cluster** — There was no visual break between "what happened to this recording" and "what you can do about it." A bit more space now separates the two groups.
- **The recording time's tooltip used a plain unstyled browser tooltip instead of the app's own tooltip style**, and **the Trim/Open buttons showed no hover highlight, just a faint color shift** — both easy to miss. The time now shows the app's styled tooltip with the full date, and both buttons get a visible background highlight on hover.
- **Searching the recording list used to snap rows into their new positions instantly** — Rows now glide smoothly into place, and a track that starts matching again as you clear or broaden your search fades gently back in instead of popping into view.

### Fixed

- **Keyboard users could tab out of first-time setup into the app behind it** — Since setup can't be skipped on a first run, this meant the very thing it was supposed to prevent. Keyboard focus now stays inside the setup window until it's completed or closed. The same fix now applies to the trim editor and the "no audio detected" warning.
- **The dark/light mode toggle had no label for screen readers** — It announced only as "button" with no indication of what it did. It now announces "Switch to light mode" or "Switch to dark mode".
- **The spinning record button, recording pulse ring, and playing equalizer bars ignored your system's reduced-motion setting** — If you have "reduce motion" turned on in Windows, these now hold still (or show a static snapshot) instead of animating continuously, while still showing the same information at a glance.
- **Previewing a trim on a long recording could make playback stutter** — The trim editor's waveform was being fully recalculated, and separately fully redrawn, on every single frame while a preview played, not just when you zoomed or scrolled it. Both are now only redone when the view actually changes; playback just moves the playhead line over the already-drawn waveform, so playback stays smooth.
- **The sidebar's "Click to record" label could get cut off at the smallest window size** — At the app's minimum size, the album art and record button left no room for the status text below them. The sidebar now compacts itself at small window heights so nothing gets clipped.
- **Screen reader users had no quick way to jump between the title bar, the Now Playing/record pane, and the Recordings/Settings pane** — The window now exposes proper header/main landmarks plus labeled sections for each pane, so navigating by region or heading works like it does in other apps.
- **Starting your very first recording briefly showed a confusing "No matches, nothing found for ''" message** — while that first recording was still being saved and the list had nothing else in it yet. The list now just shows the in-progress recording, with no stray message underneath.
- **Screen reader users couldn't jump straight to the Output, Source, Behavior, or Advanced sections in Settings** — Those section labels were plain text, not real headings. They're now proper headings, so heading-navigation works there too.

### Security

- **Updated several behind-the-scenes packages used for building and testing the app** to their latest safe versions, closing a batch of known security advisories flagged by GitHub. None of these affected the app as it runs on your computer.

## [2.5.4] - 2026-08-18

### Changed

- **Settings is now organized into groups** — Output, Source, Behavior, and an Advanced section for the rarely-touched ffmpeg path and setup wizard, instead of nine settings all sitting in one flat list.
- **Recording rows now show when they were captured**, not just how long they are.
- **Settings' audio device list now highlights recommended virtual-cable devices**, matching the same grouping first-time setup already used.

### Fixed

- **The trim editor's start/end handles couldn't be used without a mouse** — Keyboard users could zoom into a recording but had no way to actually set a trim point. The handles can now be tabbed to and nudged with the arrow keys (hold Shift for bigger steps).
- **Settings labels didn't match the rest of the app** — Field labels in Settings ("Output Folder", "Format", "Bitrate", etc.) were larger and styled differently from every other section label in the app. They now match.
- **A few small text labels were smaller than the rest of the app's fine print** — Bumped up to match.
- **Reopening first-time setup from Settings had no way out** — If you opened "Setup" to re-check your device or folder, you had to click through every step to close it. It can now be closed at any time with the X or Escape key (the very first setup still can't be skipped).
- **First-time setup's last button said "Start recording" but didn't start one** — It only closed the setup window. Renamed to "Finish setup" so it says what it actually does.
- **Setup didn't warn early enough about needing a virtual audio cable** — If no virtual cable was found on your PC, the device list showed no guidance until after you'd already picked something. It now explains upfront, before you choose, with a link to get one.
- **The Now Playing artwork glow used the wrong color in light mode** — It was hardcoded to the dark-theme accent color, so it looked off after switching to light mode. It now follows the current theme correctly.
- **The ffmpeg "auto-detect" button in Settings could silently clear a working custom path** — Clicking it always reset your custom ffmpeg location, even if detection came up empty. It now only resets it when detection actually finds something.

## [2.5.3] - 2026-08-17

### Added

- **Search box in the recording list** — Type a title or artist to quickly filter down to it once you've recorded a lot of tracks.

### Changed

- **Recording list rows got a visual refresh** — Bigger album art, a distinct card look for each row, and better-aligned status icons.
- **Successful recordings no longer show a checkmark icon** — Only skipped and failed recordings get a status icon now; a clean recording is shown by its absence, keeping the list quieter.
- **The recording list stays fast no matter how large your archive gets** — Previously, a list of thousands of recordings could take several seconds to open and make searching feel sluggish. The list now only renders what's on screen, so it opens and searches instantly regardless of how many recordings you've saved.
- **A freshly saved recording now settles into the list with a brief glow** — When a track finishes saving, it now visibly lands at the top of the list with a soft highlight, instead of just silently appearing.
- **Small uppercase labels in the recording list now match in size** — "RECORDINGS", "NO TRACKS YET", "NO MATCHES", and "CLEAR SEARCH" previously rendered at three slightly different sizes; they're now consistent.

### Fixed

- **A long track title or artist name broke the whole recording list** — If one recording had a very long title, every row in the list would stretch far past the visible area, pushing the duration, status, and Trim/Open buttons off-screen. Long titles now truncate correctly instead.
- **Trim and Open-folder buttons were invisible when reached by keyboard** — Tabbing to these buttons showed no visual indication they were focused. They now show a focus ring.
- **Searching while a recording was still saving could hide the "no matches" message** — If nothing matched your search while a track was actively being saved, you'd see no explanation and no way to clear the search. Both now show correctly at the same time.
- **Recording rows had no visible margin from the panel edge** — Rows could sit flush against the panel's border on the left, right, and bottom. They now keep a consistent gap on every side, matching the search bar above them.
- **Recordings over an hour showed a wrong-looking duration** — A recording over 59:59 (e.g. a long DJ mix) showed as "125:30" instead of "2:05:30".
- **Long titles or artist names had no way to see the full text** — Hovering a truncated title or artist now shows the full text in a tooltip.
- **Trim and Open-folder buttons were easy to miss** — They only appeared on hover, so their existence wasn't obvious. They now stay faintly visible at all times and brighten on hover or focus.
- **A failed trim save gave no indication anything went wrong** — If saving a trimmed recording failed, the dialog just quietly returned to normal with no message. It now shows what went wrong and lets you try again.
- **The first-run setup window now appears with a bit of polish** — It used to pop in instantly; it now fades and settles in like every other dialog in the app.
- **The "no audio detected" warning used the wrong color and tone** — It looked the same as a routine notice instead of a warning, and read like generic software copy. It's now shown in the app's warning color with copy that matches the app's voice.
- **The trim editor's checkboxes didn't match the rest of the app** — "Save as preset" and "Apply as global default" used plain browser checkboxes instead of the app's usual toggle switches, and the Save button used the wrong accent color. Both now match the rest of the app.

## [2.5.2] - 2026-08-16

### Added

- **"Encoding…" indicator while a recording is being saved** — After a track finishes, saving it to MP3/WAV now briefly shows a spinner in the recording list instead of appearing to do nothing until the file shows up.

### Changed

- **Now-playing detection uses less background CPU** — Autotape now reacts to song changes, pauses, and skips using Windows' own media notifications instead of checking many times per second in the background.

### Removed

- **The hidden "type TRON" theme easter egg** — Typing "tron" no longer switches the app into its secret Tron-styled look.

### Fixed

- **Trim preview showed "failed to fetch" instead of loading the waveform** — In an installed (non-dev) build, opening the trim tool to preview and trim a recording could fail immediately with a generic "failed to fetch" error instead of showing the waveform. Recordings are now read directly rather than through a fetch that could be blocked in this situation, so the trim preview loads reliably.
- **Typing in Settings could briefly stutter** — Editing the output folder or ffmpeg path fields saved to disk on every keystroke. Saves are now grouped together and written a moment after you stop typing, so nothing is lost but typing stays smooth.
- **Hardened saved-file naming against unusual track metadata** — Song titles/artists come from whatever app is playing music, so a file name is now double-checked to always land inside your chosen output folder no matter what characters that metadata contains.
- **Hardened album art and audio preview loading** — The internal links used to load album art and audio previews are now double-checked to only ever load files from the app's own temporary folder.
- **Background recording process could be left running after closing the app** — In some cases, quitting Autotape didn't stop the background audio-capture process, leaving it running unseen. It's now always stopped when the app quits.
- **Saving song info (title/artist/cover art) into a file could briefly stall the app** — Writing this info, especially with large cover art, now happens without blocking the rest of the app.
- **A quickly replayed song could silently overwrite its own earlier recording** — If the same track was recorded twice in close succession (e.g. played again right after finishing), the second save could land on the exact same file name as the first while it was still being written, losing one of the two recordings instead of saving both.
- **Recordings could lose a small sliver of audio right at the start of a song** — When a track change was detected before the new song's title had arrived yet, Autotape briefly assumed the new song hadn't started playing at all, which could trim slightly too much off the beginning once it saved. It now uses the actual reported playback position, so the trim lines up correctly.

## [2.5.1] - 2026-08-15

### Added

- **Trimming a recording no longer double-compresses MP3s** — If you trim an MP3 shortly after it's recorded, Autotape now uses the original uncompressed audio behind the scenes instead of re-compressing the already-compressed file a second time, avoiding an extra generation of quality loss. The original audio is kept temporarily and cleaned up automatically after a while; if it's no longer available, trimming still works exactly as before and you'll see a warning that quality may be slightly reduced.

### Removed

- **"Capturing" track box during recording** — The small box showing the artist and title of the track currently being captured has been removed from below the record button.

### Fixed

- **Track-detection process could restart in a tight, endless loop** — If the background process that reads currently-playing track info kept failing to start (for example, blocked by antivirus or a PowerShell execution policy), it would retry every second forever. It now waits longer between each failed retry (up to 30 seconds) and gives up with an error message after 10 failures in a row, instead of retrying indefinitely.
- **Giving up after repeated failures could be silently undone** — After the track-detection process gave up, changing the app/source filter in Settings could unintentionally kick off a fresh unbounded retry loop instead of staying stopped.

## [2.5.0] - 2026-07-12

### Added

- **App version now shown in Settings** — The Settings panel footer displays "Autotape 3000 v{version}", read via a new `app:get-version` IPC channel (`app.getVersion()`) exposed through the preload bridge as `getAppVersion()` and a `useAppVersion()` hook. Previously there was no way to check which build was installed from within the app itself.

### Fixed

- **Title bar overlay briefly flashed light on a dark-themed launch** — `createWindow()` hardcoded a light `titleBarOverlay` in the `BrowserWindow` constructor; the correct color only arrived later via the renderer's `useEffect([theme])`, which runs after the window's first frame is already composited and shown. Added `src/main/services/ThemeStore.ts` (persists the user's chosen theme to `theme.json` in `userData`, mirroring `SettingsStore`'s pattern) and two IPC channels: `theme:get` — resolves the persisted theme, falling back to `nativeTheme.shouldUseDarkColors` — and `theme:save`. `createWindow()` now uses `resolveInitialTheme()` for the initial overlay colors, and `App.tsx`'s theme effect calls `saveTheme()` alongside its existing `setTitleBarOverlay()` call so the next launch's initial overlay always matches the last chosen theme instead of a hardcoded default.
- **`package.json` version was frozen at `2.0.0` since project scaffolding** — Every release since has been tracked in `changelog.md` but never reflected in `package.json`, so `app.getVersion()` (and anything else reading the package version) would have reported a version 5 releases stale. Bumped to `2.5.0` to match this release.
- **Pre-existing `tsc` errors surfaced while touching these files** — `SettingsPanel.tsx` had an unused `useCallback` import; `SongTrimModal.tsx`'s `drawWaveform` computed an unused `clrAmberDim` color that was never applied to the canvas (the cut-region wash overlay already de-emphasizes those areas); `test/setup.ts` referenced the ambient `beforeEach` global without importing it, which only worked at runtime (vitest's `globals: true`) but not under `tsc --noEmit`. Removed the two dead values and added the missing `import { beforeEach } from 'vitest'`, matching every other test file's explicit-import style.

## [2.4.2] - 2026-07-10

### Added

- **`AudioRecorder` unit tests** — New `src/main/services/__tests__/AudioRecorder.test.ts` covers the two behaviors from 2.4.1 that had no direct test coverage: the ffmpeg capture args no longer forcing a 44.1kHz sample rate, and `retrimFile` re-encoding MP3s in ABR mode at the source file's probed bitrate (with a 192kbps fallback when probing finds nothing usable), while WAV re-trims skip probing entirely and stream-copy instead.
- **Native toast + taskbar flash on silence detection** — The in-app silence modal was only visible if Autotape's window happened to be focused, but the app is meant to run in the background while you use something else. `wireSplitter`'s `silenceWarning` handler now also fires a native Windows `Notification` (so it lands in the notification center even if the app is minimized or behind another window) and calls `mainWindow.flashFrame(true)` when the window isn't focused, which Windows automatically stops once the user activates the window. `audioDetected` clears the flash if silence resolves before the user comes back.

### Changed

- **Native title bar buttons for Windows 11 Snap Layouts** — Replaced the custom-drawn SVG minimize/maximize/close buttons with Electron's `titleBarOverlay` (`frame: false` → `titleBarStyle: 'hidden'` + `titleBarOverlay`), so Windows renders and hit-tests the real system buttons. Hovering the maximize button now shows the OS's Snap Layouts flyout, matching apps like VS Code and Windows Terminal. The overlay's colors sync with the app's light/dark theme toggle via a new `window:set-titlebar-overlay` IPC channel; the old `window:minimize`/`maximize`/`close`/`is-maximized` channels were removed as dead code.

### Fixed

- **Theme now defaults to the OS light/dark preference on first run** — `App.tsx` previously fell back to a hardcoded `'light'` whenever no theme was saved in `localStorage`, ignoring `prefers-color-scheme` entirely. It now checks `window.matchMedia('(prefers-color-scheme: dark)')` and only falls back to `'light'` if there's no saved choice and no OS signal available.
- **Tailwind arbitrary-value syntax for the recording/error accent** — `ring-(--rec-500)`, `text-(--rec-500)`, and `bg-(--rec-500)` in `RecordButton.tsx`/`RecordingLog.tsx` used Tailwind v4's CSS-variable shorthand syntax; switched to the more broadly-recognized `ring-[var(--rec-500)]`/`text-[var(--rec-500)]`/`bg-[var(--rec-500)]` bracket form for compatibility with tooling that doesn't parse the shorthand. Verified both forms compile to identical output CSS, so this is a no-op at runtime.

### Removed

- **Committed TypeScript build cache** — `tsconfig.node.tsbuildinfo` (a machine-specific incremental-build artifact) was tracked in git; removed it from tracking and added `*.tsbuildinfo` to `.gitignore`.

## [2.4.1] - 2026-07-07

### Added

- **`TrackSplitter` unit tests** — New `src/main/services/__tests__/TrackSplitter.test.ts` covers the splitter's state machine with faked `AudioRecorder`/`GsmtcService`/filesystem collaborators and a controlled clock: warm-recorder pre-roll trim math and precise duration calculation across a track change, dropping short recordings on track change, duplicate detection both before a recording starts and after a sentinel recording's metadata resolves, in-place metadata updates that don't restart an in-progress recording, and graceful-vs-fast stop selection.
- **Hover tooltip explaining why a recording was skipped** — The Recording Log's "skipped" status label is now wrapped in the same hover tooltip the "error" label already had. `TrackSplitter` previously left `error` unset on the two duplicate-detected-before-recording paths and the duplicate-detected-at-finalize path, so those rows gave no indication of why they were skipped; all three now set a `"A file with this name already exists (duplicate action: skip)"` reason, alongside the existing short-recording-drop reason.

### Fixed

- **Recording no longer force-resamples to 44.1kHz** — `AudioRecorder`'s ffmpeg capture args dropped the hardcoded `-ar 44100` output option. Previously every recording was resampled from whatever rate the DirectShow device negotiated (commonly 48kHz on Windows) down to 44.1kHz via swresample, even for WAV output — so "WAV (lossless)" wasn't actually bit-faithful to the source. Both WAV and the MP3/LAME encoder handle 48kHz natively, so the capture now preserves the device's native sample rate.
- **MP3 encoding uses ABR instead of CBR** — `AudioRecorder.encodeToMp3` now passes `-abr 1` alongside `-b:a` so LAME targets the selected bitrate in average-bitrate (VBR-style) mode instead of strict constant bitrate. This gives better quality per file size at the same nominal bitrate while keeping the existing bitrate selector (128–320 kbps) meaningful.
- **Re-trim now preserves the original bitrate** — `AudioRecorder.retrimFile` previously re-encoded MP3s at a hardcoded `-q:a 0` (~245kbps VBR) regardless of the file's original bitrate, so trimming a 128kbps recording would balloon it to ~245kbps. It now probes the source file's nominal bitrate via ffmpeg's stream info and re-encodes at that same bitrate (ABR), falling back to 192kbps only if probing fails.
- **Debug-only PowerShell scripts no longer ship in production builds** — `electron-builder.yml`'s `extraResources` filter bundled every `scripts/**/*.ps1` file, pulling the dev-only `gsmtc_probe.ps1` and `debug_art.ps1` diagnostic tools into the packaged app. The filter now lists only `gsmtc.ps1` and `gsmtc_loop.ps1`, the two scripts `GsmtcService` actually invokes at runtime.
- **Recording/error coral now repaints correctly in Tron mode, and meets contrast in light mode** — The "recording" coral (`#d9826f`) and related accents were hardcoded as Tailwind arbitrary hex values in `RecordButton.tsx` and `RecordingLog.tsx` instead of living in `index.css` alongside the amber scale.
- **Pinned the package manager to pnpm** — Added `"packageManager": "pnpm@10.32.1"` to `package.json` and switched `build:win` to call `pnpm run build`. `.npmrc`'s `shamefully-hoist` is a pnpm-only setting; running scripts with plain `npm` (as `build:win` did internally) triggered a `npm warn Unknown project config "shamefully-hoist"` on every invocation. Use `pnpm`, not `npm`, for scripts in this repo.
- **Copyable text in read-only path/error fields** — The app-wide `user-select: none` in `index.css` (for the native-app feel) also blocked selecting the Output Folder and ffmpeg-path inputs, the "Auto-detected: …" hint, and the Recording Log's error-tooltip text — exactly the strings a user would want to copy into a search or bug report. Added `select-text` to those specific fields in `SettingsPanel.tsx`, `OnboardingWizard.tsx`, and `RecordingLog.tsx` so they remain selectable while the rest of the UI stays non-selectable.

### Removed

- **Dead `compact` variant of `RecordButton`** — Removed the unused `compact` prop and its ~35-line alternate rendering branch. It defaulted to `false` and no caller ever passed `true`, so it was a second design to maintain with no current purpose.

### Security

- **Renderer runs sandboxed** — `sandbox: false` in the `BrowserWindow`'s `webPreferences` is now `sandbox: true`. The preload script only uses `contextBridge`/`ipcRenderer` (no other Node built-ins), which Electron's sandboxed preload context fully supports, so this is a defense-in-depth tightening with no functional change: the renderer already had no `nodeIntegration` and all main-process access already went through the `contextBridge` API surface.
- Bump electron & vite; add pnpm overrides

## [2.4.0] - 2026-04-03

### Added

- **Interactive Song Trim Modal** — A `SongTrimModal` dialog lets you visually preview and adjust the start and end points of any saved recording before committing to the file. Open it by hovering a recording entry and clicking the scissors icon. The modal decodes the audio with the Web Audio API and draws a live waveform, with two draggable amber handles that control the trim region. Clicking the waveform area also moves the nearest handle. A "Preview trim" playback button auditions the selected segment using an `AudioBufferSourceNode`.
- **Trim preset system** — After adjusting a song's trim you can check "Save as preset for future recordings". The offsets (start and end trim amounts) are stored per song identity (`artist|||title`) in `trim-presets.json` in the app's userData folder. A "global default" preset (apply to all songs) is also available via a second checkbox. Presets are automatically applied in `TrackSplitter._finalizeStoppedRecording` so recurring songs are trimmed correctly without any manual steps. An existing preset badge with a delete button is shown in the modal header.
- **`TrimPresetsStore` service** — New `src/main/services/TrimPresetsStore.ts` provides `getTrimPreset`, `saveTrimPreset`, `deleteTrimPreset`, and `loadAllTrimPresets`.
- **`AudioRecorder.retrimFile()`** — New static method re-encodes a saved MP3 or trims a WAV in-place to the exact `[startSec, endSec]` range using ffmpeg (MP3 preserves ID3 metadata via `-map_metadata 0`).
- **`autotape-audio://` Electron protocol** — Registered alongside `autotape-art://` to serve local audio files to the renderer's Web Audio API without needing `webSecurity: false`.
- **IPC trim handlers** — `trim:apply`, `trim:get-preset`, `trim:get-all-presets`, `trim:save-preset`, `trim:delete-preset` registered in the main process and exposed on `window.electronAPI`.
- **README screenshots** — Added a light/dark screenshot table at the top of `README.md` (images expected at `docs/screenshots/app-light.png` / `app-dark.png`).
- **README Audio Trimming section** — New dedicated section in `README.md` documents the waveform trim editor with drag-to-select, per-song presets, global presets, and in-place re-encode behaviour. Includes a screenshot (`docs/screenshots/trim-editor.png`).

### Changed (UI)

- **Recordings/Settings panel redesign** — Replaced the pill-style tab widget with a clean underline navigation bar (borderless separator line, active tab highlighted with an amber bottom indicator). The right panel card now has zero top padding so the tab navigation sits flush at the card edge. Recording list rows gained a left amber accent bar on hover, a subtle `ring-1` on album art thumbnails, and tighter typography (`13px` title / `11px` artist with `leading-snug`). Duration stamps use `tabular-nums` mono for stable column alignment. The empty state was redesigned with a framed icon container and smaller, more precise copy.

### Changed

- **Zoomable waveform in Trim Modal** — The waveform now supports up to 40× zoom via scroll wheel (centred on the cursor), a draggable zoom slider, and `+` / `−` buttons. A reset-to-full-view button appears when zoomed. Dragging a handle near the left or right edge auto-pans the view, and holding the middle mouse button drags to pan manually.
- **Relative trim offsets displayed** — The time labels below the waveform now show both absolute timestamps (`0:01.3`) and relative offsets from the file boundaries (`+1.300s from start` / `−0.500s from end`). The "Save as preset" checkbox label also shows the computed offset pair, and the existing-preset badge in the modal header now displays the stored offsets (e.g. `+0.300s / −0.500s`) instead of just "Preset saved", making it immediately clear the preset will work across different-length songs.

### Fixed

- **electron-builder config validation** — Fixed build failure caused by unsupported `portable` options in `electron-builder.yml` (`shortcutName`, `uninstallDisplayName`, `createDesktopShortcut`). These keys were removed to match `electron-builder` 26.x schema so Windows builds succeed again.
- **Trim modal contrast in light theme** — Amber color tokens (`--amber-300` through `--amber-700`) were hardcoded in `@theme inline` and did not swap for the light theme, leaving warm-cream labels (`#e2b59a`) on a parchment modal background (≈1.6:1 — WCAG fail). Tokens are now declared per-theme in `:root` and `[data-theme="light"]` and referenced via CSS variables in `@theme inline`. Light-mode values use dark brown tones (`amber-400: #7c5c4a`, 5.5:1) that meet WCAG AA for all text sizes. The `--z-600` muted-text token in the light theme was also adjusted from `#8a6a56` to `#836050` to achieve a 5.1:1 ratio, clearing AA for 10 px labels.

## [2.3.1] - 2026-03-25

### Added

- **Icons throughout the UI** — Added `lucide-react` icons to the tab triggers ("Recordings" with a library icon, "Settings" with a sliders icon), the Controls card header (microphone icon), and all settings section labels (folder, file-audio, gauge, radio, timer, headphones, file-minus, CPU icons). Icons use a consistent `w-3.5 h-3.5` size and subtle `text-zinc-500` tint to complement the existing design.
- **Vinyl record button affordance** — The idle vinyl now shows a `Play` icon in the center label, a brighter and larger hover glow, stronger scale-up on hover, and a persistent "Click to record" label below the disc to make the interactive intent immediately clear.

## [2.3.0] - 2026-03-25

### Added

- **ffmpeg path setting with auto-detect** — A new "ffmpeg Binary" field in the Settings panel lets you specify a custom ffmpeg executable path. Leave it blank to use the automatic resolution logic (bundled binary first, then system PATH). A spinning refresh button triggers a fresh detection pass and shows the resolved path as a hint below the field. The resolved path is persisted in `settings.json` and applied immediately on startup and every time settings are saved.
- **`FfmpegResolver` shared module** — All ffmpeg binary resolution logic (asar-unpack remapping, bundled probe, `where.exe` fallback) is now in a single `FfmpegResolver.ts` service, shared by both `AudioRecorder` and `AudioDevices`. Exposes `getFfmpegPath()`, `setFfmpegOverride()`, and `detectFfmpegPath()`.
- **`AudioRecorder.resetProbe()`** — New static method that clears the cached ffmpeg capability probe, so changing the binary path in settings immediately takes effect on the next recording start.

## [2.2.3] - 2026-03-25

### Fixed

- **`spawn EFTYPE` crash on startup** — On some Windows setups the `ffmpeg-static` bundled binary cannot be executed (producing `spawn EFTYPE` / `ERROR_BAD_EXE_FORMAT`). Both `AudioRecorder` and `AudioDevices` now probe the bundled binary at first use; if it fails they fall back to a system-installed ffmpeg found via `where.exe`. This eliminates the unhandled promise rejection that prevented recording from starting.
- **Unhandled promise rejection in `_doProbe`** — `AudioRecorder._doProbe` now wraps the ffmpeg probe in a try/catch, so if the binary can't be spawned the recorder defaults to `_wasapiSupported = false` instead of crashing with an unhandled rejection.
- **`_wasapiSupported` regex in `AudioRecorder`** — The regex `/\bD\s+wasapi\b/` (requiring exactly `D wasapi`) did not match the actual ffmpeg output (`DE wasapi`), causing WASAPI support to be wrongly detected as absent. Now uses `/\bwasapi\b/` consistently.
- **Virtual audio cable not discovered** — The dshow device parser required a `(audio)` suffix on each device line that modern ffmpeg versions do not emit. The parser now extracts only the "DirectShow audio devices" section of the output and matches device names without that suffix, so VB-Audio Virtual Cable and similar devices appear correctly in the settings dropdown.
- **Every song saved as error** — `AudioRecorder.encodeToMp3` and `AudioRecorder.trimWav` still referenced the old `ffmpegPath` module constant (renamed to `_bundledFfmpegPath` in v2.2.3). On systems where the bundled binary fails with EFTYPE, these static methods tried to spawn the broken path and threw, causing every recording finalization to report `status: 'error'`. Both methods now call `getFfmpegPath()` to get the resolved (and potentially system-fallback) binary.
- **Synchronous `spawnSync` calls in `_supportsWasapi` / `_getFirstDshowAudioInput` removed** — These methods previously re-ran ffmpeg synchronously on the main thread if `probe()` hadn't resolved yet. They now return cached values only (or safe defaults), relying on the async `probe()` call that is awaited before `start()`.

## [2.2.2] - 2026-03-25

### Fixed

- **Audio devices not listed** — `AudioDevices.ts` had two bugs: (1) it only read `stderr` from ffmpeg, but some ffmpeg builds write the `-devices` / `-list_devices` output to `stdout`, causing the backend detection to silently fail and return only the "Default" option; (2) it used the raw `ffmpeg-static` path without remapping `app.asar → app.asar.unpacked`, so the ffmpeg binary could not be spawned in packaged builds at all. Both are now fixed to match the pattern already used in `AudioRecorder.ts`.

## [2.2.1] - 2026-03-25

### Fixed

- **Warm recorder restart loop** — When ffmpeg exited immediately after warm-recorder start (e.g. device momentarily unavailable), the `stopped` / `error` handler re-entered `_startWarmRecorder()` synchronously, spawning a new process on every exit and creating a tight loop (10+ processes in 180 ms). The restart is now scheduled with a 1 s backoff via `_scheduleWarmRestart()`, and the timer is deduplicated so only one restart can be queued at a time. The timer is also cancelled in `_killWarmRecorder()` so no ghost restarts occur after `stopListening()`.

## [2.2.0] - 2026-03-24

### Changed

- **Vinyl record button** — The record button is now a spinning vinyl disc SVG: dark near-black disc with 8 warm-toned concentric groove rings, a specular highlight arc for depth, an amber center label (shifts terracotta while recording), and a spindle hole. The disc spins slowly at idle (8 s/revolution) and fast while recording (1.8 s/revolution). A stop icon overlays the center label while recording.

## [2.1.0] - 2026-03-24

### Added

- **Title click secret** — Clicking the "Spytify" title 5 times rapidly within 1.5 s reveals a brief "Tuned in." confirmation beside the logo.
- **Cassette tape empty state** — The recording log's empty state now shows an inline SVG cassette tape illustration with the copy *"No tracks saved yet — Hit record to start building your collection."* instead of plain text.
- **Rotating idle taglines on RecordButton** — When not recording, a tagline cycles every 3.5 s through: "Drop the needle.", "Ready to roll tape.", and "Cue the music."
- **Music-flavoured recording status** — The recording pulse label rotates every 4 s through: "Rolling tape", "Capturing the groove", "Laying down tracks", and "In the booth".
