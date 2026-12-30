import { expect, it, vi } from 'vitest'
import { registerRetentionController } from './retentionController'

function fixture() {
  const remove = vi.fn()
  let request!: (...args: unknown[]) => unknown
  registerRetentionController((name, handler) => {
    expect(name).toBe('retention:delete')
    request = handler as typeof request
  }, { remove })
  return { request, remove }
}

it('rejects ambiguous deletion requests before reaching storage', () => {
  const { request, remove } = fixture()
  const input = { project: 'A', sessionId: 'original', scope: 'all' }
  for (const value of [null, [], {}, { project: 'A', scope: 'all' }, { ...input, sessionId: ' ' }, { project: 'A' }, { scope: 'all' }, { ...input, extra: 1 },
    { ...input, scope: 'ALL' }, { ...input, project: '' }, { ...input, project: ' A' },
    { ...input, project: 'A\0B' }, Object.create(input)]) {
    expect(() => request(value)).toThrow()
  }
  expect(() => request(input, input)).toThrow()
  expect(remove).not.toHaveBeenCalled()
})

it.each(['all', 'metrics'])('passes exactly the confirmed %s scope once', scope => {
  const { request, remove } = fixture()
  request({ project: 'A', sessionId: 'original', scope })
  expect(remove).toHaveBeenCalledExactlyOnceWith({ project: 'A', sessionId: 'original', scope })
})

it('keeps storage errors private', () => {
  const { request, remove } = fixture()
  remove.mockImplementation(() => { throw new Error('secret-test-value') })
  expect(() => request({ project: 'A', sessionId: 'original', scope: 'all' })).toThrow(/^삭제하지 못했습니다[.] 실행 중인 작업, 대기 중인 승인, 미반영 변경을 확인하세요[.]$/)
})
