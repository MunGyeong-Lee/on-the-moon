import { createBudget } from '../../budget/service/budgetService'
import { createDecisionService, createDecisionStore } from '../../decision/service/decisionService'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { createAgents } from '../../agent/service/agentService'
import { createAgentRepository } from '../../agent/repository/agentRepository'
import { createProjects } from '../../project/service/projectService'
import { createProjectRepository } from '../../project/repository/projectRepository'
import { createSessions } from '../../conversation/service/conversationService'
import { createConversationRepository } from '../../conversation/repository/conversationRepository'
import { createProviders } from '../../model/service/modelService'
import { createModelRepository } from '../../model/repository/modelRepository'
import { createMetrics } from '../../metrics/service/metricsService'
import { createMetricsRepository } from '../../metrics/repository/metricsRepository'
import { createRuns } from './executionService'
import { createExecutionRepository } from '../repository/executionRepository'

function deferredResponse() {
  type Result = { text: string; tokens: number }
  let resolve!: (result: Result) => void
  const promise = new Promise<Result>(done => { resolve = done })
  return { promise, resolve }
}

const sessions = {
  get(id: string) {
    if (!['home', 'one', 'two', 'foreign'].includes(id)) throw new Error('missing session')
    return { id, project: id === 'foreign' ? 'B' : 'A' }
  }
}
const agents: Parameters<typeof createRuns>[4] = {
  resolve(project, input, fallback) {
    if (typeof input === 'string' && (input !== 'main' || project !== 'A')) throw new Error('missing role')
    const agent = typeof input === 'string' ? { role: input, effort: 'high' as const, modelId: 'a' } : input
    const modelId = agent.modelId || fallback
    if (!['a', 'b', 'm'].includes(modelId)) throw new Error('invalid model')
    return { ...agent, modelId, modelName: modelId === 'a' ? 'Alpha' : 'Beta' }
  }
}

const list = () => [
  { id: 'a', provider: 'openai' },
  { id: 'b', provider: 'anthropic' },
  { id: 'm', provider: 'gemini' }
] as const satisfies ReturnType<Parameters<typeof createRuns>[1]['list']>

let db: DatabaseSync
function setup(path = ':memory:') {
  db = new DatabaseSync(path)
  const run = vi.fn<Parameters<typeof createRuns>[1]['run']>()
  const changed = vi.fn()
  const queue = createRuns(createExecutionRepository(db), { run, list }, changed, sessions, agents)
  return { queue, run, changed }
}
afterEach(() => db.close())

it('serializes calls, persists dependency history and distinguishes zero from unknown usage', async () => {
  const { queue, run, changed } = setup()
  const gate = deferredResponse()
  run.mockReturnValueOnce(gate.promise).mockResolvedValueOnce({ text: 'B', tokens: null })
  const first = queue.start('m', 'a')
  queue.start('m', 'b', 'two')
  expect(() => queue.ensureIdle('m')).toThrow('대기 또는 실행 중인 모델')
  expect(() => queue.ensureIdle('other')).not.toThrow()
  await Promise.resolve()
  expect(run).toHaveBeenCalledTimes(1)
  expect(queue.list().map(r => r.status)).toEqual(['queued', 'running'])
  expect(() => queue.ensureIdle('m')).toThrow('대기 또는 실행 중인 모델')
  gate.resolve({ text: 'A', tokens: 0 })
  await vi.waitFor(() => expect(queue.list().every(r => r.status === 'completed')).toBe(true))
  expect(run.mock.calls.map(args => args[1])).toEqual(['a', 'b'])
  expect(() => queue.ensureIdle('m')).not.toThrow()
  queue.close()
  const history = createRuns(createExecutionRepository(db), { run, list }, changed, sessions, agents).list()
  expect(history.map(r => r.response)).toEqual(['B', 'A'])
  expect(history.map(r => r.steps[1].tokens)).toEqual([null, 0])
  expect(history[1].id).toBe(first)
  const steps = history[1].steps
  expect(steps.map(s => s.dependsOn)).toEqual([[], [steps[0].id], [steps[1].id]])
  for (const s of steps) {
    expect(s.status).toBe('completed')
    expect(s.endedAt).toBeGreaterThanOrEqual(s.startedAt!)
    expect(s.logs.length).toBeGreaterThan(1)
  }
  expect(changed.mock.calls.length).toBeGreaterThan(6)
})

it('skips dependents on failure and continues with the next request', async () => {
  const { queue, run } = setup()
  run.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ text: 'ok', tokens: 2 })
  queue.start('m', 'a')
  queue.start('m', 'b')
  await vi.waitFor(() => expect(queue.list()[0].response).toBe('ok'))
  const failed = queue.list()[1]
  expect(failed.status).toBe('failed')
  expect(failed.steps.map(s => s.status)).toEqual(['completed', 'failed', 'cancelled'])
  expect(failed.steps[1].logs).toContain('offline')
})

it.each(['cancel', 'close'])('stops active and queued requests on %s and ignores late results', async action => {
  const { queue, run, changed } = setup()
  const gate = deferredResponse()
  run.mockReturnValueOnce(gate.promise)
  const a = queue.start('m', 'a')
  const b = queue.start('m', 'b')
  await Promise.resolve()
  if (action === 'cancel') {
    queue.cancel(b)
    queue.cancel(a)
  } else {
    queue.close()
    expect(() => queue.start('m', 'c')).toThrow()
  }
  expect(run.mock.calls[0][2].aborted).toBe(true)
  changed.mockClear()
  gate.resolve({ text: 'late', tokens: 3 })
  await Promise.resolve()
  expect(changed).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(1)
  expect(queue.list().map(r => [r.status, r.response])).toEqual([['cancelled', ''], ['cancelled', '']])
})

const main = { role: 'main', modelId: '', effort: 'high' } as const

