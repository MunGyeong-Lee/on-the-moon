import { memoryVictoriaMetrics } from '../../../infrastructure/monitoring/victoriaMetrics'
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

it('ranks distinct calls by original request in a project and half-open period', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const metrics = createMetrics(createMetricsRepository(db))
  const link = db.prepare('INSERT OR IGNORE INTO call_details VALUES (?, ?, ?, ?, ?, ?)')
  const period = { project: api.project, from: 100, to: 200 }
  const kinds = ['child', 'review', 'retry', 'compression'] as const
  for (const [i, kind] of kinds.entries()) {
    const usage = { ...api, callId: kind, runId: 'run-' + kind, createdAt: 100 + i, tokens: (i+1)*10 }
    expect(metrics.record(usage)).toBe(true)
    expect(metrics.record(usage)).toBe(false)
    const detail = {callId:kind,project:api.project,requestId:'root',kind,responseMs:[1000,3000][i] ?? null,
      outcome: (['success','failure'] as const)[i] ?? null}
    expect(metrics.attach({...detail,project:'other'})).toBe(false)
    expect(metrics.attach(detail)).toBe(true)
    expect(metrics.attach({...detail,requestId:'other'})).toBe(false)
  }
  for (const createdAt of [99,200]) {
    const id = String(createdAt)
    metrics.record({ ...api, callId: id, createdAt, tokens: 999 })
    link.run(id, api.project, 'root', 'child', 0, 'success')
  }
  metrics.record({ ...api, project: 'other', tokens: 999 })
  link.run(api.callId, 'other', 'root', 'original', 0, 'failure')
  metrics.record({ ...api, callId: 'cli', createdAt: 199, mode: 'cli', estimatedCostUsd: null,
    subscriptionUnits: 7, tokens: 99 })
  link.run('cli', api.project, 'small', 'original', null, null)
  const report = metrics.dashboard(period)
  expect(report.totals).toEqual({ calls: 5, tokens: 199, apiCostUsd: 8, subscriptionUnits: 7,
    averageResponseMs: 2000, timedCalls: 2, successPercent: 50, resolvedCalls: 2 })
  expect(report.requests.map(row => [row.requestId,row.tokens,row.rank])).toEqual([['root',100,1],['small',99,2]])
  expect(report.requests[0].details.map(row => row.kind)).toEqual(kinds)
  expect(report.requests[0].details.reduce((n,row) => n + row.tokens!, 0)).toBe(100)
  expect(metrics.dashboard(period)).toEqual(report)
  expect(() => metrics.dashboard({ ...period, from: 201 })).toThrow(/period/)
})

it('does not infer missing ownership, usage or outcomes', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const metrics = createMetrics(createMetricsRepository(db))
  metrics.record(api)
  metrics.record({ ...api, callId: 'unknown', tokens: null, estimatedCostUsd: null })
  db.exec(`INSERT INTO call_details VALUES ('a','other','foreign','original',500,'success'),
    ('unknown','project','root','retry',NULL,NULL)`)
  const report = metrics.dashboard({ project: api.project, from: 0, to: 200 })
  expect(report.unlinked.map(row => row.callId)).toEqual(['a'])
  expect(report.requests).toHaveLength(1)
  expect(report.requests[0]).toMatchObject({ requestId: 'root', rank: null, tokens: null })
  expect(report.totals).toMatchObject({ tokens: null, apiCostUsd: null, subscriptionUnits: null,
    successPercent: null, averageResponseMs: null })
})

