import { setTimeout as delay } from 'node:timers/promises'
import { git } from '../../../infrastructure/git/worktrees'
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
vi.mock('node:timers/promises', async importOriginal=>{
  const timers = await importOriginal<typeof import('node:timers/promises')>()
  return {...timers,setTimeout:vi.fn(timers.setTimeout)}
})
vi.mock('../../../infrastructure/llm/coding', () => ({ runCoding: vi.fn() }))
vi.mock('../../../infrastructure/git/worktrees', () => ({
  git: vi.fn(async () => 'old'), isRepository: async () => true,
  createWorktree: async (root: string) => ({ path: join(root, 'isolated'), base: 'old', remove: async () => {} })
}))

const a = { id:'a', prompt:'first', dependsOn:[] }
const b = { id:'b', prompt:'second', dependsOn:[] }
const valid = JSON.stringify({tasks:[a,b]})

function setup(db:ReturnType<typeof openStorage>,dir:string,selfDrive:boolean, verify=false) {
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
  const online = vi.fn(()=>true)
  const coding = createCodingService(runs,{resolveWorkspace:()=>dir},list,{check},{record},decisions,shutdown.signal,generate,undefined,undefined,verify?{settings:()=>null,storageRoot:dir}:undefined,online)
  return {online,coding,record,check,generate,shutdown,decisions,runs,repo,dir}
}

