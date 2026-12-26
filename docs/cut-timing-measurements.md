# Cut timing measurements

When the sound really changes at a song change, compared with when the player reports it.

Autotape does not read this file. Changing a number here changes only these notes. The values Autotape starts with are in `src/shared/cutCalibration.ts`, and **Settings → Calibrate cuts** sets your own.

- **Measured:** 2026-12-23, and again on 2026-12-26 straight from the player (see [Recording the player itself](#recording-the-player-itself))
- **Setup:** one Chromium-based player, recorded through VB-Audio Virtual Cable at 44.1 kHz
- **Unit:** seconds after the moment the player says the new song began (time the change was reported, minus the position the player gave)

## Cuts

| Situation | Cut at | Clean range in this test |
|---|---|---|
| Song runs out | 1.3 | 0.92 to 1.52 |
| Song changed by hand | 0.25 | 0.17 to 0.48 |

The by-hand cut is 0.25 and not in the middle of its range, because songs recorded on 2026-12-21 were already heard at about 0.30.

"Changed by hand" covers picking a song, the next button and the media key. They behaved the same.

A song counts as run out when it had at most 2 s left. In this test that was 0.05 to 1.3 s, against more than 145 s for changes by hand. Pressing next in the last 2 s of a song looks the same as a song that ran out, so the next song then starts about a second late.

## Every song change

The kind of manual change (6 to 14) comes from the order of the test, not from the player.

| # | Situation | Old song stops | New song heard | Old song had left | Notes |
|---|---|---|---|---|---|
| 1 | Runs out | 0.90 | 1.64 | 0.05 | Quiet fade-out and quiet start |
| 2 | By hand, kind unknown | 0.16 | 0.63 | 146.4 | Before the test groups began |
| 3 | Runs out | 0.92 | 1.55 | 1.29 | Jumped near the end first |
| 4 | Runs out | 0.88 | 1.56 | 1.26 | Jumped near the end first |
| 5 | Runs out | before 0 | 1.52 | 1.24 | Jumped near the end first; song ends in silence |
| 6 | Pick a song | 0.15 | 0.51 | 248.0 | |
| 7 | Pick a song | 0.16 | 0.58 | 227.8 | |
| 8 | Pick a song | 0.17 | 0.53 | 255.8 | |
| 9 | Next button | 0.12 | 0.51 | 200.6 | |
| 10 | Next button | 0.16 | 0.56 | 186.3 | |
| 11 | Next button | 0.16 | 0.48 | 186.8 | |
| 12 | Media key | 0.14 | 0.68 | 212.9 | |
| 13 | Media key | 0.11 | 5.37 | 150.1 | New song loaded paused and started about 5 s later |
| 14 | Media key | 0.15 | 0.56 | 256.6 | |

## Two zero points at a change by hand

When you change a song by hand, the player first reports position 0:00 and corrects itself 0.18 to 0.28 s later. The new title can come before or after that correction. On 2026-12-23 it came before it in the evening test above, and after it in a later session with the same player.

Autotape 2.7.4 counts a change by hand from the first jump to 0:00, as long as that jump is at most 0.5 s before the moment the title's position gives. An earlier jump is taken for something else, like the first of two presses on "previous". Three changes from the later session:

| Change | Correction after | Silence from the title's position | Silence from the first jump |
|---|---|---|---|
| 1 | 0.28 | -0.12 to 0.09 | 0.16 to 0.37 |
| 2 | 0.27 | -0.12 to 0.18 | 0.15 to 0.45 |
| 3 | 0.21 | -0.07 to 0.10 | 0.14 to 0.31 |

Changes 1 and 2 were read off the calibration window, so they are good to about 0.02 s. Change 3 was measured in the recording.

A fourth change came 2 s after recording was switched on, 7 s into a song. Its silence was at -0.03 to 0.09 s from the first jump, so the 0.25 s cut falls 0.16 s into the new song. The reason is not known.

Songs that ran out were counted from the position that comes with the title until 2.7.6, because the correction came after the title in nearly all changes. On 2026-12-26 it came before the title in 1 of 9 changes, by 0.45 s, and the cut fell 0.07 s into the next song. From 2.8.0 on they are counted from the first jump too.

## Recorder start delay

Time from launching ffmpeg to the first captured audio.

| Case | Delay |
|---|---|
| Usual (15 of 16 launches) | 0.32 to 0.37 |
| Very first launch | 0.52 |

Autotape works this delay out for each recording from the creation time of its temp file, which came 0.04 to 0.06 s after the first audio in 11 launches. When that time makes no sense it uses 0.34.

## Recording the player itself

"Music player only" takes the sound before it reaches the cable, so it is in the recording earlier. Measured on 2026-12-25 with a test tone into VB-Audio Virtual Cable, recorded both ways at the same time, by the moment the tone ended:

| Runs | Cable later by |
|---|---|
| 9 of 10 | 0.05 to 0.07 s |
| 1 of 10 (the recorders took longer to start) | 0.12 s |

Autotape counts 0.06 s for it, so the same cut times fit both ways to record. The recorder reports when its first sound was heard, so its start delay is not worked out from the temp file.
On 2026-12-26 Autotape recorded 17 song changes this way with the same kind of player as above, next to an unbroken recording of the same player. The table shows the silence on each side of the cut, in seconds. Quieter than -55 dB counts as silence.

| Situation | Changes | Counted from | Cut at | Before the cut | After the cut |
|---|---|---|---|---|---|
| Runs out | 9 | title's position | 1.2 | 0.15 to 2.76 | -0.07 to 1.04 |
| Runs out | 9 | first jump | 1.3 | 0.09 to 2.86 | 0.22 to 1.10 |
| By hand | 8 | first jump | 0.25 | 0.06 to 0.10 | 0.02 to 0.94 |

The second row is worked out from the times of the same nine changes, not recorded again. For those, the cuts that fall in the full silence between all songs are 1.09 to 1.13 counted from the title's position, and 1.21 to 1.51 counted from the first jump. With 1.2 kept from an older version, 8 of the 9 cuts fall in silence and one 0.01 s before it. The new way has not been checked with a virtual cable.

## Check of the saved files

Autotape 2.7.4 recorded 10 song changes with the same player and device on 2026-12-23. The table shows the silence on each side of the cut, measured in the saved MP3 files. Quieter than -55 dB counts as silence.

| Situation | Changes | Silence before the cut | Silence after the cut |
|---|---|---|---|
| Runs out | 6 | 0.50 to 2.03 | 0.32 to 1.19 |
| By hand | 4 | 0.05 to 0.09 | 0.07 to 0.36 |

Every cut fell in silence. By hand there is much less room: in one change the whole gap was only 0.12 s.

## Limits

- One player and one audio device. Other setups may have different delays.
- Silence inside a song looks the same as silence between songs, so "stops" and "heard" are the edges of the silence, not the exact song boundaries.
