import { expect, it, vi } from 'vitest'
import { registerMetricsController } from './metricsController'
import { DatabaseSync } from 'node:sqlite'
import { createMetrics } from '../service/metricsService'
import { createMetricsRepository } from '../repository/metricsRepository'

it('validates periods before reading and distinguishes unavailable trends from zero calls', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const metrics = createMetrics(createMetricsRepository(db))
    const read = vi.spyOn(metrics,'dashboard')
    let request!: (...args: unknown[]) => unknown
    registerMetricsController((name, fn) => {
      expect(name).toBe('metrics:dashboard')
      request = fn as typeof request
    }, metrics)
    const input = {project:'p', from:1, to:5}
    for (const bad of [null, [], {...input, from:6}, {...input,to:NaN}, {...input,project:''}, {...input,url:'extra'}])
      expect(() => request(bad)).toThrow()
    expect(read).not.toHaveBeenCalled()
    expect(request(input)).toMatchObject({period:input, totals:{calls:0,tokens:null},trend:null})
  } finally { db.close() }
})