async function fixture(selfDrive:boolean, test:(ctx:ReturnType<typeof setup>)=>Promise<void>,verify=false) {
  const dir = mkdtempSync(join(tmpdir(),'moon-plan-'))
  const db = openStorage(dir)
  const detach = registerInbox(createInboxRepository(db), () => {})
  const ctx = setup(db,dir,selfDrive,verify)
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

it.each(['edit','plan'] as const)('manually restores one approved %s without repeating planning', kind =>
  fixture(false, async ({runs,decisions,generate,check,record,shutdown,repo,dir})=>{
    const id='previous'
    const session='s'
    const root=runs.list()[0]
    const action=kind==='edit'?{kind:'execution',action:'edit',reason:'permit'} as const:
      {kind:'decision',reason:'approve plan'} as const
    const binding={ownerKey:'server',project:'p',prompt:root.prompt,modelId:'m',provider:'openai',mode:'cli'} as const
    const policy=decisions.settings('p')
    if(kind==='plan') decisions.saveSettings('p',{...policy,presets:{...policy.presets,openai:'fullAccess'}})
    decisions.receive(session,id,'pending',action,'m',binding,{kind,rootId:root.id,directory:dir,base:'old',
      preset:policy.presets.openai,modelName:'test',automatic:false,plan:kind==='plan'?[a]:[{id:'prior-task',prompt:root.prompt,dependsOn:[]}]})
    decisions.respond(session,id,'approve')
    const prior={...createRun('m',root.prompt),id,response:root.response,messageId:root.id,project:'p',sessionId:session,modelId:'m',
      provider:'openai' as const,status:'cancelled' as const}
    prior.steps=[prior.steps[0]]
    prior.steps[0].name='prior-task'
    const list=()=>[{id:'m',provider:'openai' as const,mode:'cli' as const,model:'test',temperature:0,maxTokens:10}]
    if(kind==='edit') repo.save(prior)
    const coding=createCodingService(runs,{resolveWorkspace:()=>dir},list,{check},{record},decisions,shutdown.signal,generate)
    vi.mocked(runCoding).mockReset().mockResolvedValue(undefined)
    expect(coding.resumable(session)).toEqual([id])
    await expect(coding.resume('other',id)).rejects.toThrow()
    check.mockReturnValueOnce('limit')
    await expect(coding.resume(session,id)).rejects.toThrow(/예산/)
    expect(runCoding).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
    expect(coding.resumable(session)).toEqual([id])
    vi.mocked(git).mockResolvedValueOnce('new')
    await expect(coding.resume(session,id)).rejects.toThrow()
    expect(runCoding).not.toHaveBeenCalled()
    const result=await Promise.allSettled([coding.resume(session,id),coding.resume(session,id)])
    expect(result.filter(row=>row.status==='fulfilled')).toHaveLength(1)
    expect(runCoding).toHaveBeenCalledTimes(1)
    expect(generate).not.toHaveBeenCalled()
    expect(coding.resumable(session)).toEqual([])
    await expect(coding.resume(session,id)).rejects.toThrow()
  }))

it.each(['recover','limit','offline','permission','budget','shutdown'] as const)(
  'bounds pre-launch retries while an independent edit completes offline (%s)', scenario =>
  fixture(false, async ({coding,decisions,record,online,runs,check,shutdown})=>{
    const recover = scenario === 'recover'
    let connected = false
    online.mockImplementation(()=>connected)
    const attempts: string[] = []
    vi.mocked(runCoding).mockReset().mockImplementation(async (_model,_cwd,prompt,_signal,report)=>{
      attempts.push(prompt)
      if (prompt===a.prompt && (!recover || attempts.filter(p=>p===a.prompt).length<3))
        throw Object.assign(new Error('temporary'),{code:'SPAWN_NOT_STARTED'})
      report?.({ tokens: prompt === a.prompt ? 43 : 0 })
    })
    const job = coding.plan('p','root')
    const result = recover ? job : expect(job).rejects.toThrow('CLI 편집 실패')
    await vi.waitFor(()=>expect(decisions.list('s')).toHaveLength(1))
    decisions.respond('s',decisions.list('s')[0].id,'approve')
    const edits = ()=>decisions.list('s').filter(row=>row.kind==='execution')
    await vi.waitFor(()=>expect(edits()).toHaveLength(2))
    // Advance local backoff instantly and park the connectivity check until the sibling finishes.
    const clock = vi.spyOn(Date,'now').mockReturnValue(Date.now())
    let waitingForNetwork = false
    let release!: () => void
    const offline = new Promise<void>(resolve=>{ release = resolve })
    const wait = vi.mocked(delay).mockImplementation(async (ms=0)=>{
      if (online.mock.calls.length && !connected) {
        waitingForNetwork = true
        await offline
      }
      clock.mockReturnValue(Date.now()+ms)
    })
    try {
      for (const row of edits()) decisions.respond('s',row.id,'approve')
      await vi.waitFor(()=>{
        expect(waitingForNetwork).toBe(true)
        expect(runs.list().some(row=>row.id!=='root' && row.status==='completed')).toBe(true)
      })
      expect([...attempts].sort()).toEqual([a.prompt,b.prompt])
      connected = true
      if (scenario === 'offline') online.mockReturnValueOnce(true).mockReturnValue(false)
      if (scenario === 'shutdown') shutdown.abort()
      if (scenario === 'budget') check.mockReturnValue('limit')
      if (scenario === 'permission') {
        // The preset can change while the approved base commit is being checked.
        vi.mocked(git).mockImplementationOnce(async () => {
          const policy = decisions.settings('p')
          decisions.saveSettings('p',{...policy,presets:{...policy.presets,openai:'fullAccess'}})
          return 'old'
        })
      }
      release()
      await result
    } finally {
      release()
      wait.mockReset()
      clock.mockRestore()
    }
    if (scenario !== 'limit' && !recover) {
      expect(attempts.sort()).toEqual([a.prompt,b.prompt])
      expect(record.mock.calls.some(([row])=>row.attribution.kind==='retry')).toBe(false)
      if (scenario === 'permission') expect(decisions.settings('p').presets.openai).toBe('fullAccess')
      return
    }
    expect(attempts.sort()).toEqual([a.prompt,a.prompt,a.prompt,b.prompt])
    expect(runs.list().filter(row=>row.id!=='root').map(row=>row.status).sort())
      .toEqual(['completed',recover?'completed':'failed'])
    expect(record).toHaveBeenCalledTimes(recover?3:2)
    expect(record.mock.calls.filter(([row]) => row.tokens === 43)).toHaveLength(recover ? 1 : 0)
    expect(record.mock.calls.some(([row]) => row.tokens === 0 && row.attribution.kind === 'child')).toBe(true)
    expect(record.mock.calls.filter(([row])=>row.attribution.kind==='retry').map(([row])=>row.attribution))
      .toEqual(recover?[{requestId:'root',kind:'retry',success:true}]:[])
    expect(decisions.list('s').filter(row=>row.reason==='재시도 한도 도달')).toHaveLength(recover?0:1)
    }, scenario === 'permission'))