it('rebuilds missing hours from SQLite after reopening without replaying usage into the dashboard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'moon-trend-'))
  const path = join(dir, 'trend.sqlite')
  let db = new DatabaseSync(path)
  onTestFinished(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const client = memoryVictoriaMetrics()
  client.setOnline(false)
  const metrics = createMetrics(createMetricsRepository(db), client)
  const period = { project: api.project, from: 0, to: 7200000 }
  for (const [index, createdAt] of [0, 3599999, 3600000].entries()) {
    const usage = { ...api, callId: String(index), createdAt, tokens: index * 10 }
    expect(metrics.record(usage)).toBe(true)
    expect(metrics.record({ ...usage, tokens: 999 })).toBe(false)
  }
  expect(metrics.list()).toHaveLength(3)
  expect(() => metrics.trend(period)).toThrow(/unavailable/)
  const original = metrics.dashboard(period)
  expect(original.totals.tokens).toBe(30)
  db.close()
  db = new DatabaseSync(path)
  const repository = createMetricsRepository(db)
  const restored = createMetrics(repository, client)
  expect(repository.missing(period)).toEqual(['0','1','2'])
  client.setOnline(true)
  expect(() => restored.trend(period)).toThrow(/incomplete/)
  expect(restored.recoverTrend({ ...period, to: 3600000 })).toEqual([])
  expect(repository.missing(period)).toEqual(['2'])
  for (let pass = 0; pass < 2; pass++) {
    expect(restored.recoverTrend(period)).toEqual([])
    expect(restored.trend(period)).toEqual([
      { hour: 0, calls: 2, tokens: 10 }, { hour: 3600000, calls: 1, tokens: 20 }
    ])
    expect(restored.dashboard(period)).toEqual(original)
  }
  const empty = createMetrics(repository, memoryVictoriaMetrics())
  expect(() => empty.trend(period)).toThrow(/incomplete/)
  expect(empty.recoverTrend(period)).toEqual([])
  expect(empty.trend(period)).toEqual(restored.trend(period))
})

it('keeps unknown, zero and failed trend reads distinct across projects', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const client = memoryVictoriaMetrics()
  const metrics = createMetrics(createMetricsRepository(db), client)
  metrics.record(api)
  metrics.record({ ...api, project: 'other', callId: 'b', tokens: null })
  const period = { project: api.project, from: 123, to: 124 }
  expect(metrics.trend(period)).toEqual([{ hour: 0, calls: 1, tokens: 0 }])
  expect(metrics.trend({ ...period, project: 'other' })[0].tokens).toBeNull()
  expect(metrics.trend({ ...period, to: 123 })).toEqual([])
  client.setOnline(false)
  expect(metrics.recoverTrend(period)).toEqual(['a'])
  expect(() => metrics.trend(period)).toThrow(/unavailable/)
  expect(() => metrics.recoverTrend({ ...period, to: 0 })).toThrow(/period/)
})

it('blocks deletion only while the target project confirms or reads a trend', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const metrics = createMetrics(createMetricsRepository(db))
    const target = 'http://127.0.0.1:9876'
    await metrics.configure('p', target, async () => {
      expect(metrics.trendBusy('p')).toBe(true)
      expect(metrics.trendBusy('other')).toBe(false)
      return true
    })
    expect(metrics.trendBusy('p')).toBe(false)
    // No samples, so syncTrend returns without any network request.
    const load = metrics.loadTrend({project:'p',from:0,to:10})
    expect(metrics.trendBusy('p')).toBe(true)
    expect(metrics.trendBusy('other')).toBe(false)
    expect(await load).toEqual([])
    expect(metrics.trendBusy('p')).toBe(false)
  } finally { db.close() }
})

it('keeps only validated numeric token details across replay, restart and deletion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'moon-split-'))
  const path = join(dir, 'metrics.sqlite')
  let db = new DatabaseSync(path)
  onTestFinished(() => { if (db.isOpen) db.close(); rmSync(dir, { recursive:true, force:true }) })
  const metrics = createMetrics(createMetricsRepository(db))
  const breakdown = {input:8,output:4,cached:5,cacheWrite:0,reasoning:2}
  const call = {...api,mode:'cli' as const,estimatedCostUsd:null,tokens:12,breakdown}
  expect(() => metrics.record({...call,tokens:11})).toThrow()
  const attribution = {requestId:'root',kind:'child' as const,success:true}
  expect(metrics.record({...call,attribution})).toBe(true)
  expect(metrics.record({...call,breakdown:undefined})).toBe(false)
  db.close()
  db = new DatabaseSync(path)
  const repo = createMetricsRepository(db)
  expect(repo.list()).toEqual([call])
  expect(repo.period({project:'project',from:0,to:124})[0].breakdown).toEqual(breakdown)
  const restored = createMetrics(repo, memoryVictoriaMetrics())
  const period = {project:'project',from:0,to:124}
  expect(restored.dashboard(period).requests[0]).toMatchObject({rank:1,requestId:'root',tokens:12})
  for (let i = 0; i < 2; i++) {
    expect(restored.recoverTrend(period)).toEqual([])
    expect(restored.trend(period)).toEqual([{hour:0,calls:1,tokens:12}])
  }
  db.exec('DELETE FROM trend_receipts; DELETE FROM call_details; DELETE FROM call_usage')
  expect(db.prepare('SELECT * FROM call_tokens').all()).toEqual([])
})
