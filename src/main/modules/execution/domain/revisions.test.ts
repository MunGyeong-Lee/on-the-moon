import { expect, it } from 'vitest'
import type { Registration } from '../dto/run'
import { revise } from './revisions'

const original = { id: 'A', sourceId: 'initial', prompt: '로그인 구현', parentId: 'previous' }
const prompt = '세션 인증으로 로그인 구현'

it.each(['queued', 'waiting', 'replanning'] as const)('preserves %s and FIFO position', status => {
  const task = Object.freeze({ ...original, status })
  const other = { id: 'B', sourceId: 'B', prompt: '검색 구현', status: 'running' } as const
  const queue = new Map<string, Registration>([['A', task], ['B', other]])
  const revision = revise(task, 'edit', prompt)
  queue.set(revision.id, revision)
  expect([...queue.values()]).toEqual([{ ...task, sourceId: 'edit', prompt }, other])
  expect(queue.get('B')).toBe(other)
})

it.each(['running', 'review'] as const)('returns %s to planning under the same ID', status => {
  const task = Object.freeze({ ...original, status })
  expect(revise(task, 'edit', prompt)).toEqual({ ...original, sourceId: 'edit', prompt, status: 'replanning' })
})

it('keeps completed history and uses a stable follow-up ID for the same request', () => {
  const task = Object.freeze({ ...original, status: 'completed' } as const)
  const followUp = revise(task, 'edit', prompt)
  expect(followUp).toEqual({ id: 'edit', sourceId: 'edit', parentId: 'A', prompt, status: 'queued' })
  expect(revise(task, 'edit', prompt)).toEqual(followUp)
  expect(task).toEqual({ ...original, status: 'completed' })
})
