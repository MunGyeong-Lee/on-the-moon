import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Usage } from '../../metrics/dto/usage'
import { createMetricsRepository } from '../../metrics/repository/metricsRepository'
import { createMetrics } from '../../metrics/service/metricsService'
import { registerBudgetController } from '../controller/budgetController'
import { createBudget } from './budgetService'

const now = Date.UTC(2026, 1, 2, 12)
const api = { project: 'p', runId: 'r', createdAt: now, modelId: 'm', provider: 'openai',
  mode: 'api', tokens: 100, estimatedCostUsd: 100, callId: 'a' } as const
const limit = { project: null, period: 'day', unit: 'tokens', amount: 100, enabled: true } as const

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'moon-budget-'))
  const path = join(dir, 'budget.sqlite')
  const changed = vi.fn()
  let db: DatabaseSync
  onTestFinished(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open() {
    if (db?.isOpen) db.close()
    db = new DatabaseSync(path)
    const metrics = createMetrics(createMetricsRepository(db))
    const budget = createBudget(db, metrics, changed)
    return { ...budget, budget, raw: metrics.list, changed, record: metrics.record, open,
      check: (mode: Usage['mode'] = 'api') => budget.check('p', 'r', mode, now) }
  }
  return open()
}

for (const period of ['day', 'month', 'task'] as const) {
  for (const unit of ['tokens', 'usd'] as const) {
    it(`restores ${period} ${unit} and alerts only once per crossing`, () => {
      const b = setup()
      b.save({ ...limit, period, unit })
      let total = 0
      for (const amount of [79, 1, 19, 1, 1]) {
        total += amount
        b.record({ ...api, callId: String(total), tokens: amount, estimatedCostUsd: amount })
        expect(b.check()).toBe(total >= 100 ? 'limit' : null)
        expect(b.changed).toHaveBeenCalledTimes(total >= 100 ? 2 : total >= 80 ? 1 : 0)
      }
      expect(b.open().check()).toBe('limit')
      expect(b.changed.mock.calls.map(([alert]) => alert.threshold)).toEqual([80, 100])
    })
  }
}

it('defaults off and preserves settings on invalid updates', () => {
  const b = setup()
  b.record({ ...api, tokens: 101 })
  expect(b.check()).toBeNull()
  b.save({ ...limit, enabled: false })
  expect(b.check()).toBeNull()
  b.save({ ...limit, thresholds: [55] })
  expect(() => b.save({ ...limit, thresholds: [101] })).toThrow()
  expect(b.check()).toBe('limit')
  expect(b.changed.mock.calls.map(([alert]) => alert.threshold)).toEqual([55])
})

it('isolates UTC periods, projects and runs', () => {
  const b = setup()
  b.record({ ...api, project: 'q', createdAt: now - 86400000 })
  b.record({ ...api, callId: 'b', runId: 'other', createdAt: Date.UTC(2026, 0, 31) })
  b.save(limit)
  b.save({ ...limit, period: 'month', project: 'p' })
  b.save({ ...limit, period: 'task' })
  expect(b.check()).toBeNull()
  b.save({ ...limit, period: 'month' })
  expect(b.check()).toBe('limit')
})

it.each(['2026-02-02', '2026-03-01', '2027-01-01'])(
  'renews UTC budgets at 09:00 KST on %s and preserves task usage',
  day => {
    const b = setup()
    const before = Date.parse(day + 'T08:59:59+09:00')
    const boundary = Date.parse(day + 'T09:00:00+09:00')
    b.save(limit)
    b.save({ ...limit, period: 'month', project: 'p' })
    b.save({ ...limit, period: 'task', runId: 'r', project: 'p' })
    b.record({ ...api, createdAt: before })
    b.record({ ...api, createdAt: boundary, callId: 'b', tokens: 1 })
    const usage = (at: number) => Object.fromEntries(
      b.summary('p', 'r', at).map(row => [row.limit.period, row.used])
    )
    expect(usage(before)).toEqual({ day: 100, month: 100, task: 100 })
    expect(usage(boundary)).toEqual({ day: 1, month: day.endsWith('-01') ? 1 : 101, task: 101 })
  }
)