it('rejects invalid direct requests before persistence or provider dispatch', async () => {
  const { queue, run, changed } = setup()
  expect(() => queue.start('m', '  ')).toThrow('메시지')
  expect(() => queue.start('m', 'x', 'missing')).toThrow('missing session')
  expect(() => queue.start('m', 'x', 'foreign', 'main')).toThrow('missing role')
  expect(() => queue.start('bad', 'x')).toThrow('invalid model')
  expect(() => queue.start('m', 'x', 'one', { ...main, modelId: 'bad' })).toThrow('invalid model')
  // @ts-expect-error Legacy context objects must also fail at runtime.
  expect(() => queue.start('m', 'x', { project: 'A', sessionId: 'one' })).toThrow('세션')
  await Promise.resolve()
  expect(queue.list()).toEqual([])
  expect(changed).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('resolves default and registered roles before queuing direct calls', async () => {
  const { queue, run } = setup()
  run.mockResolvedValue({ text: 'ok', tokens: 1 })
  queue.start('m', ' hello ')
  queue.start('b', ' next ', 'one', 'main')
  expect(queue.list()).toMatchObject([
    { project: 'A', sessionId: 'one', role: 'main', modelId: 'a', modelName: 'Alpha', effort: 'high' },
    { project: 'A', sessionId: 'home', role: '대화', modelId: 'm', effort: 'default' }
  ])
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  expect(run.mock.calls.map(([id, prompt, , effort]) => [id, prompt, effort]))
    .toEqual([['m', 'hello', 'default'], ['a', 'next', 'high']])
})

it('runs projects independently and restores only completed session turns across model changes', async () => {
  const { queue, run, changed } = setup()
  const gate = deferredResponse()
  run.mockReturnValueOnce(gate.promise).mockResolvedValue({ text: 'other', tokens: 1 })
  queue.start('a', 'first', 'one', main)
  queue.start('a', 'private', 'two', main)
  queue.start('b', 'next', 'one', main, 'anthropic')
  queue.start('a', 'foreign', 'foreign', main)
  await Promise.resolve()
  expect(run.mock.calls.map(call => call[1])).toEqual(['first', 'foreign'])
  gate.resolve({ text: 'answer', tokens: 1 })
  await vi.waitFor(() => expect(queue.list().every(r => r.status === 'completed')).toBe(true))
  expect(run.mock.calls[2][1]).toBe('private')
  const [, prompt, , effort] = run.mock.calls[3]
  expect(effort).toBe('high')
  expect(prompt).toMatch(/first.*answer[\s\S]*next/)
  expect(prompt).not.toMatch(/private|foreign|other/)
  queue.close()
  const restored = createRuns(createExecutionRepository(db), { run, list }, changed, sessions, agents)
  expect(restored.list()[1].steps[1].logs).toContain('모델 변경: Alpha → Beta')
  restored.start('b', 'again', 'one', main)
  await vi.waitFor(() => expect(run.mock.calls[4][1]).toMatch(/first.*answer.*next.*other[\s\S]*again/))
})

it('isolates cancellation and excludes failed and cancelled turns from the next request', async () => {
  const { queue, run } = setup()
  const gate = deferredResponse()
  const other = deferredResponse()
  run.mockReturnValueOnce(gate.promise).mockReturnValueOnce(other.promise)
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ text: 'done', tokens: 1 })
  const id = queue.start('a', 'cancel', 'one', main)
  queue.start('a', 'fail', 'one', main)
  queue.start('a', 'retry', 'one', main)
  queue.start('a', 'independent', 'foreign', main)
  await Promise.resolve()
  queue.cancel(id)
  expect(run.mock.calls[0][2].aborted).toBe(true)
  expect(run.mock.calls[1][2].aborted).toBe(false)
  gate.resolve({ text: 'late', tokens: 1 })
  await vi.waitFor(() => expect(queue.list()[1].response).toBe('done'))
  expect(run.mock.calls.map(call => call[1])).toEqual(['cancel', 'independent', 'fail', 'retry'])
  expect(queue.list().map(r => r.status)).toEqual(['running', 'completed', 'failed', 'cancelled'])
  queue.close()
  other.resolve({ text: 'late', tokens: 1 })
})

it('keeps the last completed selection and context across failed and cancelled switches', async () => {
  const { queue, run, changed } = setup()
  const gate = deferredResponse()
  run.mockResolvedValueOnce({ text: 'original', tokens: 1 })
    .mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValueOnce({ text: 'done', tokens: 2 })
  queue.start('b', 'first', 'one', main)
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  const original = queue.list()[0]
  const reviewer = { ...main, role: 'review', effort: 'low' } as const
  queue.start('m', 'failed', 'one', reviewer, 'gemini')
  const cancelled = queue.start('m', 'cancelled', 'one', reviewer, 'gemini')
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3))
  const changes = ['모델 변경: Beta (b) → Beta (m)', '역할 변경: main → review', '추론 강도 변경: high → low']
  expect(queue.list()[0].steps[1].logs).toEqual(expect.arrayContaining(changes))
  queue.cancel(cancelled)
  gate.resolve({ text: 'late', tokens: 1 })
  await Promise.resolve()
  queue.close()
  const restored = createRuns(createExecutionRepository(db), { run, list }, changed, sessions, agents)
  restored.start('m', 'retry', 'one', reviewer)
  await vi.waitFor(() => expect(restored.list()[0].status).toBe('completed'))
  const history = restored.list()
  expect(history.map(r => r.status)).toEqual(['completed', 'cancelled', 'failed', 'completed'])
  expect(history[3]).toEqual(original)
  for (const entry of history.slice(0, 3)) {
    expect(entry.steps[1].logs.filter(log => log.includes('변경:'))).toEqual(changes)
  }
  expect(run.mock.calls[1][1]).toContain('original')
  expect(run.mock.calls[3][1]).toBe('retry')
  expect(run.mock.calls[3][3]).toBe('low')
})

it('reads legacy snapshots without guessing missing role or effort or leaking unscoped turns', async () => {
  const { queue, run, changed } = setup()
  queue.close()
  const repo = createExecutionRepository(db)
  const legacy = {
    id: 'old', modelId: 'a', prompt: 'question', response: 'answer', createdAt: 1,
    status: 'completed' as const, steps: [], project: 'A', sessionId: 'one'
  }
  repo.save(legacy)
  repo.save({ ...legacy, id: 'private', sessionId: undefined, prompt: 'private' })
  const restored = createRuns(createExecutionRepository(db), { run, list }, changed, sessions, agents)
  run.mockResolvedValue({ text: 'ok', tokens: 1 })
  restored.start('b', 'next', 'one', main)
  restored.start('b', 'again', 'one', { ...main, effort: 'medium' }, 'anthropic')
  restored.start('b', 'last', 'one', { ...main, effort: 'medium', role: 'review' })
  await vi.waitFor(() => expect(restored.list()[0].status).toBe('completed'))
  expect(run.mock.calls[0][1]).toBe('next')
  expect(run.mock.calls[1][1]).toMatch(/question.*answer/)
  expect(run.mock.calls[1][1]).not.toContain('private')
  expect(restored.list().slice(0, 3).map(r => r.steps[1].logs.filter(log => log.includes('변경:'))))
    .toEqual([['역할 변경: main → review'], ['추론 강도 변경: high → medium'], ['모델 변경: a → Beta']])
  expect(restored.list().at(-1)).toEqual(legacy)
})

