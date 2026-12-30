import { createBudget } from '../../budget/service/budgetService'
import { createDecisionStore } from '../../decision/service/decisionService'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi, onTestFinished } from 'vitest'
import { createProviders } from '../../model/service/modelService'
import { createModelRepository } from '../../model/repository/modelRepository'
import { createMetrics } from '../../metrics/service/metricsService'
import { createMetricsRepository } from '../../metrics/repository/metricsRepository'
import { createRuns } from './executionService'
import { createExecutionRepository } from '../repository/executionRepository'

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

import {createRun,stop} from '../domain/run'
it.each([false,true])('restart API CLI approval and cumulative limits selfDrive=%s',async selfDrive=>{
 const root=mkdtempSync(join(tmpdir(),'moon-restart-'))
 const path=join(root,'test.sqlite')
 const connections=new Set<DatabaseSync>()
 onTestFinished(()=>{
   for(const db of connections) if(db.isOpen)db.close()
   rmSync(root,{recursive:true,force:true})
 })
 const run=vi.fn<Parameters<typeof createRuns>[1]['run']>(async()=>({text:'ok',tokens:3}))
 function open(){
  const db=new DatabaseSync(path)
  connections.add(db)
  db.exec(`CREATE TABLE IF NOT EXISTS projects(name TEXT PRIMARY KEY); INSERT OR IGNORE INTO projects VALUES ('A');
  CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,project TEXT); INSERT OR IGNORE INTO sessions VALUES ('home','A')`)
  const models=createModelRepository(db)
  db.exec(`INSERT OR IGNORE INTO models(id,provider,mode,model,temperature,maxTokens) VALUES
   ('a','openai','api','Alpha',0,100),('b','anthropic','cli','Beta',0,100)`)
  const providers=createProviders(models,()=>{})
  const store=createDecisionStore(db,providers.list)
  const metrics=createMetrics(createMetricsRepository(db)), budget=createBudget(db,metrics)
  const repo=createExecutionRepository(db)
  const q=createRuns(repo,{...providers,run},()=>{},sessions,agents,store,metrics,budget)
  return {db,store,metrics,budget,repo,q,close(){q.close();db.close()}}
 }
 const action={kind:'execution',action:'command'} as const
 function seed(){
  const {store,repo,q,budget,metrics,close}=open()
  store.saveSettings('A',{...store.settings('A'),selfDrive})
  const api=createRun('a','old API',{project:'A',sessionId:'home',role:'대화',effort:'default',modelName:'Alpha'})
  api.conversationProvider='openai';api.resumeState='ready';stop(api,'앱 종료로 중단');repo.save(api)
  const legacy=createRun('a','legacy',{project:'A',sessionId:'home',role:'대화',effort:'default',modelName:'Alpha'})
  stop(legacy,'앱 종료로 중단');repo.save(legacy)
  const cli=q.start('b','independent')
  const id=q.startAi('b','approved','home',action).decisionId!
  store.respond('home',id,'approve')
  for(const [callId,tokens] of [['root',4],['child',6]] as const)
    metrics.record({callId,runId:id,project:'A',modelId:'b',provider:'anthropic',mode:'cli',tokens,subscriptionUnits:null,createdAt:Date.now()})
  for(const unit of ['tokens','subscription'] as const)
    budget.save({project:'A',runId:id,period:'task',enabled:true,unit,amount:10})
  close()
  return {api:api.id,legacy:legacy.id,cli,id}
 }
 const {api,legacy,cli,id}=seed()
 const {q,budget,store,close}=open()
 await Promise.resolve()
 expect(run).not.toHaveBeenCalled()
 expect(store.settings('A').selfDrive).toBe(selfDrive)
 expect(()=>q.resume(api,'home','A')).toThrow(/CLI 모델을 다시 선택/)
 expect((await q.inspectResume(legacy,'home','A')).lastStep).toMatch(/CLI 모델을 다시 선택/)
 expect(()=>q.resume(legacy,'home','A')).toThrow(/보류/)
 const retry=()=>q.resumeAi(id,undefined,'b','approved','home',action,'A')
 expect(budget.check('A',id,'cli')).toBe('limit')
 expect(retry).toThrow(/예산/)
 budget.save({project:'A',runId:id,period:'task',enabled:true,unit:'tokens',amount:13})
 expect(budget.check('A',id,'cli')).toBe('unknown')
 expect(retry).toThrow(/예산/)
 expect(run).not.toHaveBeenCalled()
 q.resume(cli,'home','A')
 expect(()=>q.resume(cli,'home','A')).toThrow()
 await vi.waitFor(()=>expect(q.list().find(x=>x.id===cli)?.status).toBe('completed'))
 expect(run.mock.calls.map(c=>c[0])).toEqual(['b'])
 for(const key of ['root','child']) budget.correct(key,'subscription',1)
 expect(budget.check('A',id,'cli')).toBeNull()
 expect(run).toHaveBeenCalledTimes(1)
 expect(retry()).toEqual({runId:id,decisionId:id})
 expect(retry).toThrow()
 await vi.waitFor(()=>expect(q.list().find(x=>x.id===id)?.status).toBe('completed'))
 close()
 const last=open()
 expect(last.budget.summary('A',id).find(x=>x.limit.unit==='tokens')).toMatchObject({used:13,reason:'limit'})
 expect(last.budget.summary('A',id).find(x=>x.limit.unit==='subscription')).toMatchObject({used:null,reason:'unknown'})
 expect(()=>last.q.resumeAi(id,undefined,'b','approved','home',action,'A')).toThrow()
 expect(run.mock.calls.map(c=>c[0])).toEqual(['b','b'])
 last.close()
})
