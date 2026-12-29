import { DatabaseSync } from 'node:sqlite'
import { onTestFinished, expect, it, vi } from 'vitest'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRuns } from '../../execution/service/executionService'
import type { ProjectPolicy } from '../dto/decision'
import { createDecisionService } from './decisionService'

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
