/**
 * The audio formats Autotape can save, in one place. The settings list, the settings check, the
 * file extension, the trim editor's "will this lose quality" warning and the list of files the
 * app may read or trim all read from this table, so a new format is one new row here plus its
 * ffmpeg arguments in main/services/AudioEncoder.ts.
 *
 * The id is also the file extension (without the dot).
 */
export const AUDIO_FORMATS = [
  {
    id: 'mp3',
    label: 'MP3',
    extension: '.mp3',
    /** Re-encoding (a trim) loses quality again, unless it starts from the original recording. */
    lossy: true,
    /** The bitrate setting applies, and these are the choices offered for it (kbps). */
    bitrates: [128, 160, 192, 256, 320],
    /** Saved by an ffmpeg encode that also writes the tags and cover. False: a plain copy. */
    encoded: true,
    /** The cover image can be embedded in the same encode. */
    embedsCover: true
  },
  {
    id: 'flac',
    label: 'FLAC (lossless)',
    extension: '.flac',
    lossy: false,
    bitrates: [],
    encoded: true,
    embedsCover: true
  },
  {
    id: 'opus',
    label: 'Opus',
    extension: '.opus',
    lossy: true,
    // Opus sounds as good as MP3 at roughly half the bitrate, so its choices stop at 192.
    bitrates: [64, 96, 128, 160, 192],
    encoded: true,
    // ffmpeg's Ogg writer cannot embed a picture, so an Opus file carries its text tags only.
    embedsCover: false
  },
  {
    id: 'm4a',
    label: 'AAC (M4A)',
    extension: '.m4a',
    lossy: true,
    bitrates: [128, 160, 192, 256, 320],
    encoded: true,
    embedsCover: true
  },
  {
    id: 'wav',
    label: 'WAV (lossless)',
    extension: '.wav',
    lossy: false,
    bitrates: [],
    encoded: false,
    // WAV has no tag format the app writes: the file is the plain recording.
    embedsCover: false
  }
] as const

export type MediaFormat = (typeof AUDIO_FORMATS)[number]['id']
export type AudioFormatSpec = (typeof AUDIO_FORMATS)[number]

export const MEDIA_FORMAT_IDS: readonly MediaFormat[] = AUDIO_FORMATS.map((f) => f.id)

export function getAudioFormat(id: MediaFormat): AudioFormatSpec {
  // The id type only allows ids from the table, so a miss means the table itself is wrong.
  const spec = AUDIO_FORMATS.find((f) => f.id === id)
  if (!spec) throw new Error(`Unknown audio format: ${String(id)}`)
  return spec
}

/** The format a saved file has, going by its extension (any case); undefined when it is not one of ours. */
export function audioFormatOfPath(filePath: string): AudioFormatSpec | undefined {
  const dot = filePath.lastIndexOf('.')
  const lastSeparator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  if (dot <= lastSeparator) return undefined
  const extension = filePath.slice(dot).toLowerCase()
  return AUDIO_FORMATS.find((f) => f.extension === extension)
}

/** Whether the bitrate setting applies to this format. */
export function usesBitrate(spec: AudioFormatSpec): boolean {
  return spec.bitrates.length > 0
}

/**
 * The bitrate this format offers that is closest to `kbps`, so changing the format never leaves a
 * choice that is not in its list (a 320 kbps MP3 setting becomes 192 for Opus). A format with no
 * bitrate setting, or a value that is not a number, gives back `kbps` unchanged.
 */
export function nearestBitrate(spec: AudioFormatSpec, kbps: number): number {
  const choices: readonly number[] = spec.bitrates
  if (choices.length === 0 || !Number.isFinite(kbps)) return kbps
  return choices.reduce((best, c) => (Math.abs(c - kbps) < Math.abs(best - kbps) ? c : best))
}
