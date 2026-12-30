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

it('reads archives locally and rejects a delayed response after same-name replacement', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec("CREATE TABLE projects(name TEXT, mainId TEXT); INSERT INTO projects VALUES('A','current')")
    const service = createMetrics(createMetricsRepository(db))
    db.exec(`INSERT INTO call_usage VALUES('old','A','r','m','openai',1,25,'cli',NULL,NULL);
      INSERT INTO metric_archives VALUES('old','original',0)`)
    let request!: (...args:unknown[])=>unknown
    registerMetricsController((name,fn)=>{
      if(name==='metrics:dashboard') request=fn as typeof request
    },service,async()=>false)
    const load = vi.spyOn(service,'loadTrend').mockResolvedValue([])
    const period = {project:'A',from:0,to:2}
    await expect(request({...period,archiveId:'original'})).resolves.toMatchObject({
      totals:{tokens:25},trend:null,archives:[{name:'A',id:'original',legacy:false}]
    })
    for (const archiveId of [null,42,'','other']) await expect(request({...period,archiveId})).rejects.toThrow()
    expect(load).not.toHaveBeenCalled()
    const delayed = request(period)
    db.exec("UPDATE projects SET mainId='replacement'")
    await expect(delayed).rejects.toThrow('프로젝트가 변경')
    await expect(request(period)).resolves.toMatchObject({totals:{calls:0}})
  } finally { db.close() }
})
