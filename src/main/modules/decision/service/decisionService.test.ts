import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { onTestFinished, expect, it, vi } from 'vitest'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRuns } from '../../execution/service/executionService'
import type { ProjectPolicy } from '../dto/decision'
import { createDecisionService } from './decisionService'
import { createDecisionStore } from './decisionService'

const models = [
  { id: 'a', provider: 'openai' },
  { id: 'b', provider: 'anthropic' },
  { id: 'c', provider: 'gemini' }
] as const
const recommendations = ['gone', 'a', 'b', 'c'].map(modelId => ({ modelId, capability: 3, cost: 1 }))
const change = { kind: 'model', requiredDifficulty: 2, recommendations } as const
function setup(policy: ProjectPolicy = {}) {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const repo = createExecutionRepository(db)
  const run = vi.fn(async () => ({ text: 'reply', tokens: 1 }))
  const queue = createRuns(repo, { list: () => [...models], run }, () => {},
    { get: id => ({ id, project: 'A' }) },
    { resolve: (_, agent, modelId) => {
      if (typeof agent === 'string') throw new Error()
      return { ...agent, modelId, modelName: modelId }
    } }, createDecisionService(() => policy))
  return { queue, run, repo }
}

it('keeps conversation and direct selection available while default AI decisions and actions wait', async () => {
  const { queue, run } = setup()
  for (const request of [change, { kind: 'decision', reason: 'proposal' }] as const)
    expect(queue.startAi('a', 'hold', 'home', request).decision).toBe('waiting')
  for (const action of ['tool', 'file', 'edit', 'command'] as const)
    expect(queue.startAi('a', 'hold', 'home', { kind: 'execution', action }).permission).toBe('waiting')
  await Promise.resolve()
  expect(queue.list()).toEqual([])
  expect(run).not.toHaveBeenCalled()
  queue.start('a', 'chat', 'home', undefined, 'openai')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  expect(run).toHaveBeenCalledOnce()
})

it('keeps full access separate from OFF and requires a concrete operation', async () => {
  const { queue, run } = setup({ preset: 'fullAccess' })
  expect(queue.startAi('a', 'hold', 'home', { ...change, action: 'command' }).decision).toBe('waiting')
  expect(queue.startAi('a', 'hold', 'home', { kind: 'execution' }).permission).toBe('waiting')
  await Promise.resolve()
  expect(run).not.toHaveBeenCalled()
  queue.startAi('c', 'ok', 'home', { kind: 'execution', action: 'command' })
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
})

it('checks presets against the selected provider and never assumes delegated approval', () => {
  const evaluate = (preset: ProjectPolicy['preset'], id: string, action: 'edit' | 'command') =>
    createDecisionService(() => ({ preset })).evaluate('A', { kind: 'execution', action }, id, models).permission
  for (const { id } of models) {
    expect(evaluate('acceptEdits', id, 'edit')).toBe(id === 'b' ? 'allowed' : 'unsupported')
    expect(evaluate('approveForMe', id, 'command')).toBe(id === 'c' ? 'unsupported' : 'waiting')
    expect(evaluate('fullAccess', id, 'command')).toBe('allowed')
  }
  expect(evaluate('acceptEdits', 'b', 'command')).toBe('waiting')
})

it('requires project-specific registered candidates and complete recommendation evidence', () => {
  const service = createDecisionService(project => ({
    selfDrive: true, allowedModelIds: project === 'A' ? ['gone', 'c', 'b'] : []
  }))
  expect(service.evaluate('B', change, 'a', models).decision).toBe('configure')
  expect(service.evaluate('A', change, 'a', models.slice(0, 1)).decision).toBe('configure')
  expect(service.evaluate('A', change, 'a', models).modelId).toBe('b')
  for (const entries of [[], recommendations.slice(0, 2), [{ ...recommendations[2], cost: undefined }]])
    expect(service.evaluate('A', { ...change, recommendations: entries }, 'a', models).decision).toBe('configure')
  expect(service.evaluate('A', { kind: 'decision' }, 'a', models).decision).toBe('waiting')
  expect(service.evaluate('A', { kind: 'decision', reason: 'agreed scope' }, 'a', models).decision).toBe('ready')
})

