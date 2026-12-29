import { afterEach, expect, it, vi } from 'vitest'
import { decideRetry, type CliOutcome } from './retry'

function fixture(outcome: CliOutcome = 'not-started') {
  return {
    waitUntil: vi.fn(async (at: number) => new Promise<void>(resolve => setTimeout(resolve, at - Date.now()))),
    waitOnline: vi.fn(async () => {}),
    online: vi.fn(() => true),
    lookup: vi.fn(async () => outcome)
  }
}
afterEach(() => { vi.useRealTimers() })

it('waits five seconds and for connectivity without blocking another execution', async () => {
  vi.useFakeTimers()
  const checks = fixture()
  const controller = new AbortController()
  checks.online.mockReturnValue(false)
  checks.waitOnline.mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 1000))
    checks.online.mockReturnValue(true)
  })
  const pending = decideRetry('transient', 0, Date.now() + 5000, checks, controller.signal)
  expect(await decideRetry('transient', 0, 0, fixture('completed'), controller.signal)).toEqual({ action: 'completed' })
  await vi.advanceTimersByTimeAsync(5999)
  expect(checks.lookup).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await pending).toEqual({ action: 'retry', retries: 1 })
  expect(checks.lookup).toHaveBeenCalledTimes(1)
})

it.each(['authentication', 'budget', 'permanent'] as const)('stops immediately on %s', async failure => {
  const checks = fixture()
  expect(await decideRetry(failure, 0, Date.now()+5000, checks, new AbortController().signal))
    .toEqual({ action: 'stop', reason: failure })
  expect(checks.waitUntil).not.toHaveBeenCalled()
  expect(checks.lookup).not.toHaveBeenCalled()
})

it.each(['running', 'unknown', 'completed'] as const)('does not replay %s', async outcome => {
  const result = await decideRetry('transient', 0, 0, fixture(outcome), new AbortController().signal)
  expect(result.action).toBe(outcome === 'completed' ? 'completed' : 'stop')
})

it('caps three consecutive failures at two retries', async () => {
  const checks = fixture()
  const signal = new AbortController().signal
  for (const retries of [0, 1]) {
    expect(await decideRetry('transient', retries, 0, checks, signal)).toEqual({ action: 'retry', retries: retries+1 })
  }
  expect(await decideRetry('transient', 2, 0, checks, signal)).toEqual({ action: 'stop', reason: 'limit' })
  expect(checks.lookup).toHaveBeenCalledTimes(2)
})

it('holds on lookup failure, lost connectivity or shutdown', async () => {
  const checks = fixture()
  const controller = new AbortController()
  const attempt = () => decideRetry('transient', 0, 0, checks, controller.signal)
  checks.lookup.mockRejectedValueOnce(Error())
  expect(await attempt()).toEqual({ action: 'stop', reason: 'unknown' })
  checks.lookup.mockImplementationOnce(async () => { checks.online.mockReturnValue(false); return 'not-started' })
  expect(await attempt()).toEqual({ action: 'stop', reason: 'unknown' })
  controller.abort()
  await expect(attempt()).rejects.toThrow()
})
