import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { createMetricsRepository } from '../repository/metricsRepository'
import { createMetrics } from './metricsService'

const api = {
  callId: 'a', project: 'project', runId: 'run', modelId: 'model', provider: 'openai',
  createdAt: 123, tokens: 0, mode: 'api', estimatedCostUsd: 2, subscriptionUnits: null
} as const

it('restores distinct calls in one run and keeps the original on replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'moon-metrics-'))
  const path = join(dir, 'metrics.sqlite')
  let db = new DatabaseSync(path)
  onTestFinished(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const metrics = createMetrics(createMetricsRepository(db))
  const cli = { ...api, callId: 'b', mode: 'cli', tokens: null,
    estimatedCostUsd: null, subscriptionUnits: 10 } as const
  expect(metrics.record(api)).toBe(true)
  expect(metrics.record(cli)).toBe(true)
  db.close()
  db = new DatabaseSync(path)
  const restored = createMetrics(createMetricsRepository(db))
  expect(restored.record({ ...api, estimatedCostUsd: 8 })).toBe(false)
  expect(restored.list()).toEqual([api, cli])
  expect(restored.apiCostUsd()).toBe(2)
})

it('distinguishes unknown from zero and rejects invalid measurements', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const metrics = createMetrics(createMetricsRepository(db))
  metrics.record({ ...api, estimatedCostUsd: null })
  expect(metrics.apiCostUsd()).toBeNull()
  metrics.record({ ...api, callId: 'b', estimatedCostUsd: 0 })
  expect(metrics.apiCostUsd()).toBe(0)
  expect(() => metrics.record({ ...api, tokens: -1 })).toThrow()
  expect(() => metrics.record({ ...api, estimatedCostUsd: NaN })).toThrow()
  expect(metrics.list().map(row => row.estimatedCostUsd)).toEqual([null, 0])
})
