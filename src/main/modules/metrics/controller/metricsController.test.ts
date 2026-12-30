import { expect, it, vi } from 'vitest'
import { registerMetricsController } from './metricsController'
import { DatabaseSync } from 'node:sqlite'
import { createMetrics } from '../service/metricsService'
import { createMetricsRepository } from '../repository/metricsRepository'

it('validates periods before reading and distinguishes unavailable trends from zero calls', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const metrics = createMetrics(createMetricsRepository(db))
    const read = vi.spyOn(metrics,'dashboard')
    let request!: (...args: unknown[]) => unknown
    registerMetricsController((name, fn) => {
      if(name!=='metrics:dashboard') return
      request = fn as typeof request
    }, metrics, async()=>false)
    const input = {project:'p', from:1, to:5}
    for (const bad of [null, [], {...input, from:6}, {...input,to:NaN}, {...input,project:''}, {...input,url:'extra'}])
      await expect(request(bad)).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    expect(await request(input)).toMatchObject({period:input, totals:{calls:0,tokens:null},trend:null})
  } finally { db.close() }
})

it('requires a fresh confirmation per destination and isolates projects', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createMetrics(createMetricsRepository(db))
    const accept = vi.fn(async()=>true)
    const first = 'http://127.0.0.1:9876'
    const other = 'http://127.0.0.1:9877'
    await expect(service.configure('p','https://example.org',accept)).rejects.toThrow()
    expect(accept).not.toHaveBeenCalled()
    await service.configure('p',first,accept)
    expect(createMetrics(createMetricsRepository(db)).address('p')).toBe(first)
    expect(service.address('other')).toBeNull()
    expect(await service.configure('p',other,async()=>false)).toBe(first)
    expect(await service.configure('p',other,accept)).toBe(other)
    expect(accept).toHaveBeenCalledTimes(2)
    await service.configure('p',null,accept)
    expect(await service.loadTrend({project:'p',from:0,to:5})).toBeNull()
  } finally { db.close() }
})