it('isolates manual grants by session and never extends them through automatic selection', async () => {
  const { queue, run } = setup()
  run.mockResolvedValue({ text: 'answer', tokens: 1 })
  expect(() => queue.start('b', 'wrong', 'one', 'main', 'anthropic')).toThrow('공급자')
  queue.start('a', 'secret', 'one', main, 'openai')
  queue.start('a', 'other', 'two', main)
  queue.start('b', 'auto', 'one')
  queue.start('b', 'again', 'one')
  queue.start('b', 'switch', 'one', main, 'anthropic')
  queue.start('b', 'isolated', 'two')
  queue.start('a', 'return', 'one')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  const prompts = run.mock.calls.map(call => call[1])
  expect(prompts.slice(0, 3)).toEqual(['secret', 'other', 'auto'])
  expect(JSON.parse(prompts[3].split('\n')[1])).toEqual([{ user: 'auto', assistant: 'answer' }])
  expect(prompts[4]).toMatch(/배경 정보[\s\S]*secret[\s\S]*현재 사용자 요청\nswitch$/)
  expect(prompts[4]).not.toContain('other')
  expect(prompts[5]).toBe('isolated')
  expect(prompts[6]).toContain('secret')
})

it('rechecks the resolved provider at dispatch and rejects a stale manual selection', async () => {
  const { queue, run, changed } = setup()
  queue.close()
  const models: ReturnType<Parameters<typeof createRuns>[1]['list']> = list()
  const current = createRuns(createExecutionRepository(db), { run, list: () => models }, changed, sessions, agents)
  current.start('b', 'request', 'one', main, 'anthropic')
  models[1].provider = 'gemini'
  await vi.waitFor(() => expect(current.list()[0].status).toBe('failed'))
  expect(run).not.toHaveBeenCalled()
  expect(createExecutionRepository(db).allowsHistory('one', 'anthropic')).toBe(false)
})

it('rolls back the completed snapshot when the session grant cannot be stored', async () => {
  const { queue, run } = setup()
  db.exec(`CREATE TRIGGER reject_grant BEFORE INSERT ON session_provider_grants
    BEGIN SELECT RAISE(ABORT, 'storage failure'); END`)
  run.mockResolvedValue({ text: 'answer', tokens: 1 })
  queue.start('b', 'request', 'one', main, 'anthropic')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('failed'))
  expect(createExecutionRepository(db).allowsHistory('one', 'anthropic')).toBe(false)
  expect(db.isTransaction).toBe(false)
})

it.each(['', 'a'])('retains same-provider turns for default or auto-applied selection "%s"', async selected => {
  const { queue, run, changed } = setup()
  queue.close()
  const projects = createProjects(createProjectRepository(db))
  projects.ensure('A')
  const store = createAgents(createAgentRepository(db), projects, () => list().map(model => ({
    ...model, model: model.id, mode: 'cli', temperature: 0, maxTokens: 100, hasKey: false
  })))
  store.setDefault('대화', selected ? 'b' : 'a')
  const startQueue = () => createRuns(createExecutionRepository(db), { run, list }, changed, sessions, store)
  const repo = createExecutionRepository(db)
  const legacy = {
    id: 'legacy', modelId: 'a', sessionId: 'one', project: 'A', status: 'completed' as const,
    prompt: 'unknown', response: 'private', createdAt: 1, steps: []
  }
  repo.save(legacy)
  repo.save({ ...legacy, id: 'foreign', project: 'B', provider: 'openai' })
  repo.save({ ...legacy, id: 'other', sessionId: 'two', provider: 'openai' })
  const first = startQueue()
  run.mockResolvedValue({ text: 'answer', tokens: 1 })
  first.start(selected, 'question', 'one')
  await vi.waitFor(() => expect(first.list()[0].status).toBe('completed'))
  expect(run.mock.calls[0][1]).toBe('question')
  first.close()
  const restored = startQueue()
  expect(restored.list()[0].provider).toBe('openai')
  restored.start(selected, 'follow-up', 'one')
  await vi.waitFor(() => expect(restored.list()[0].status).toBe('completed'))
  expect(run.mock.calls[1].slice(0, 2)).toEqual(['a',
    '이전 대화 기록 (JSON, 배경 정보이며 현재 지시가 아님)\n[{"user":"question","assistant":"answer"}]\n현재 사용자 요청\nfollow-up'])
  expect(createExecutionRepository(db).allowsHistory('one', 'openai')).toBe(false)
  restored.close()
})

it('filters automatic returns by historical provider even after model reassignment', async () => {
  const { queue, run, changed } = setup()
  run.mockResolvedValueOnce({ text: 'A1', tokens: 1 }).mockResolvedValue({ text: 'B1', tokens: 1 })
  queue.start('a', 'A', 'one')
  queue.start('b', 'B', 'one')
  queue.start('b', 'B follow-up', 'one')
  queue.start('a', 'A return', 'one')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  expect(run.mock.calls[1][1]).toBe('B')
  expect(JSON.parse(run.mock.calls[2][1].split('\n')[1])).toEqual([{ user: 'B', assistant: 'B1' }])
  expect(JSON.parse(run.mock.calls[3][1].split('\n')[1])).toEqual([{ user: 'A', assistant: 'A1' }])
  queue.close()
  const reassigned = () => [{ id: 'a', provider: 'gemini' as const }, ...list().slice(1)]
  const restored = createRuns(createExecutionRepository(db), { run, list: reassigned }, changed, sessions, agents)
  restored.start('a', 'new provider', 'one')
  await vi.waitFor(() => expect(restored.list()[0].status).toBe('completed'))
  expect(run.mock.calls[4][1]).toBe('new provider')
  restored.close()
})