it('blocks unapproved automatic runs and never grants cross-provider history', async () => {
  const { queue, run, repo } = setup({ selfDrive: true, allowedModelIds: ['b'] })
  expect(queue.startAi('a', 'hold', 'home', { ...change, action: 'tool' }))
    .toEqual({ decision: 'ready', permission: 'waiting', modelId: 'b' })
  await Promise.resolve()
  expect(run).not.toHaveBeenCalled()
  queue.start('a', 'private')
  await vi.waitFor(() => expect(queue.list()[0].status).toBe('completed'))
  const result = queue.startAi('a', 'next', 'home', change)
  await vi.waitFor(() => expect(queue.list().find(item => item.id === result.runId)?.status).toBe('completed'))
  expect(run).toHaveBeenLastCalledWith('b', 'next', expect.any(AbortSignal), 'default')
  expect(repo.allowsHistory('home', 'anthropic')).toBe(false)
})

it('selects the cheapest capable allowed model without pricing unknowns at zero', () => {
  const service = createDecisionService(() => ({ selfDrive: true, allowedModelIds: ['b', 'c'] }))
  const choose = (capability?: number, cost?: number) => service.evaluate('A', {
    ...change, recommendations: [
      { modelId: 'a', capability: 4, cost: 0 },
      { modelId: 'b', capability: 2, cost: 4 },
      { modelId: 'c', capability, cost }
    ]
  }, 'a', models).modelId
  expect(choose(2, 1)).toBe('c')
  expect(choose(1, 0)).toBe('b')
  expect(choose(undefined, 0)).toBe('b')
  expect(choose(3)).toBe('b')
  expect(choose(3, NaN)).toBe('b')
  expect(choose(3, -1)).toBe('b')
  expect(choose(3, 0)).toBe('c')
})


