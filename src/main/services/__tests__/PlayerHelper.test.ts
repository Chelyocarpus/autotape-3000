import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false } }))

import { canCapturePlayer } from '../PlayerHelper'

describe('canCapturePlayer', () => {
  it.each([
    ['10.0.19045', false],
    ['10.0.20347', false],
    ['10.0.20348', true],
    ['10.0.26220', true],
    ['', false],
    ['10.0', false]
  ])('Windows %s: %s', (release, can) => {
    expect(canCapturePlayer(release)).toBe(can)
  })
})