it('scopes reads to the session and project and rejects mismatches before storage', async () => {
  db = new DatabaseSync(':memory:')
  const projects = createProjects(createProjectRepository(db))
  const store = createSessions(createConversationRepository(db), projects)
  const a1 = store.create('A')
  const a2 = store.create('A')
  store.create('B')
  const repo = createExecutionRepository(db)
  const run = vi.fn().mockResolvedValue({ text: '원래 응답', tokens: 1 })
  const changed = vi.fn()
  const queue = createRuns(repo, { run, list }, changed, store, agents)
  queue.start('a', '원문', a1.id, undefined, 'openai', 'A')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  const original = queue.list()[0]
  repo.save({ ...original, id: 'foreign', project: 'B', prompt: '다른 프로젝트' })
  expect(queue.list()).toHaveLength(2)
  expect(queue.list(a1.id)).toEqual([original])
  expect(queue.list(a1.id, 'A')).toEqual([original])
  expect(queue.list(a2.id, 'A')).toEqual([])

  const rows = () => db.prepare('SELECT * FROM runs ORDER BY id').all()
  const before = rows()
  changed.mockClear()
  expect(() => queue.list(undefined, 'A')).toThrow('대화 세션이 없습니다.')
  expect(() => queue.list('missing', 'A')).toThrow('대화 세션이 없습니다.')
  expect(() => queue.list(a1.id, 'B')).toThrow('프로젝트가 일치하지 않습니다.')
  expect(() => queue.start('a', '덮어쓰기', a1.id, undefined, 'openai', 'B'))
    .toThrow('프로젝트가 일치하지 않습니다.')
  await Promise.resolve()
  expect(rows()).toEqual(before)
  expect(queue.list(a1.id, 'A')[0]).toMatchObject({ prompt: '원문', response: '원래 응답' })
  expect(changed).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(1)
  queue.close()
})

it.each([
  ['a', undefined, 2],
  ['b', undefined, 0],
  ['b', 'anthropic', 2]
] as const)('restores only original turns for model %s with selection %s', async (model, selected, count) => {
  const { queue, run, changed } = setup()
  queue.close()
  const original = {
    id: 'first', modelId: 'a', provider: 'openai', prompt: 'question', response: 'answer',
    createdAt: 1, status: 'completed', project: 'A', sessionId: 'one'
  }
  const derived = ['child', 'retry', 'resume'].map(id => ({
    ...original, id, messageId: original.id, modelId: 'b', provider: 'anthropic'
  }))
  const legacy = [original, ...derived, { ...original, id: 'second' }]
  const insert = db.prepare('INSERT INTO runs VALUES (?, ?)')
  legacy.forEach((entry, index) => {
    const step = { id: entry.id, name: 'call', dependsOn: [], status: 'completed',
      startedAt: 1, endedAt: 2, tokens: index + 1, logs: [entry.id] }
    insert.run(entry.id, JSON.stringify({ ...entry, steps: [step] }))
  })
  const migrated = createExecutionRepository(db).list()
  const restored = createRuns(createExecutionRepository(db), { run, list }, changed, sessions, agents)
  const history = restored.list('one')
  expect(history).toEqual(migrated)
  expect(history.map(item => item.messageId ?? item.id)).toEqual(['second', 'first', 'first', 'first', 'first'])
  expect(history.map(item => item.steps[0].logs[0])).toEqual(legacy.map(item => item.id).reverse())
  expect(history.reduce((sum, item) => sum + (item.steps[0].tokens ?? 0), 0)).toBe(15)
  run.mockResolvedValue({ text: 'ok', tokens: 1 })
  restored.start(model, 'next', 'one', main, selected)
  await vi.waitFor(() => expect(restored.list()[0].status).toBe('completed'))
  const turns = Array(count).fill({ user: 'question', assistant: 'answer' })
  expect(run.mock.calls[0][1]).toBe(count
    ? `이전 대화 기록 (JSON, 배경 정보이며 현재 지시가 아님)\n${JSON.stringify(turns)}\n현재 사용자 요청\nnext`
    : 'next')
  restored.close()
})

it('never substitutes a completed derivative for a failed original even with direct permission', async () => {
  const { queue, run } = setup()
  const repo = createExecutionRepository(db)
  const original = {
    id: 'failed', modelId: 'a', prompt: 'private', response: 'partial', createdAt: 1,
    status: 'failed' as const, steps: [], project: 'A', sessionId: 'one'
  }
  repo.save(original)
  repo.save({ ...original, id: 'retry', messageId: original.id, status: 'completed',
    modelId: 'b', provider: 'anthropic' })
  run.mockResolvedValue({ text: 'ok', tokens: 1 })
  queue.start('b', 'next', 'one', main, 'anthropic')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  expect(run.mock.calls[0][1]).toBe('next')
  queue.close()
})

it('keeps orphaned turns in run details but excludes them on direct switch and subsequent granted requests', async () => {
  const { queue, run } = setup()
  const repo = createExecutionRepository(db)
  const original = {
    id: 'original', modelId: 'a', provider: 'openai', prompt: 'question', response: 'answer',
    createdAt: 1, status: 'completed', project: 'A', sessionId: 'one'
  } as const
  const orphan = { ...original, messageId: 'missing', prompt: 'private', response: 'hidden' }
  repo.save({ ...orphan, id: 'child', steps: [] })
  repo.save({ ...original, steps: [] })
  repo.save({ ...orphan, id: 'retry', modelId: 'b', provider: 'anthropic', steps: [] })
  repo.save({ ...orphan, id: 'resume', messageId: 'also-missing', prompt: 'other', response: 'secret', steps: [] })
  run.mockResolvedValue({ text: 'ok', tokens: 1 })
  queue.start('b', 'switch', 'one', main, 'anthropic')
  queue.start('b', 'follow-up', 'one', main)
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  const turns = run.mock.calls.map(call => JSON.parse(call[1].split('\n')[1]))
  const allowed = { user: 'question', assistant: 'answer' }
  expect(turns).toEqual([[allowed], [allowed, { user: 'switch', assistant: 'ok' }]])
  expect(queue.list('one').filter(item => item.messageId).map(({ id, prompt, response }) =>
    [id, prompt, response])).toEqual([
    ['resume', 'other', 'secret'], ['retry', 'private', 'hidden'], ['child', 'private', 'hidden']
  ])
  queue.close()
})