function decisionFixture() {
  const database = new DatabaseSync(':memory:')
  onTestFinished(() => database.close())
  database.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
    INSERT INTO projects VALUES ('A'), ('B');
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
    INSERT INTO sessions VALUES ('s','A'), ('other','A'), ('third','B')`)
  const changed = vi.fn()
  const reopen = () => createDecisionStore(database, () => models, changed)
  return { store: reopen(), reopen, changed }
}

it('keeps questions and execution approvals distinct across retries and session boundaries', () => {
  const { store, changed, reopen } = decisionFixture()
  const receive = () => store.receive('s', 'q', '변경', { ...change, action: 'command' }, 'a')
  expect(receive().map(row => row.id)).toEqual(['q', 'q:execution'])
  expect(store.explain('s', 'q').kind).toBe('model')
  expect(() => store.respond('s', 'missing', 'approve')).toThrow()
  expect(() => store.respond('other', 'q', 'approve')).toThrow()
  expect(store.list('other')).toEqual([])
  expect(receive().map(row => row.status)).toEqual(['waiting', 'waiting'])
  expect(changed).toHaveBeenCalledExactlyOnceWith('s')
  store.respond('s', 'q:execution', 'approve')
  expect(() => store.respond('s', 'q:execution', 'reject')).toThrow()
  expect(reopen().list('s').map(row => row.status)).toEqual(['waiting', 'approved'])
  expect(store.respond('s', 'q', 'reject').status).toBe('rejected')
  expect(receive()[0].status).toBe('rejected')
  expect(changed).toHaveBeenCalledTimes(3)
})

it('persists only supported project presets and reports automatic model rationale immediately', () => {
  const { store, changed, reopen } = decisionFixture()
  const defaults = store.settings('A')
  const presets = { ...defaults.presets, anthropic: 'acceptEdits' } as const
  expect(() => store.saveSettings('A', { ...defaults, presets: { ...presets, gemini: 'approveForMe' } })).toThrow()
  expect(() => store.saveSettings('A', { ...defaults, allowedModelIds: ['gone'] })).toThrow()
  store.saveSettings('A', { ...defaults, selfDrive: true, presets })
  expect(store.receive('s', 'empty', '모델', change, 'a')[0].kind).toBe('configure')
  expect(() => store.respond('s', 'empty', 'approve')).toThrow()
  const policy = store.saveSettings('A', { selfDrive: true, presets, allowedModelIds: ['a', 'b', 'c'] })
  expect(reopen().settings('A')).toEqual(policy)
  expect(store.settings('B')).toEqual(defaults)
  const proposal = {
    kind: 'model', requiredDifficulty: 4, recommendations: [
      { modelId: 'a', capability: 5, cost: 10 },
      { modelId: 'c', capability: 3, cost: 1 },
      { modelId: 'b', capability: 4, cost: 2 }
    ]
  } as const
  expect(store.receive('s', 'insufficient', '모델', { ...proposal, requiredDifficulty: 6 }, 'a'))
    .toMatchObject([{ kind: 'configure', status: 'waiting' }])
  changed.mockClear()
  const rows = store.receive('s', 'auto', '모델', { ...proposal, action: 'edit' }, 'a')
  expect(changed).toHaveBeenCalledExactlyOnceWith('s')
  expect(rows.map(row => row.status)).toEqual(['automatic', 'automatic'])
  expect(rows[0]).toMatchObject({ modelId: 'b', reason: expect.stringMatching(/요구 난이도 4.*모델 능력 4.*최저 비용 2/) })
  expect(() => store.respond('s', 'auto', 'approve')).toThrow()
  expect(store.evaluate('A', { kind: 'execution', action: 'edit' }, 'a', models).permission).toBe('waiting')
  expect(store.receive('s', 'd', '선택', { kind: 'decision', reason: '근거' }, 'b')[0])
    .toMatchObject({ status: 'automatic', reason: '근거' })
  expect(store.receive('third', 'off', '선택', { kind: 'decision' }, 'b')[0].status).toBe('waiting')
})

it('rolls back both rows on a conflicting approval ID', () => {
  const { store } = decisionFixture()
  store.receive('other', 'pair:execution', '기존', { kind: 'decision' }, 'a')
  expect(() => store.receive('s', 'pair', '질문', { ...change, action: 'tool' }, 'a')).toThrow()
  expect(store.list('s')).toEqual([])
})

it('claims only the original approved request once across store instances', () => {
  const { store, reopen } = decisionFixture()
  const input = { ownerKey: 'owner', project: 'A', prompt: 'original', modelId: 'a', provider: 'openai' } as const
  const request = { ...change, action: 'command' } as const
  store.receive('s', 'q', '변경', request, 'a', input)
  const claim = (prompt: string = input.prompt) =>
    reopen().claimContinuation('s', 'q', request, 'a', { ...input, prompt })
  store.respond('s', 'q', 'approve')
  expect(() => claim()).toThrow()
  store.respond('s', 'q:execution', 'approve')
  expect(() => claim('changed')).toThrow()
  expect(() => store.claimContinuation('other', 'q', request, 'a', input)).toThrow()
  expect(() => store.claimContinuation('s', 'q', { ...request, action: 'edit' }, 'a', input)).toThrow()
  claim()
  expect(() => claim()).toThrow()
})

it.each(['edit', 'plan'] as const)('restores only approved unclaimed %s ownership from SQLite', kind => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-approval-'))
  const path = join(dir, 'store.sqlite')
  let db = new DatabaseSync(path)
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
    INSERT INTO projects VALUES ('A');
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
    INSERT INTO sessions VALUES ('s','A'),('other','A')`)
  const owner = { kind, rootId: 'root', directory: '/project', base: 'revision' }
  const binding = { ownerKey: 'private-key', prompt: 'private prompt', project: 'A',
    provider: 'openai', mode: 'cli', modelId: 'a' } as const
  const reason = '승인 · ' + binding.prompt
  const action = kind === 'edit' ? { kind: 'execution', action: 'edit', reason } as const
    : { kind: 'decision', reason } as const
  const store = createDecisionStore(db, () => models)
  const receive = (id: string) => store.receive('s', id, '승인', action, 'a', binding, owner)
  db.exec(`CREATE TRIGGER fail_owner BEFORE INSERT ON decision_coding_owners
    BEGIN SELECT RAISE(ABORT,'fixture'); END`)
  expect(() => receive('q')).toThrow()
  expect(store.list('s')).toEqual([])
  db.exec('DROP TRIGGER fail_owner')
  receive('q')
  receive('waiting')
  receive('rejected')
  receive('damaged')
  store.respond('s', 'rejected', 'reject')
  store.respond('s', 'damaged', 'approve')
  db.exec("UPDATE decision_coding_owners SET payload='{}' WHERE requestId='damaged'")
  const answer = store.respond('s', 'q', 'approve')
  const visible = JSON.stringify([answer, store.list('s'), store.explain('s', 'q')])
  expect(visible).not.toContain(binding.prompt)
  expect(visible).not.toContain(binding.ownerKey)
  db.close()
  db = new DatabaseSync(path)
  const changed = vi.fn()
  const reopened = createDecisionStore(db, () => models, changed)
  for (const id of ['waiting', 'rejected', 'damaged', 'unknown'])
    expect(() => reopened.pendingCoding('s', id)).toThrow()
  expect(() => reopened.pendingCoding('other', 'q')).toThrow()
  expect(() => reopened.aiOwner('s', 'q')).toThrow()
  const saved = reopened.pendingCoding('s', 'q')
  expect(saved).toEqual({ ...owner, binding, action })
  expect(reopened.pendingCoding('s', 'q')).toEqual(saved)
  expect(changed).not.toHaveBeenCalled()
  reopened.claimContinuation('s', 'q', saved.action, saved.binding.modelId, saved.binding)
  expect(() => reopened.pendingCoding('s', 'q')).toThrow()
})