it('keeps subscription charges separate and keeps unknown usage blocked after inspection', () => {
  const b = setup()
  b.record({ ...api, mode: 'cli', estimatedCostUsd: null, subscriptionUnits: 101 })
  b.save({ ...limit, unit: 'usd' })
  expect(b.check()).toBeNull()
  b.save({ ...limit, unit: 'subscription' })
  expect(b.check('cli')).toBe('limit')
  b.record({ ...api, callId: 'b', estimatedCostUsd: null })
  expect(b.check()).toBe('unknown')
  expect(b.changed).toHaveBeenLastCalledWith(expect.objectContaining({ used: null }))
  const rows = b.summary('p', 'r', now)
  expect(rows.find(row => row.limit.unit === 'usd')).toMatchObject({
    used: null, reason: 'unknown', alerts: [{ threshold: null, used: null }]
  })
  expect(b.check()).toBe('unknown')
  b.record({ ...api, callId: 'c', estimatedCostUsd: null })
  expect(b.check()).toBe('unknown')
  b.record({ ...api, callId: 'd' })
  expect(b.check()).toBe('limit')
})

it('applies a single task limit only to the selected run, including unknown tokens', () => {
  const b = setup()
  b.record({ ...api, tokens: null })
  b.save({ ...limit, period: 'task', project: 'p', runId: 'other' })
  expect(b.check()).toBeNull()
  b.save({ ...limit, period: 'task', project: 'p', runId: 'r' })
  expect(b.check('cli')).toBe('unknown')
})

it('reports applicable limits without consuming notifications', () => {
  const b = setup()
  b.save(limit)
  b.save({ ...limit, project: 'q' })
  b.save({ ...limit, period: 'month', enabled: false })
  b.record(api)
  const rows = b.summary('p', 'r', now)
  expect(rows).toHaveLength(2)
  expect(rows.find(row => row.limit.enabled)).toMatchObject({
    used: 100, reason: 'limit', alerts: [{ threshold: 80 }, { threshold: 100 }]
  })
  expect(rows.find(row => !row.limit.enabled)).toMatchObject({ used: 100, reason: null, alerts: [] })
  expect(b.changed).not.toHaveBeenCalled()
  expect(b.check()).toBe('limit')
  expect(b.changed).toHaveBeenCalledTimes(2)
})

it('persists corrections separately and rechecks every applicable limit', () => {
  const b = setup()
  b.save(limit)
  b.save({ ...limit, period: 'month', unit: 'usd' })
  b.save({ ...limit, period: 'task', project: 'p', runId: 'r', amount: 5 })
  b.record({ ...api, tokens: null, estimatedCostUsd: null })
  b.record({ ...api, callId: 'b', tokens: null, estimatedCostUsd: 0 })
  const original = b.raw()
  expect(b.summary('p', 'r', now).find(row => row.limit.unit === 'usd')?.unknownCalls).toEqual(['a'])
  b.correct('a', 'tokens', 5)
  expect(b.check()).toBe('limit')
  b.save({ ...limit, period: 'task', project: 'p', runId: 'r', amount: 6 })
  expect(b.check()).toBe('unknown')
  b.correct('b', 'tokens', 0)
  expect(b.check()).toBe('unknown')
  b.correct('a', 'usd', 0.25)
  const restored = b.open()
  expect(restored.check()).toBeNull()
  expect(restored.raw()).toEqual(original)
  expect(restored.summary('p', 'r', now).map(row => row.used).sort()).toEqual([0.25, 5, 5])
  expect(() => restored.correct('a', 'tokens', 0)).toThrow()
})

it('rejects invalid or known values and never resumes from correction IPC', () => {
  const b = setup()
  b.record({ ...api, mode: 'cli', estimatedCostUsd: null, subscriptionUnits: null })
  b.record({ ...api, callId: 'b', tokens: null })
  b.save({ ...limit, unit: 'subscription' })
  const resume = vi.fn()
  const changed = vi.fn()
  const handlers = new Map<string, Function>()
  registerBudgetController((name, handler) => handlers.set(name, handler), b.budget, resume, changed)
  const correct = handlers.get('budget:correct')!
  for (const args of [['a', 'tokens', 1], ['a', 'usd', 1], ['missing', 'tokens', 1],
    ['b', 'tokens', 1.5], ['b', 'tokens', -1], ['b', 'tokens', Infinity], ['b', 'tokens', NaN],
    ['b', 'tokens', '0'], ['b', 'invalid', 0], [' ', 'tokens', 0]])
    expect(() => correct(...args)).toThrow()
  expect(changed).not.toHaveBeenCalled()
  correct('a', 'subscription', 100)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(resume).not.toHaveBeenCalled()
  expect(b.check('cli')).toBe('limit')
})
