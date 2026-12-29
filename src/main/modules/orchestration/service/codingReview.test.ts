import { expect, it, vi } from 'vitest'
import { reviewEdit } from './codingReview'

it('never treats missing review settings as approval', async () => {
  expect(await reviewEdit()).toBe('pending')
})

it.each([true, false])('checks every review round with verification disabled, pass=%s', async approved => {
  const receive = vi.fn()
  const inspect = vi.fn(async () => approved ? {approved:true as const} : {approved:false as const,reason:'수정 필요'})
  const rework = vi.fn()
  const save = vi.fn()
  const authorize = vi.fn(async () => true)
  const outcome = await reviewEdit({
    guard:{authorize,sessionId:'s',runId:'child',modelId:'m',signal:new AbortController().signal,
      decisions:{receive},withinBudget:()=>true,isolated:()=>true},
    ports:{verify:null,inspect,rework,save},reworks:0
  })
  expect(outcome).toBe(approved?'completed':'stopped')
  expect(inspect).toHaveBeenCalledTimes(approved?1:3)
  expect(save).toHaveBeenCalledTimes(approved?1:3)
  expect(rework).toHaveBeenCalledTimes(approved?0:2)
  expect(authorize).toHaveBeenCalledTimes(approved?1:5)
  expect(receive).toHaveBeenCalledTimes(approved?0:1)
})
