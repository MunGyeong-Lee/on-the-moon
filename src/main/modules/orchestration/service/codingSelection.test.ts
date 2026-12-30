import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openStorage } from '../../../infrastructure/database/storage'
import { createInboxRepository } from '../repository/inboxRepository'
import { registerInbox } from './orchestrationService'

import { createCodingService } from './codingService'
import { createDecisionStore } from '../../decision/service/decisionService'
import { createRuns } from '../../execution/service/executionService'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRun } from '../../execution/domain/run'
import { runCoding } from '../../../infrastructure/llm/coding'

vi.mock('../../../infrastructure/llm/coding', () => ({ runCoding: vi.fn() }))
vi.mock('../../../infrastructure/git/worktrees', () => ({
  isRepository: async () => true,
  createWorktree: async () => ({path:'/isolated',base:'base',remove:async()=>{}})
}))

it.each(['automatic','manual','budget','changed','denied','deleted','invalid'])('checks registered selection and separate approval: %s', async scenario => {
  vi.clearAllMocks()
  const directory = mkdtempSync(join(tmpdir(), 'moon-selection-'))
  const db = openStorage(directory)
  const detach = registerInbox(createInboxRepository(db), () => {})
  const shutdown = new AbortController()
  try {
    db.exec("CREATE TABLE projects(name TEXT PRIMARY KEY); INSERT INTO projects VALUES ('p'); CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT); INSERT INTO sessions VALUES ('s','p')")
    let removed = false
    const list = () => (removed ? ['other'] : ['root','other']).map(id => ({
      id, provider:id==='other'?'anthropic' as const:'openai' as const, mode:'cli' as const, model:id, temperature:0,maxTokens:10
    }))
    const store = createDecisionStore(db, list)
    const policy = {...store.settings('p'), selfDrive:scenario!=='manual', allowedModelIds:scenario==='denied'?['other']:list().map(m=>m.id)}
    store.saveSettings('p',policy)
    const repo = createExecutionRepository(db)
    const registration = {id:'r',sourceId:'r',prompt:'edit',status:'queued' as const}
    repo.save({...createRun('root','edit'),id:'r',registration,project:'p',sessionId:'s',provider:'openai',modelName:scenario==='invalid'?'old':'root',status:'completed'})
    const runs = createRuns(repo,{list,run:vi.fn()},()=>{}, {get:vi.fn(()=>({id:'s',project:'p'}))},{resolve:vi.fn()},store)
    const check = vi.fn()
    const record = vi.fn()
    const coding = createCodingService(runs,{resolveWorkspace:()=>directory},list,{check},{record},store,shutdown.signal)
    removed = scenario==='deleted'
    coding.dispatch('p',registration)
    if (['denied','deleted','invalid'].includes(scenario)) {
      await coding.drain()
      expect(store.list('s')).toMatchObject([{kind:'configure',status:'waiting'}])
      expect(runCoding).not.toHaveBeenCalled()
      expect(runs.registrations('p')[0].status).toBe('held')
      return
    }
    const approval = await vi.waitFor(()=>{
      const row=store.list('s').find(r=>r.kind==='execution')
      expect(row?.status).toBe('waiting')
      return row!
    })
    expect(runCoding).not.toHaveBeenCalled()
    if(scenario==='budget') check.mockReturnValue(true)
    if(scenario==='changed') store.saveSettings('p',{...policy,allowedModelIds:['other']})
    store.respond('s',approval.id,'approve')
    await coding.drain()
    const blocked=scenario==='budget'||scenario==='changed'
    expect(runCoding).toHaveBeenCalledTimes(blocked?0:1)
    expect(runs.registrations('p')[0].status).toBe(blocked?'held':'review')
    if (!blocked) expect(vi.mocked(runCoding).mock.calls[0][0].id).toBe('root')
    if(!blocked) expect(record).toHaveBeenCalledWith(expect.objectContaining({modelId:'root'}))
    expect(repo.list().find(r=>r.messageId==='r'&&r.id!=='r')?.modelId).toBe('root')
  } finally {
    shutdown.abort()
    detach()
    db.close()
    rmSync(directory,{recursive:true})
  }
})
