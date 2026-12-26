# Autotape 3000

**Press record. Press play. Get a tidy folder of tracks.**

Build a music archive with less typing. Autotape saves each song as its own file. If your player shares the title, artist, album and cover with Windows, Autotape writes them into the file and names it after the artist and title. It can't fill in what your player leaves out, so some songs may still need tags from you.

**[Download for Windows](https://github.com/Chelyocarpus/autotape-3000/releases)** · [Set it up](#getting-started) · [Read the guide](docs/guide.md)

<!-- media:hero -->
![Autotape 3000 recording: pressing record, a song finishing and its row appearing in the list, then stopping](docs/media/demo.gif)
<!-- /media:hero -->

## Why you'll like it

- **It records your music player and nothing else.** On Windows 11, Autotape takes the sound straight from the app that plays your music. Calls, notification sounds and other apps stay out, and you don't need a virtual audio cable.
- **You do nothing between songs.** Press play and walk away. When your player reports a new song, Autotape starts a new file.
- **It works with the player you have.** A desktop player, a browser tab, or anything else that shows its songs in the Windows media controls. If you see the title and cover there, Autotape can save them.
- **You know what you got.** If your player shares the song's length, the list marks each song as complete, started late or cut off.
- **Your files, your way.** Save as MP3, FLAC, Opus, AAC or WAV (WAV has no tags). Sort by artist, album or date. Skip songs you already recorded.
- **It's free and minds its own business.** Open source, no account, no tracking. It goes online only to ask GitHub for updates, and you can turn that off.

## See it in action

### Clean cuts between songs

Hear a bit of the last song at the start of the next? Drag the line into the silence, and Autotape cuts there from the next song on.

<!-- media:cut-calibration -->
![The calibration window with the last five song changes as waveforms: the line starts inside the music, is dragged into the silence between the songs, and the warnings go away](docs/media/cut-calibration.gif)
<!-- /media:cut-calibration -->

### Pressed record too late?

Autotape can wait for the next song, record from where you are or, if your player allows it, restart the song. Too much at the end of a saved song? Trim it right in the app.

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

You need Windows 11. Windows 10 works too, with [one more step](#on-windows-10).

1. **Download** the installer, or the portable version if you'd rather not install anything, from [Releases](https://github.com/Chelyocarpus/autotape-3000/releases).
2. **Open Autotape.** The setup asks what to record and where to save. Keep **Music player only** and play a song: it shows up in the setup once Autotape finds your player.
3. **Press record and play music.** Your first song shows up in the list when it ends.
4. **Done?** Click the button once to finish the current song, or twice to stop right away.

> [!TIP]
> Leave your player's own volume up and use your speakers to turn the music down. A quiet player makes a quiet recording. In a browser, Autotape records every tab, so keep other tabs silent.

### On Windows 10

Autotape can't record a single app there. Install the free [VB-Cable](https://vb-audio.com/Cable/) first and [send your player's sound through it](docs/guide.md#recording-from-a-device). The setup then asks for a sound device instead.

## More

- [Guide](docs/guide.md): every setting, the portable version, updates and [troubleshooting](docs/guide.md#troubleshooting)
- [Development](docs/development.md): build it yourself
- [Changelog](changelog.md): what's new
- [License](LICENSE): GPL-3.0
