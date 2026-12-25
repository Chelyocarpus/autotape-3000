# Autotape 3000

**Press record. Press play. Get a tidy folder of tracks.**

Build a music archive that's tagged from the start. Autotape saves each song as its own file, named after the artist and title, and fills in the title, artist, album and cover from your player. You don't have to type in tags, rename files or look for cover art afterwards.

**[Download for Windows](https://github.com/Chelyocarpus/autotape-3000/releases)** · [Set it up](#getting-started) · [Read the guide](docs/guide.md)

<!-- media:hero -->
![Autotape 3000 recording: pressing record, a song finishing and its row appearing in the list, then stopping](docs/media/demo.gif)
<!-- /media:hero -->

## Why you'll like it

- **You do nothing between songs.** Press play and walk away. Autotape notices each new song and starts a new file.
- **It works with the player you have.** A desktop player, a browser tab, or anything else that shows up in the Windows media controls.
- **You know what you got.** The list marks each song as complete, started late or cut off, so you don't find out months later.
- **Your files, your way.** Save as MP3, FLAC, Opus, AAC or WAV (WAV has no tags). Sort by artist, album or date. Skip songs you already recorded.
- **It's free and minds its own business.** Open source, no account, no tracking. It goes online only to ask GitHub for updates, and you can turn that off.

## See it in action

### Clean cuts between songs

Hear a bit of the last song at the start of the next? Drag the line into the silence, and Autotape cuts there from the next song on.

<!-- media:cut-calibration -->
![The calibration window with the last five song changes as waveforms: the line starts inside the music, is dragged into the silence between the songs, and the warnings go away](docs/media/cut-calibration.gif)
<!-- /media:cut-calibration -->

### Pressed record too late?

Autotape can restart the song, wait for the next one, or record from where you are. Too much at the end of a saved song? Trim it right in the app.

<!-- media:songs -->
| Trim a saved song | Start in the middle of a song |
|-------------------|-------------------------------|
| ![The trim editor: a waveform with a draggable start and end](docs/media/trim-editor.png) | ![The question Autotape asks when recording starts partway into a song: restart it, wait for the next one, or record from here](docs/media/mid-song.png) |
<!-- /media:songs -->

### Looks good day and night

A cassette deck with turning reels, in light and dark. If you're more of a vinyl person, swap the tape for a record.

<!-- media:themes -->
| Light | Dark |
|-------|------|
| ![Autotape 3000 in the light theme, with saved songs listed and a song playing](docs/media/app-light.png) | ![Autotape 3000 in the dark theme, with saved songs listed and a song playing](docs/media/app-dark.png) |
<!-- /media:themes -->

### Easy to live with

Each setting says what it does before you pick it. Updates wait until you say yes, and never interrupt a recording.

<!-- media:app -->
| Settings on one page | Updates when you say so |
|----------------------|-------------------------|
| ![The Settings tab: sound, song, file, look and app settings on one page](docs/media/settings.png) | ![The update window: the new version, its size, what is new and a Download button](docs/media/update-prompt.png) |
<!-- /media:app -->

## Getting started

You need Windows 10 or 11.

1. **Download** the installer, or the portable version if you'd rather not install anything, from [Releases](https://github.com/Chelyocarpus/autotape-3000/releases).
2. **Install [VB-Cable](https://vb-audio.com/Cable/)** (free) and [set your music player's output](docs/guide.md#audio-device-setup) to **CABLE Input**. This keeps calls and notification sounds out of your recordings.
3. **Open Autotape.** The setup asks what to record and where to save. Pick **CABLE Output** and a folder.
4. **Press record and play music.** Your first song shows up in the list when it ends.
5. **Done?** Click the button once to finish the current song, or twice to stop right away.

> [!TIP]
> Can't hear the music? In Windows Sound settings, open **CABLE Output** and turn on **Listen to this device**.

## More

- [Guide](docs/guide.md): every setting, the portable version, updates and [troubleshooting](docs/guide.md#troubleshooting)
- [Development](docs/development.md): build it yourself
- [Changelog](changelog.md): what's new
- [License](LICENSE): GPL-3.0
