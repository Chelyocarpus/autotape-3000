import { describe, expect, it } from 'vitest'
import {
  MAX_TRIM_SECONDS,
  assertValidTrimRange,
  isSafeExternalUrl,
  isTrustedFrameUrl,
  isTrustedSender,
  type TrustedFrames
} from '../security'

describe('isSafeExternalUrl', () => {
  it('allows plain web links', () => {
    expect(isSafeExternalUrl('https://vb-audio.com/Cable/')).toBe(true)
    expect(isSafeExternalUrl('http://example.com')).toBe(true)
  })

  it('refuses other schemes, credentials, relative URLs and non-strings', () => {
    for (const u of [
      'file:///C:/Windows/System32/calc.exe',
      'ms-msdt:/id PCWDiagnostic',
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'steam://run/1',
      'https://good.com@evil.com/',
      '//evil.com',
      '/relative',
      '',
      'not a url'
    ]) {
      expect(isSafeExternalUrl(u), u).toBe(false)
    }
    expect(isSafeExternalUrl(undefined)).toBe(false)
    expect(isSafeExternalUrl('https://example.com/' + 'a'.repeat(3000))).toBe(false)
  })
})

const trusted: TrustedFrames = {
  devOrigin: 'http://localhost:5173',
  indexFileUrl: 'file:///D:/app/out/renderer/index.html'
}

describe('isTrustedFrameUrl', () => {
  it('accepts the dev server origin and the bundled index.html', () => {
    expect(isTrustedFrameUrl('http://localhost:5173/', trusted)).toBe(true)
    expect(isTrustedFrameUrl('http://localhost:5173/some/path?x=1', trusted)).toBe(true)
    expect(isTrustedFrameUrl('file:///D:/app/out/renderer/index.html', trusted)).toBe(true)
    expect(isTrustedFrameUrl('file:///d:/app/out/renderer/index.html#/x?y=1', trusted)).toBe(true)
  })

  it('refuses everything else', () => {
    for (const u of [
      'https://evil.com/',
      'http://localhost:9999/',
      'http://localhost:5173.evil.com/',
      'file:///D:/other/index.html',
      'file:///D:/app/out/renderer/other.html',
      'about:blank',
      'not a url',
      ''
    ]) {
      expect(isTrustedFrameUrl(u, trusted), u).toBe(false)
    }
    expect(isTrustedFrameUrl(undefined, trusted)).toBe(false)
  })

  it('does not trust a dev origin when none is configured (packaged build)', () => {
    expect(isTrustedFrameUrl('http://localhost:5173/', { indexFileUrl: trusted.indexFileUrl })).toBe(false)
  })
})

describe('isTrustedSender', () => {
  const webContents = {}
  const win = { isDestroyed: () => false, webContents }
  const goodFrame = { url: 'file:///D:/app/out/renderer/index.html' }

  it('trusts the main window’s own page', () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: goodFrame }, win, trusted)).toBe(true)
  })

  it('refuses another web contents, even showing the app page', () => {
    expect(isTrustedSender({ sender: {}, senderFrame: goodFrame }, win, trusted)).toBe(false)
  })

  it('refuses the main window after it navigated away from the app', () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: { url: 'https://evil.com/' } }, win, trusted)).toBe(false)
  })

  it('refuses when the frame is gone, or the window is missing or destroyed', () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: null }, win, trusted)).toBe(false)
    expect(isTrustedSender({ sender: webContents }, win, trusted)).toBe(false)
    expect(isTrustedSender({ sender: webContents, senderFrame: goodFrame }, null, trusted)).toBe(false)
    expect(
      isTrustedSender({ sender: webContents, senderFrame: goodFrame }, { ...win, isDestroyed: () => true }, trusted)
    ).toBe(false)
  })
})

describe('assertValidTrimRange', () => {
  it('accepts an ordinary range, including one starting at 0', () => {
    expect(() => assertValidTrimRange(0, 180)).not.toThrow()
    expect(() => assertValidTrimRange(1.5, 200.25)).not.toThrow()
    expect(() => assertValidTrimRange(0, MAX_TRIM_SECONDS)).not.toThrow()
  })

  it('rejects NaN, infinity, negatives, reversed, near-empty, oversized and non-number input', () => {
    const bad: [unknown, unknown][] = [
      [NaN, 10],
      [0, NaN],
      [0, Infinity],
      [-1, 10],
      [10, 5],
      [5, 5],
      [5, 5.05],
      [0, MAX_TRIM_SECONDS + 1],
      ['0', '10'],
      [undefined, 10],
      [null, null]
    ]
    for (const [s, e] of bad) expect(() => assertValidTrimRange(s, e), `${String(s)}..${String(e)}`).toThrow('Invalid trim range')
  })
})
