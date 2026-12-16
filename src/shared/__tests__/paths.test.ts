import { describe, expect, it } from 'vitest'
import { isAbsoluteWindowsPath, isValidFfmpegPath } from '../paths'

describe('isAbsoluteWindowsPath', () => {
  it('accepts drive and UNC paths', () => {
    expect(isAbsoluteWindowsPath('C:\\Music')).toBe(true)
    expect(isAbsoluteWindowsPath('D:/Music/Autotape')).toBe(true)
    expect(isAbsoluteWindowsPath('\\\\nas\\share\\music')).toBe(true)
  })

  it('rejects relative, rooted-without-drive, partial and empty paths', () => {
    for (const p of ['', 'Music', '.\\Music', '..\\Music', '\\Music', 'C:', 'C:Music', '\\\\server']) {
      expect(isAbsoluteWindowsPath(p), p).toBe(false)
    }
  })

  it('rejects control characters and over-long input', () => {
    expect(isAbsoluteWindowsPath('C:\\Mu\u0000sic')).toBe(false)
    expect(isAbsoluteWindowsPath('C:\\' + 'a'.repeat(2000))).toBe(false)
  })
})

describe('isValidFfmpegPath', () => {
  it('accepts a full path to an .exe', () => {
    expect(isValidFfmpegPath('C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe')).toBe(true)
    expect(isValidFfmpegPath('C:\\Tools\\FFMPEG.EXE')).toBe(true)
  })

  it('rejects bare names, relative paths and non-exe files', () => {
    for (const p of ['ffmpeg', 'ffmpeg.exe', '.\\ffmpeg.exe', 'C:\\Tools\\run.bat', 'C:\\Tools\\ffmpeg.exe.cmd', 'C:\\Tools']) {
      expect(isValidFfmpegPath(p), p).toBe(false)
    }
  })
})