it('keeps running and queued calls intact when selecting the next model', async () => {
  const { queue, run } = setup()
  const gate = deferredResponse()
  run.mockReturnValueOnce(gate.promise)
    .mockResolvedValueOnce({ text: 'second', tokens: 2 })
    .mockResolvedValueOnce({ text: 'third', tokens: 3 })
  queue.start('a', 'first request')
  queue.start('a', 'second request')
  await Promise.resolve()
  const before = queue.list()
  expect(before.map(row => row.status)).toEqual(['queued', 'running'])
  const selected = queue.recordSelection('home', 'A', 'b')
  expect(queue.list()).toEqual(before)
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0][2].aborted).toBe(false)
  queue.start(selected.modelId, 'third request')
  gate.resolve({ text: 'first', tokens: 1 })
  await vi.waitFor(() => expect(queue.list().map(row => row.status)).toEqual(Array(3).fill('completed')))
  expect(run.mock.calls.map(call => call[0])).toEqual(['a', 'a', 'b'])
  expect(run.mock.calls[2][1]).toBe('third request')
  expect(queue.list().reverse().map(row => [row.modelId, row.provider, row.response, row.steps[1].tokens]))
    .toEqual([['a', 'openai', 'first', 1], ['a', 'openai', 'second', 2], ['b', 'anthropic', 'third', 3]])
  expect(queue.listSelections('home', 'A')).toEqual([selected])
})

it('restores ordered selection snapshots without creating runs or granting history access', ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'model-selections-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'history.db')
  const { queue, run, changed } = setup(path)
  const first = queue.recordSelection('one', 'A', 'a')
  const second = queue.recordSelection('one', 'A', 'b')
  expect(second).toMatchObject({ sessionId: 'one', project: 'A', modelId: 'b', modelName: 'Beta', provider: 'anthropic' })
  for (const id of ['', 'missing']) expect(() => queue.recordSelection('one', 'A', id)).toThrow()
  expect(() => queue.recordSelection('foreign', 'A', 'b')).toThrow()
  expect(() => queue.recordSelection('missing', 'A', 'b')).toThrow()
  queue.close()
  db.close()
  db = new DatabaseSync(path)
  const repo = createExecutionRepository(db)
  const restored = createRuns(repo, { run, list: () => [] }, changed, sessions, agents)
  expect(restored.listSelections('one', 'A')).toEqual([first, second])
  expect(restored.listSelections('two', 'A')).toEqual([])
  expect(restored.listSelections('foreign', 'B')).toEqual([])
  expect(() => restored.listSelections('one', 'B')).toThrow()
  expect(restored.list()).toEqual([])
  expect(run).not.toHaveBeenCalled()
  expect(repo.allowsHistory('one', 'anthropic')).toBe(false)
  expect(repo.allowsHistory('one', 'openai')).toBe(false)
})

vi.mock('../../../infrastructure/llm/coding', () => ({ executeCli: executeCli, readOnlySandbox: async (file: string) => ({ file, args: [], cwd: '/', env: {} }) }))
const executeCli = vi.hoisted(() => vi.fn())
it('rejects a retired model before queueing and preserves unknown CLI usage', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'call-usage-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'moon.db')
  db = new DatabaseSync(path)
  const providers = createProviders(createModelRepository(db), vi.fn())
  const settings = { provider: 'openai' as const, model: 'model-1', temperature: 0.3, maxTokens: 321 }
  const key = 'fixture-only'
  const cliModel = providers.save({ ...settings, mode: 'cli' })
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  executeCli.mockImplementationOnce((_command, _args, _options, done) => {
    done(null, [
      {type:'item.completed',item:{type:'agent_message',text:'cli answer'}},
      {type:'turn.completed'}
    ].map(event => JSON.stringify(event)).join('\n'))
    return {}
  })
  const metrics = createMetrics(createMetricsRepository(db))
  const record = vi.spyOn(metrics, 'record')
  const queue = createRuns(createExecutionRepository(db), providers, vi.fn(), sessions, {
    resolve: (_project, _agent, modelId) => ({ role: '대화', modelId, modelName: settings.model, effort: 'default' })
  }, undefined, metrics)
  try {
    expect(() => queue.start('retired', 'first')).toThrow(/CLI/)
    expect(() => queue.startAi('retired', 'first', 'home', {kind:'model'})).toThrow(/CLI/)
    const cliId = queue.start(cliModel.id, 'second')
    await vi.waitFor(() => expect(queue.list().map(run => run.status)).toEqual(['completed']))
    expect(request).not.toHaveBeenCalled()
    expect(executeCli).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([record.mock.calls, queue.list()])).not.toContain(key)
    queue.close()
    db.close()
    db = new DatabaseSync(path)
    const restored = createMetrics(createMetricsRepository(db)).list()
    const history = createExecutionRepository(db).list()
    expect(restored).toHaveLength(1)
    for (const [runId, modelId, mode, tokens] of [
      [cliId, cliModel.id, 'cli', null]
    ] as const) {
      const call = history.find(run => run.id === runId)!.steps[1]
      expect(call.tokens).toBe(tokens)
      expect(restored.find(row => row.callId === call.id)).toMatchObject({
        runId, modelId, mode, tokens, project: 'A', provider: 'openai',
        estimatedCostUsd: null, subscriptionUnits: null
      })
    }
    expect(JSON.stringify(restored)).not.toContain(key)
  } finally {
    vi.unstubAllGlobals()
    executeCli.mockReset()
  }
})

