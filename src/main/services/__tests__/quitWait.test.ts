import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../log', () => ({ logWarn: vi.fn() }))
import { finishBeforeQuit } from '../quitWait'

describe('finishBeforeQuit', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  /** Resolves with what it returned and after how many ms. */
  const run = async (stop: () => Promise<void>, isBusy: () => boolean, limit: number): Promise<[boolean, number]> => {
    const from = Date.now()
    let took = -1
    const done = finishBeforeQuit(stop, isBusy, limit).then((ok) => { took = Date.now() - from; return ok })
    await vi.advanceTimersByTimeAsync(limit + 1_000)
    return [await done, took]
  }
  const sleep = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms))

  it('waits for the stop and then for the saves', async () => {
    const from = Date.now()
    expect(await run(sleep(950), () => Date.now() - from < 3_050, 10_000)).toEqual([true, 3_100])
  })
  it('does not hold up an app that has nothing to save', async () => {
    expect(await run(async () => {}, () => false, 10_000)).toEqual([true, 100])
  })
  it('gives up after the limit, also when the stop itself never ends', async () => {
    expect(await run(async () => {}, () => true, 5_000)).toEqual([false, 5_000])
    expect(await run(() => new Promise(() => {}), () => false, 5_000)).toEqual([false, 5_000])
  })
  it('still waits for the saves when the stop fails', async () => {
    const from = Date.now()
    expect(await run(async () => { throw new Error('x') }, () => Date.now() - from < 2_000, 10_000)).toEqual([true, 2_000])
  })
})
