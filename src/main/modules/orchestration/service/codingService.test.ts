import { runCoding } from '../../../infrastructure/llm/coding'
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
vi.mock('../../../infrastructure/llm/coding', () => ({ runCoding: vi.fn() }))
vi.mock('../../../infrastructure/git/worktrees', () => ({
  isRepository: async () => true,
  createWorktree: async (root: string) => ({ path: join(root, 'isolated'), base: 'base', remove: async () => {} })
}))

const a = { id:'a', prompt:'first', dependsOn:[] }
const b = { id:'b', prompt:'second', dependsOn:[] }
const valid = JSON.stringify({tasks:[a,b]})

function setup(db:ReturnType<typeof openStorage>,dir:string,selfDrive:boolean) {
  db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
    INSERT INTO projects VALUES ('p');
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
    INSERT INTO sessions VALUES ('s','p')`)
  const list = () => [{id:'m',provider:'openai' as const,mode:'cli' as const,model:'test',temperature:0,maxTokens:10}]
  const decisions = createDecisionStore(db,list)
  decisions.saveSettings('p',{...decisions.settings('p'),selfDrive,allowedModelIds:['m']})
  const repo = createExecutionRepository(db)
  repo.save({...createRun('m','original'),id:'root',sessionId:'s',project:'p',
    provider:'openai',modelName:'test',response:'answer',status:'completed'})
  const runs = createRuns(repo,{list,run:vi.fn()},()=>{},
    {get:vi.fn(()=>({id:'s',project:'p'}))},{resolve:vi.fn()},decisions)
  const record = vi.fn()
  const check = vi.fn()
  const generate = vi.fn(async()=>({text:valid,tokens:6}))
  const shutdown = new AbortController()
  const coding = createCodingService(runs,{resolveWorkspace:()=>dir},list,{check},{record},decisions,shutdown.signal,generate)
  return {coding,record,check,generate,shutdown,decisions,runs}
}

async function fixture(selfDrive:boolean, test:(ctx:ReturnType<typeof setup>)=>Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(),'moon-plan-'))
  const db = openStorage(dir)
  const detach = registerInbox(createInboxRepository(db), () => {})
  const ctx = setup(db,dir,selfDrive)
  try { await test(ctx) } finally {
    ctx.shutdown.abort()
    await ctx.coding.drain()
    detach()
    db.close()
    rmSync(dir,{recursive:true})
  }
}

it('keeps the validated plan separate from each edit approval',()=>fixture(false,async({coding,record,decisions,runs})=>{
  const result = expect(coding.plan('p','root')).rejects.toThrow('취소')
  await vi.waitFor(()=>expect(decisions.list('s')).toHaveLength(1))
  const [plan] = decisions.list('s')
  expect(plan.status).toBe('waiting')
  expect(plan.reason).toContain('second')
  expect(runs.list()).toHaveLength(1)
  expect(record).toHaveBeenCalledWith(expect.objectContaining({runId:'root',tokens:6}))
  decisions.respond('s',plan.id,'approve')
  expect(()=>decisions.respond('s',plan.id,'approve')).toThrow()
  await vi.waitFor(()=>expect(coding.pendingReports('p')).toHaveLength(2))
  for(const item of decisions.list('s').filter(row=>row.kind==='execution')) decisions.respond('s',item.id,'reject')
  await result
  expect(record).toHaveBeenCalledTimes(1)
}))

it('does not dispatch on denial or a failed plan call',()=>fixture(false,async({coding,record,generate,decisions,runs})=>{
  generate.mockRejectedValueOnce(new Error('offline'))
  await expect(coding.plan('p','root')).rejects.toThrow('offline')
  expect(record).toHaveBeenCalledWith(expect.objectContaining({tokens:null,runId:'root'}))
  const result = expect(coding.plan('p','root')).rejects.toThrow('취소')
  await vi.waitFor(()=>expect(decisions.list('s')).toHaveLength(1))
  decisions.respond('s',decisions.list('s')[0].id,'reject')
  await result
  expect(runs.list()).toHaveLength(1)
}))

it('blocks invalid and over-budget proposals even with Self Drive',()=>fixture(true,async({coding,generate,record,check,runs,decisions})=>{
  for (const text of ['invalid',JSON.stringify({tasks:[a,{...b,dependsOn:['missing']}]})]) {
    generate.mockResolvedValueOnce({text,tokens:6})
    await expect(coding.plan('p','root')).rejects.toThrow()
  }
  check.mockImplementation(()=>record.mock.calls.length===3?'limit':null)
  await expect(coding.plan('p','root')).rejects.toThrow('예산')
  await expect(coding.plan('p','root')).rejects.toThrow('예산')
  expect(generate).toHaveBeenCalledTimes(3)
  expect(decisions.list('s')).toHaveLength(0)
  expect(runs.list()).toHaveLength(1)
}))

it.each([
  [false, 'AUTHENTICATION', 'CLI 인증 실패'],
  [false, 'BUDGET', '예산 한도 도달'],
  [true, 'ETIMEDOUT', '기존 실행 여부 미확인']
] as const)('reports a stopped edit without replay and continues independent work (%s, %s)',
  (automatic, code, reason) => fixture(automatic, async ({ coding, decisions, record, runs }) => {
    vi.mocked(runCoding).mockReset().mockRejectedValueOnce(Object.assign(new Error('secret'), { code }))
      .mockResolvedValueOnce(undefined)
    const result = expect(coding.plan('p','root')).rejects.toThrow('CLI 편집 실패')
    if (!automatic) {
      await vi.waitFor(() => expect(decisions.list('s')).toHaveLength(1))
      decisions.respond('s', decisions.list('s')[0].id, 'approve')
    }
    await vi.waitFor(() => expect(decisions.list('s').filter(row => row.kind === 'execution')).toHaveLength(2))
    for (const row of decisions.list('s').filter(row => row.kind === 'execution'))
      decisions.respond('s', row.id, 'approve')
    await result
    expect(vi.mocked(runCoding).mock.calls.map(call => call[2]).sort()).toEqual(['first','second'])
    expect(record).toHaveBeenCalledTimes(3)
    const reports = decisions.list('s').filter(row => row.reason === reason)
    expect(reports).toHaveLength(1)
    expect(JSON.stringify(reports)).not.toContain('secret')
    expect(runs.list().filter(row => row.id !== 'root').map(row => row.status).sort()).toEqual(['completed','failed'])
  }))
