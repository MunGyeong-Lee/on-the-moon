import { expect, it, vi } from 'vitest'
import { reviewTask } from './review'

it.each([0, 1])('passes verification exit %i and output before review', async exitCode => {
  const result = { exitCode, output: 'test output' }
  const verify = vi.fn(async () => result)
  const inspect = vi.fn(async () => ({ approved: false as const, reason: '수정' }))
  expect(await reviewTask(0, verify, inspect)).toEqual({
    action: 'rework', reason: '수정', verification: result, reworks: 1
  })
  expect(verify).toHaveBeenCalledBefore(inspect)
  expect(inspect).toHaveBeenCalledWith(result)
})

it('skips disabled verification and reports the third rejection once', async () => {
  let reworks = 0
  const actions = []
  for (let round = 0; round < 3; round++) {
    const result = await reviewTask(reworks, null, async input => {
      expect(input).toBeNull()
      return { approved: false, reason: '반려' }
    })
    actions.push(result.action)
    reworks = result.reworks
  }
  expect(actions).toEqual(['rework', 'rework', 'report'])
  expect(reworks).toBe(2)
  expect(await reviewTask(2, null, async () => ({ approved: true }))).toMatchObject({ action: 'complete' })
})

it('does not complete on invalid history or a verifier exception', async () => {
  const inspect = vi.fn()
  await expect(reviewTask(-1, null, inspect)).rejects.toThrow()
  await expect(reviewTask(0, async () => { throw Error('offline') }, inspect)).rejects.toThrow()
  expect(inspect).not.toHaveBeenCalled()
})
