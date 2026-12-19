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
    /** The bitrate setting applies. */
    usesBitrate: true,
    /** Saved by an ffmpeg encode that also writes the tags and cover. False: a plain copy. */
    encoded: true
  },
  {
    id: 'wav',
    label: 'WAV (lossless)',
    extension: '.wav',
    lossy: false,
    usesBitrate: false,
    encoded: false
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