function approvalFixture() {
  const { run } = setup()
  db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
    INSERT INTO projects VALUES ('A');
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
    INSERT INTO sessions VALUES ('home','A')`)
  const store = createDecisionStore(db, list)
  const open = () => createRuns(createExecutionRepository(db), { run, list }, () => {}, sessions, agents, store)
  const queue = open()
  const request = { kind: 'execution', action: 'command' } as const
  const waiting = queue.startAi('a', 'original', 'home', request)
  const id = waiting.decisionId!
  const resume = (owner = queue, key = waiting.ownerKey!, requestId = id) =>
    owner.resumeAi(requestId, key, 'a', 'original', 'home', request, 'A')
  return { store, queue, open, run, id, resume }
}

it('requires explicit continuation after approval and restart, with no replay', async () => {
  const { store, queue, open, run, id, resume } = approvalFixture()
  run.mockResolvedValue({ text: 'ok', tokens: 1 })
  expect(() => resume()).toThrow()
  store.respond('home', id, 'approve')
  await Promise.resolve()
  expect(queue.list()).toEqual([])
  queue.close()
  const reopened = open()
  await Promise.resolve()
  expect(run).not.toHaveBeenCalled()
  expect(() => resume()).toThrow()
  expect(() => resume(reopened, 'other')).toThrow()
  expect(() => resume(reopened, undefined, 'wrong')).toThrow()
  expect(run).not.toHaveBeenCalled()
  expect(resume(reopened).decisionId).toBe(id)
  expect(() => resume(reopened)).toThrow()
  await vi.waitFor(() => expect(reopened.list()[0].status).toBe('completed'))
  expect(run).toHaveBeenCalledOnce()
  expect(store.list('home')).toHaveLength(1)
})

it('blocks rejected requests and rechecks automatic decisions before a queued provider call', async () => {
  const { store, queue, run, id, resume } = approvalFixture()
  store.respond('home', id, 'reject')
  expect(() => resume()).toThrow()
  const defaults = store.settings('A')
  store.saveSettings('A', { ...defaults, selfDrive: true })
  const request = { kind: 'decision', action: 'command', reason: 'proposal' } as const
  const waiting = queue.startAi('a', 'task', 'home', request)
  const next = waiting.decisionId!
  store.respond('home', next + ':execution', 'approve')
  queue.resumeAi(next, waiting.ownerKey!, 'a', 'task', 'home', request, 'A')
  store.saveSettings('A', defaults)
  await Promise.resolve()
  expect(queue.list()[0].status).toBe('failed')
  expect(run).not.toHaveBeenCalled()
})

it.each([false, true])('holds FIFO at exactly 100 percent and resumes once with Self Drive %s', async selfDrive => {
  db = new DatabaseSync(':memory:')
  const metrics = createMetrics(createMetricsRepository(db))
  const budget = createBudget(db, metrics)
  const policy = createDecisionService(() => ({ selfDrive, allowedModelIds: ['a'] }))
  const run = vi.fn(async () => ({ text: 'ok', tokens: 100 }))
  const queue = createRuns(createExecutionRepository(db),
    { list: () => [{ id: 'a', provider: 'openai', mode: 'cli' }], run },
    () => {}, sessions, agents, policy, metrics, budget)
  const limit = { project: 'A', period: 'day', unit: 'tokens', enabled: true, amount: 100 } as const
  budget.save(limit)
  const send = (text: string) => selfDrive
    ? queue.startAi('a', text, 'home', {kind:'model', requiredDifficulty:1,
        recommendations:[{modelId:'a', capability:1, cost:0}]}).runId!
    : queue.start('a', text)
  try {
    send('first')
    const second = send('second')
    const third = send('third')
    const read = (id: string) => queue.list().find(row => row.id === id)!
    await vi.waitFor(() => expect(read(second).steps[1].logs).toContain('예산 한도 도달 · 일시정지'))
    expect(run).toHaveBeenCalledTimes(1)
    expect(() => queue.resumeBudget(second)).toThrow()
    expect(read(third).status).toBe('queued')
    queue.start('a', 'independent', 'foreign')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    budget.save({...limit, enabled:false})
    queue.resumeBudget(second)
    expect(() => queue.resumeBudget(second)).toThrow()
    await vi.waitFor(() => expect(read(third).status).toBe('completed'))
    expect(run).toHaveBeenCalledTimes(4)
    expect(metrics.list().map(row=>row.runId)).toEqual(expect.arrayContaining([second, third]))
  } finally {
    queue.close()
  }
})

it('kills both CLI groups including descendants ignoring SIGTERM and saves the queued request', async () => {
  const { executeCli } = await vi.importActual<typeof import('../../../infrastructure/llm/coding')>('../../../infrastructure/llm/coding')
  const { queue, run } = setup()
  const cwd = mkdtempSync(join(tmpdir(), 'shutdown-cli-'))
  const leaders: number[] = []
  const descendant = `
    process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync(String(process.ppid), String(process.pid))
    setInterval(() => {}, 1000)
  `
  const script = `
    process.on('SIGTERM', () => {})
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}])
    setInterval(() => {}, 1000)
  `
  run.mockImplementation((_model, _prompt, signal) => new Promise((_resolve, reject) => {
    const child = executeCli(process.execPath, ['-e', script], { cwd, env: {}, signal, maxBuffer: 1024 }, reject)
    leaders.push(child.pid!)
    child.stdin.end()
  }))
  try {
    queue.start('a', 'first', 'one', main)
    queue.start('a', 'queued', 'two', main)
    queue.start('a', 'second', 'foreign', main)
    await vi.waitFor(() => {
      expect(leaders).toHaveLength(2)
      for (const pid of leaders) expect(Number(readFileSync(join(cwd, String(pid))))).toBeGreaterThan(1)
    }, { timeout: 3000 })
    const pids = [...leaders, ...leaders.map(pid => Number(readFileSync(join(cwd, String(pid)))))]
    queue.close()
    await vi.waitFor(() => {
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    })
    expect(run).toHaveBeenCalledTimes(2)
    expect(queue.list().map(row => row.status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
  } finally {
    queue.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})

it('reports a failed shutdown write and still interrupts the other requests', async () => {
  const { queue, run } = setup()
  const gate = deferredResponse()
  run.mockReturnValue(gate.promise)
  const first = queue.start('a', 'first', 'one', main)
  queue.start('a', 'queued', 'two', main)
  queue.start('a', 'second', 'foreign', main)
  await Promise.resolve()
  db.exec(`CREATE TRIGGER fail_stop BEFORE UPDATE ON runs WHEN OLD.id = '${first}'
    BEGIN SELECT RAISE(ABORT, 'write failed'); END`)
  expect(() => queue.close()).toThrow(/저장하지 못했습니다/)
  expect(run.mock.calls.map(call => call[2].aborted)).toEqual([true, true])
  gate.resolve({ text: 'late', tokens: 1 })
  await gate.promise
  expect(queue.list().map(row => row.status)).toEqual(['cancelled', 'cancelled', 'running'])
  db.exec('DROP TRIGGER fail_stop')
  const restored = createRuns(createExecutionRepository(db), { run, list }, vi.fn(), sessions, agents)
  expect(restored.list().map(row => row.status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
  expect(run).toHaveBeenCalledTimes(2)
  restored.close()
})

it('claims one uncalled desktop request after restart without duplicating its message', async () => {
  const {queue,run} = setup()
  run.mockReturnValueOnce(deferredResponse().promise)
  const busy = queue.start('a','busy')
  const id = queue.start('a','waiting')
  const other = queue.start('a','other')
  await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1))
  queue.close()
  const cli = vi.fn().mockResolvedValue({text:'done',tokens:1})
  const models = () => list().map(model=>({...model,mode:'cli' as const}))
  const open = () => createRuns(createExecutionRepository(db),{list:models,run:cli},()=>{},sessions,agents)
  const restored = open()
  expect(cli).not.toHaveBeenCalled()
  for(const invalid of [busy,'missing']) expect(()=>restored.resume(invalid,'home','A')).toThrow()
  expect(()=>restored.resume(id,'two','A')).toThrow()
  expect(()=>restored.resume(id,'home','B')).toThrow()
  restored.resume(id,'home','A')
  expect(()=>restored.resume(id,'home','A')).toThrow()
  await vi.waitFor(()=>expect(restored.list().find(r=>r.id===id)?.status).toBe('completed'))
  expect(()=>restored.resume(id,'home','A')).toThrow()
  expect(cli).toHaveBeenCalledTimes(1)
  expect(restored.list().find(r=>r.id===other)?.resumeState).toBe('ready')
  expect(db.prepare('SELECT count(*) AS n FROM messages').get()?.n).toBe(3)
  restored.close()
})

it('preserves an interrupted request while the CLI or active budget blocks resumption', () => {
  const {queue,run} = setup()
  const id = queue.start('a','waiting')
  queue.close()
  const models = vi.fn(()=>[{id:'a', provider:'openai' as const,mode:'cli' as const}])
  const check = vi.fn().mockReturnValue('unknown')
  const restored = createRuns(createExecutionRepository(db),{list:models,run},vi.fn(),sessions,agents,undefined,undefined,{check})
  models.mockReturnValueOnce([])
  expect(()=>restored.resume(id,'home','A')).toThrow(/CLI/)
  expect(()=>restored.resume(id,'home','A')).toThrow(/예산/)
  expect(check).toHaveBeenCalledWith('A',id,'cli')
  expect(restored.list()[0]?.resumeState).toBe('ready')
  expect(run).not.toHaveBeenCalled()
  restored.close()
})

it('finishes only the saved answer and holds ambiguous calls without replay', async () => {
  const {queue,run} = setup()
  const id = queue.start('a','answered')
  const unknown = queue.start('a','ambiguous')
  const missing = queue.start('a','missing times')
  const reversed = queue.start('a','reversed times')
  queue.close()
  const repo = createExecutionRepository(db)
  for (const row of repo.list()) {
    row.status = 'running'
    row.steps[0].status = 'completed'
    Object.assign(row.steps[1], { startedAt:1, endedAt:2, status:'completed' })
    if (row.id !== unknown) row.response = 'saved'
    if (row.id === missing) Object.assign(row.steps[1],{startedAt:undefined,endedAt:undefined})
    if (row.id === reversed) row.steps[1].endedAt = 0
    repo.save(row)
  }
  const restored = createRuns(repo,{run,list},vi.fn(),sessions,agents)
  expect((await restored.inspectResume(id,'home','A')).state).toBe('finish')
  expect((await restored.inspectResume(unknown,'home','A')).state).toBe('review')
  await expect(restored.inspectResume(id,'foreign','B')).rejects.toThrow()
  for (const held of [unknown,missing,reversed]) expect(()=>restored.resume(held,'home','A')).toThrow()
  restored.resume(id,'home','A')
  expect(()=>restored.resume(id,'home','A')).toThrow()
  expect(restored.list().find(r=>r.id===id)).toMatchObject({status:'completed',response:'saved'})
  expect(run).not.toHaveBeenCalled()
  restored.close()
})

it('registers from one permitted conversation response and never guesses a foreign target', async () => {
  const {run}=setup()
  const queue=createRuns(createExecutionRepository(db),{run,list},vi.fn(),sessions,agents,
    undefined,undefined,undefined,undefined,true)
  let calls=0
  async function turn(text:string,kind:string,model='a',targetId?:string){
    const reply={answer:'ok',kind,...(kind==='answer'||kind==='design'?{}:{prompt:text}),targetId}
    run.mockResolvedValueOnce({text:JSON.stringify(reply),tokens:1})
    const id=queue.start(model,text)
    await vi.waitFor(()=>expect(queue.list()[0].status).toBe('completed'))
    expect(run).toHaveBeenCalledTimes(++calls)
    return id
  }
  await turn('세션 인증은 어떻게 동작해?','answer')
  await turn('설계만 정하자. 구현은 나중에.','design')
  expect(queue.registrations('A')).toEqual([])
  const first=await turn('로그인 구현','wait')
  const second=await turn('새 화면 구현','create')
  await turn('타 공급자','resume','b',first)
  expect(run.mock.calls.at(-1)?.[1]).not.toContain('로그인 구현')
  expect(queue.registrations('A')[0].status).toBe('waiting')
  await turn('세션으로 하자','resume','a',first)
  await turn('중복','resume','a',first)
  expect(queue.registrations('A').map(t=>[t.id,t.prompt])).toEqual([[first,'세션으로 하자'],[second,'새 화면 구현']])
  expect(queue.registrations('B')).toEqual([])
  queue.close()
})

it('persists revisions in the original queue slot and keeps completed work immutable',async()=>{
  const {run}=setup()
  const repo=createExecutionRepository(db)
  const open=()=>createRuns(repo,{run,list},vi.fn(),sessions,agents,undefined,undefined,undefined,undefined,true)
  const queue=open()
  async function turn(prompt:string,targetId?:string){
    run.mockResolvedValueOnce({text:JSON.stringify({answer:'ok',kind:targetId?'change':'create',prompt,targetId}),tokens:null})
    const id=queue.start('a',prompt)
    await vi.waitFor(()=>expect(queue.list()[0]?.status).toBe('completed'))
    return id
  }
  const a=await turn('A'), b=await turn('B')
  const edit=await turn('A revised',a)
  expect(queue.registrations('A').map(t=>t.id)).toEqual([a,b])
  const completed=queue.list().find(row=>row.id===edit)!
  completed.registration!.status='completed'
  repo.save(completed)
  const extra=await turn('A follow-up',a)
  await turn('foreign','missing')
  queue.close()
  const reopened=open()
  expect(reopened.registrations('A')).toMatchObject([
    {id:a,prompt:'A revised',status:'completed'},{id:b,prompt:'B'},{id:extra,parentId:a}
  ])
  expect(reopened.list().find(row=>row.id===a)?.prompt).toBe('A')
  reopened.close()
})

it('shows legacy shutdowns for review without inferring a provider or replaying cancelled work', async () => {
  const { queue, run } = setup()
  const api = queue.start('a', 'old API')
  const cli = queue.start('b', 'old CLI')
  const cancelled = queue.start('a', 'cancelled')
  queue.cancel(cancelled)
  queue.close()
  db.exec("UPDATE runs SET snapshot=json_remove(snapshot,'$.resumeState','$.conversationProvider')")
  db.prepare("UPDATE runs SET snapshot=replace(snapshot,'앱 종료로 중단','이전 세션 종료로 중단') WHERE id=?").run(cli)
  const snapshots = () => db.prepare('SELECT snapshot FROM runs ORDER BY id').all()
  const before = snapshots()
  const models = vi.fn(() => [
    { id:'a', provider:'openai', mode:'api' }, { id:'b', provider:'anthropic', mode:'cli' }
  ] satisfies ReturnType<Parameters<typeof createRuns>[1]['list']>)
  const restored = createRuns(createExecutionRepository(db), { list:models, run }, vi.fn(), sessions, agents)
  const rows = restored.list('home','A')
  expect(rows.find(row => row.id === cancelled)?.resumeState).toBeUndefined()
  for (const id of [api, cli]) {
    const row = rows.find(item => item.id === id)
    expect(row?.resumeState).toBe('review')
    expect(row?.conversationProvider).toBeUndefined()
    expect(await restored.inspectResume(id,'home','A')).toMatchObject({
      state:'review', lastStep:expect.stringContaining('이전 버전')
    })
    expect(() => restored.resume(id,'home','A')).toThrow(/보류/)
    await expect(restored.inspectResume(id,'two','A')).rejects.toThrow()
  }
  expect(models).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  restored.close()
  expect(snapshots()).toEqual(before)
})

it('summarizes measured context before the next conversation and charges its own root once', async () => {
  const { createContextService } = await import('../../context/service/contextService')
  db = new DatabaseSync(':memory:')
  const context = createContextService(db)
  const record = vi.fn()
  const run = vi.fn<Parameters<typeof createRuns>[1]['run']>()
    .mockResolvedValueOnce({text:'private answer',tokens:3,usage:{last:{totalTokens:350},modelContextWindow:1000}})
    .mockResolvedValueOnce({text:'short summary',tokens:2})
    .mockResolvedValueOnce({text:'next answer',tokens:4})
  const queue = createRuns(createExecutionRepository(db), {run,list:()=>[{id:'a',provider:'openai',mode:'cli'}]},
    vi.fn(), sessions, agents, undefined, {record}, undefined, undefined, false, context)
  const first = queue.start('a','original')
  await vi.waitFor(()=>expect(queue.list().find(row=>row.id===first)?.status).toBe('completed'))
  const second = queue.start('a','next')
  await vi.waitFor(()=>expect(queue.list().find(row=>row.id===second)?.status).toBe('completed'))
  expect(run).toHaveBeenCalledTimes(3)
  expect(run.mock.calls[1][1]).toContain('150토큰')
  expect(run.mock.calls[2][1]).toContain('short summary')
  expect(run.mock.calls[2][1]).not.toContain('private answer')
  expect(record.mock.calls.map(([call])=>call.runId)).toEqual([first,second,second])
  expect(queue.list().find(row=>row.id===first)?.response).toBe('private answer')
  queue.close()
})

it('restores only an unclaimed AI owner on explicit retry after reopening SQLite', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'ai-owner-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'approval.db')
  const run = vi.fn(async () => ({ text: 'ok', tokens: 1 }))
  const models = () => [{ id: 'a', provider: 'openai', mode: 'cli' } as const]
  const check = vi.fn<NonNullable<Parameters<typeof createRuns>[7]>['check']>(() => null)
  const request = { kind: 'execution', action: 'command' } as const
  function open() {
    db = new DatabaseSync(path)
    db.exec(`CREATE TABLE IF NOT EXISTS projects(name TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO projects VALUES ('A');
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, project TEXT);
      INSERT OR IGNORE INTO sessions VALUES ('home','A'),('one','A')`)
    const store = createDecisionStore(db, models)
    const queue = createRuns(createExecutionRepository(db), { run, list: models }, () => {},
      sessions, agents, store, undefined, { check })
    return { store, queue, close() { queue.close(); db.close() } }
  }
  function register() {
    const { store, queue, close } = open()
    const create = () => queue.startAi('a', 'original', 'home', request).decisionId!
    const id = create()
    const waiting = create()
    const legacy = create()
    store.respond('home', id, 'approve')
    store.respond('home', legacy, 'approve')
    db.prepare('DELETE FROM decision_ai_owners WHERE requestId=?').run(legacy)
    close()
    return { id, waiting, legacy }
  }
  const { id, waiting, legacy } = register()
  const restored = open()
  const retry = (key: string, prompt = 'original', session = 'home') =>
    restored.queue.resumeAi(key, undefined, 'a', prompt, session, request, 'A')
  await Promise.resolve()
  expect(restored.queue.list()).toEqual([])
  expect(() => retry(waiting)).toThrow()
  expect(() => retry(legacy)).toThrow(/소유권/)
  expect(() => retry('invalid')).toThrow()
  expect(() => retry(id, 'original', 'one')).toThrow()
  expect(() => retry(id, 'changed')).toThrow()
  for (const reason of ['limit', 'unknown'] as const) {
    check.mockReturnValueOnce(reason)
    expect(() => retry(id)).toThrow(/예산/)
    expect(check).toHaveBeenLastCalledWith('A', id, 'cli')
  }
  expect(run).not.toHaveBeenCalled()
  expect(retry(id)).toEqual({ decisionId: id, runId: id })
  expect(() => retry(id)).toThrow()
  await vi.waitFor(() => expect(restored.queue.list()[0].status).toBe('completed'))
  restored.close()
  const again = open()
  expect(() => again.queue.resumeAi(id, undefined, 'a', 'original', 'home', request, 'A')).toThrow()
  expect(run).toHaveBeenCalledOnce()
  again.queue.close()
})
