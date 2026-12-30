import type { TokenBreakdown } from '../../metrics/dto/usage'
import { ExecutionBlocked } from '../../execution/service/executionGuard'
import { setTimeout as delay } from 'node:timers/promises'
import { runVerification } from '../../../infrastructure/security/verificationRunner'
import { reviewEdit, type ReviewSetup } from './codingReview'
import { runRetry } from '../../execution/service/retryService'
import type { Registration } from '../../execution/dto/run'
import { parsePlan, planPrompt } from '../domain/plan'
import type { Task } from '../dto/task'
import type { DecisionRequest } from "../../decision/dto/decision"
import { permissionFor, selectModel } from '../../decision/domain/policy'
import type { DecisionStore } from '../../decision/service/decisionService'
import { randomUUID } from 'node:crypto'
import { runCoding } from '../../../infrastructure/llm/coding'
import { git, isRepository } from '../../../infrastructure/git/worktrees'
import type { createRuns } from '../../execution/service/executionService'
import type { createProjects } from '../../project/service/projectService'
import type { createBudget } from '../../budget/service/budgetService'
import type { createMetrics } from '../../metrics/service/metricsService'
import type { Model } from '../../model/dto/model'

type Recovery = ReturnType<DecisionStore['pendingCoding']> & { id:string }
type Request = { recovery?:Recovery; expectedBase?:string; checkSelection?: () => void; project: string; rootId: string; directory: string; model: Model; prompt: string; planned?: boolean; automatic?: boolean; interruption?: AbortSignal }
type Approval = Request & { runId: string; preset: string }

export function createCodingService(
  runs: ReturnType<typeof createRuns>, projects: Pick<ReturnType<typeof createProjects>, 'resolveWorkspace'>,
  models: () => Model[], budget: Pick<ReturnType<typeof createBudget>, 'check'>, metrics: Pick<ReturnType<typeof createMetrics>, 'record'>,
  decisions: DecisionStore, shutdown: AbortSignal,
  generate?: (modelId: string, prompt: string, signal: AbortSignal) => Promise<{ text: string; breakdown?: TokenBreakdown; tokens: number | null }>,
  compare?: (project: string, registration: Registration) => Pick<DecisionRequest, 'requiredDifficulty' | 'recommendations'> | undefined,
  reviewSetup?: (runId:string) => ReviewSetup | undefined,
  verification?: {settings: ReturnType<typeof createProjects>['getVerification']; storageRoot:string},
  online: () => boolean = () => false
) {
  // Recovery is restricted to approvals left behind by an earlier process.
  const existing = new Set<string>()
  for (const session of new Set(runs.list().map(run=>run.sessionId))) {
    if (!session) continue
    try {
      for (const row of decisions.list(session)) if (row.status === 'approved' || row.status === 'waiting') existing.add(row.id)
    } catch { /* Legacy sessions without a project cannot be resumed. */ }
  }
  async function head(directory:string) {
    return (await git(directory,['rev-parse','--verify','HEAD^{commit}'])).trim()
  }
  const pending = new Map<string, Request>()
  const approved = new Map<string, Approval>()
  const failures = new Map<string, string>()
  function validate(input: Request) {
    shutdown.throwIfAborted()
    input.interruption?.throwIfAborted()
    input.checkSelection?.()
    const { project, rootId, directory, model } = input
    if (projects.resolveWorkspace(project, '.') !== directory) throw new Error('작업 폴더가 변경되었습니다.')
    const current = models().find(item => item.id === model.id)
    if (!current || current.mode !== 'cli' || current.provider !== model.provider || current.model !== model.model)
      throw new Error('CLI 모델을 다시 선택하세요.')
    if (input.planned || input.interruption || input.recovery) {
      const policy = decisions.settings(project)
      if (policy.selfDrive !== input.automatic || (policy.selfDrive && !policy.allowedModelIds.includes(model.id)))
        throw new Error('Self Drive 설정과 프로젝트 허용 모델을 확인하세요.')
    }
    if (budget.check(project, rootId, 'cli')) throw new Error('작업 예산과 미확인 사용량을 확인하세요.')
  }
  const queue = runs.coordinate({
    async relay() { throw new Error('단일 편집 요청입니다.') },
    async decide() { throw new Error('추가 판단은 별도 승인이 필요합니다.') },
    async execute({ task, cwd, base, runId, sessionId }, send, report) {
      const input = approved.get(task.id)
      approved.delete(task.id)
      if (!input || !cwd || input.runId !== runId || cwd === input.directory) throw new Error('격리 또는 승인 확인 실패')
      validate(input)
      if (input.expectedBase && input.expectedBase !== base) throw new Error('승인한 기준 커밋이 변경되었습니다.')
      if (decisions.settings(input.project).presets[input.model.provider] !== input.preset)
        throw new Error('권한 설정이 변경되었습니다.')
      const { model, project, prompt } = input
      const signal = AbortSignal.any([input.interruption ?? shutdown, AbortSignal.timeout((model.timeoutSeconds ?? 120) * 1000)])
      let createdAt = Date.now()
      let editUsage: { breakdown?: TokenBreakdown; tokens: number | null } = { tokens: null }
      let retried = false
      let success = false
      let started = false
      async function attempt(number: number) {
        retried = number > 0
        started = true
        createdAt = Date.now()
        try {
          await runCoding(model, cwd!, prompt, signal, usage => { editUsage = usage; report?.(usage.tokens) })
          success = true
          return null
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : undefined
          const safe = code === 'SPAWN_NOT_STARTED'
          if (safe) started = false
          const failure: import('../../execution/domain/retry').CliFailure =
            code === 'AUTHENTICATION' ? 'authentication' : code === 'BUDGET' ? 'budget' : 'transient'
          return {
            failure, retryAt: safe ? Date.now() + 250 * (number + 1) : 0,
            checks: {
              online: () => safe && online(),
              waitOnline: async () => {
                for (let i = 0; safe && i < 10 && !online(); i++) await delay(200, undefined, { signal })
              },
              waitUntil: async (until:number) => { await delay(Math.max(0, until - Date.now()), undefined, { signal }) },
              lookup: async () => safe ? 'not-started' as const : 'unknown' as const
            }
          }
        }
      }
      try {
        const failed = await attempt(0)
        if (failed && await runRetry({
          sessionId, runId, modelId: model.id, decisions, signal: input.interruption ?? shutdown,
          authorize: async () => {
            try {
              signal.throwIfAborted()
              validate(input)
              if (input.expectedBase && await head(input.directory) !== input.expectedBase) return false
              return decisions.settings(project).presets[model.provider] === input.preset
            } catch { return false }
          },
          withinBudget: () => !budget.check(project,input.rootId,'cli'),
          isolated: () => cwd !== input.directory && !signal.aborted
        }, {
          save: (_, decision) => {
            if (decision.action !== 'retry') return
            validate(input)
            if (!online()) throw new ExecutionBlocked('네트워크 연결 확인 필요')
            if (decisions.settings(project).presets[model.provider] !== input.preset)
              throw new ExecutionBlocked('권한 설정이 변경되었습니다.')
          }, attempt
        }, failed) !== 'completed') throw new Error('편집 중단')
      } catch {
        failures.set(task.id, model.provider === 'gemini'
          ? 'Gemini CLI 편집 실패 · 기존 로그인 파일을 확인하세요. 추가 설정 접근과 인증 갱신 쓰기는 차단됩니다.'
          : 'CLI 편집 실패 · 설치와 로그인 및 격리 권한을 확인하세요.')
        await send({kind:'error', text:'격리 편집 실패'})
        throw new Error('편집 실패')
      } finally {
        if (started) metrics.record({ attribution:{requestId:input.rootId,kind:retried?'retry':'child',success},
          callId: task.id, project, runId, modelId: model.id, provider: model.provider,
          createdAt, mode: 'cli', ...editUsage, subscriptionUnits: null })
        budget.check(project, input.rootId, 'cli')
      }
      let outcome = '검증 명령 미설정'
      try {
        const setting = verification?.settings(project)
        if (setting?.enabled && verification) {
          if (!base) throw new Error('격리 기준 커밋이 없습니다.')
          const signal = input.interruption ?? shutdown
          const {file,args} = setting
          const command = {file,args,cwd,base,root:input.directory,storageRoot:verification.storageRoot}
          await runVerification(command, async () => {
            const confirm = () => {
              validate(input)
              if (decisions.settings(project).presets[model.provider] !== input.preset ||
                  JSON.stringify(verification.settings(project)) !== JSON.stringify(setting))
                throw new Error('검증 설정이나 권한이 바뀌었습니다.')
            }
            confirm()
            const id = randomUUID()
            const reason = [project,runId,cwd,JSON.stringify([file,...args]),'격리 폴더에서 읽기 전용으로 실행합니다.'].join(' · ')
            const action = {kind:'execution',action:'command',reason} as const
            const binding = {ownerKey:randomUUID(),project,prompt:reason,modelId:model.id,provider:model.provider,mode:model.mode}
            const [record] = decisions.receive(sessionId,id,'검증 명령 실행',action,model.id,binding)
            if (record.status === 'automatic') return true
            if (record.status !== 'waiting' || !await decisions.waitForApproval(sessionId,id,signal)) return false
            confirm()
            decisions.claimContinuation(sessionId,id,action,model.id,binding)
            return true
          }, signal)
          outcome = '검증 명령 통과'
        } else if (setting) outcome = '검증 꺼짐'
      } catch {
        const message = '검증 명령 실패 또는 중단 · 격리 변경을 보존합니다.'
        failures.set(task.id,message)
        await send({kind:'error',text:message})
        throw new Error(message)
      }
      const verdict = await reviewEdit(reviewSetup?.(runId))
      if (verdict === 'stopped') {
        failures.set(task.id, '검수 중단 · 결정사항을 확인하세요.')
        await send({kind:'error', text:'검수 중단'})
        throw new Error('검수 중단')
      }
      await send({kind:'completed', text:verdict === 'pending'
        ? '격리 편집 완료 · ' + outcome + ' · 메인 검수 보류' : '격리 편집 및 메인 검수 완료'})
    }
  }, undefined, {
    projects,
    resumeId: id => pending.get(id)?.recovery?.kind === 'edit' ? pending.get(id)?.recovery?.id : undefined,
    selectedModel: id => pending.get(id)?.model.id,
    async approve({ task, runId, sessionId }, directory, reportWaiting) {
      const request = pending.get(task.id)
      if (!request || !runId || directory !== request.directory || !await isRepository(directory)) return false
      validate(request)
      const preset = decisions.settings(request.project).presets[request.model.provider]
      const permission = permissionFor(request.model.provider, preset, 'edit')
      if (permission === 'unsupported') return false
      const input = { ...request, runId, preset }
      if (request.recovery?.kind === 'edit') {
        if (request.recovery.id !== runId || request.recovery.preset !== preset) return false
        approved.set(task.id,input)
        return true
      }
      const action = {kind:'execution', action:'edit',
        reason: [request.project, directory, request.model.model, ...(request.planned || request.interruption ? [request.prompt] : []), '원본 요청 ' + request.rootId,
          '격리 폴더에서만 편집하며 원본 반영은 별도로 선택합니다.'].join(' · ')} as const
      const original = runs.list().find(item=>item.id===request.rootId)
      if (!original?.prompt) return false
      const binding = {ownerKey: randomUUID(), project: request.project, prompt: original.prompt,
        modelId: request.model.id, provider: request.model.provider, mode: request.model.mode}
      const owner = verification && permission === 'waiting' ? {
        kind:'edit' as const,rootId:request.rootId,directory,base:await head(directory),preset,
        modelName:request.model.model,automatic:request.automatic,plan:[{...task,dependsOn:[]}],
        sourceId:runs.registrations(request.project).find(item=>item.id===request.rootId)?.sourceId
      } : undefined
      validate(input)
      if (owner) input.expectedBase = owner.base
      const [record] = decisions.receive(sessionId, runId, 'CLI 격리 편집 · ' + runId, action, request.model.id, binding, owner)
      if (permission === 'waiting') {
        if (record.status !== 'waiting') return false
        reportWaiting()
        if (!await decisions.waitForApproval(sessionId, runId, request.interruption ?? shutdown)) {
          failures.set(task.id, '편집 승인을 취소했습니다.')
          return false
        }
        validate(input)
        decisions.claimContinuation(sessionId, runId, action, request.model.id, binding)
      } else if (record.status !== 'automatic') return false
      validate(input)
      approved.set(task.id, input)
      return true
    }
  })
  async function propose(request: Request, sessionId: string): Promise<Task[]> {
    const { model, rootId, project, prompt } = request
    if (!generate || !await isRepository(request.directory)) throw new Error('계획 생성 환경을 확인하세요.')
    validate(request)
    const id = randomUUID()
    const createdAt = Date.now()
    const instruction = planPrompt(prompt)
    let breakdown: TokenBreakdown | undefined
    let tokens: number | null = null
    let success = false
    let raw: string
    try {
      const result = await generate(model.id, instruction, shutdown)
      breakdown = result.breakdown
      tokens = result.tokens
      raw = result.text
      success = true
    } finally {
      metrics.record({ attribution:{requestId:rootId,kind:'child',success}, callId:id, project, runId:rootId, modelId:model.id, provider:model.provider,
        createdAt, mode:'cli', breakdown, tokens, subscriptionUnits:null })
      budget.check(project, rootId, 'cli')
    }
    validate(request)
    const tasks = parsePlan(raw)
    const action = { kind:'decision', reason: [
      '원본 요청 ' + rootId, model.model, '검증된 계획입니다. 승인 시 각 작업의 실행 권한을 따로 확인합니다.',
      '선행 작업의 성공 여부만 확인합니다. 각 작업은 원본에서 따로 시작하며 선행 변경과 출력을 받지 않습니다. 합류 성공은 통합 검증을 뜻하지 않습니다.',
      ...tasks.map(task => JSON.stringify(task))
    ].join('\n') } as const
    const binding = {ownerKey:randomUUID(), project, prompt, modelId:model.id, provider:model.provider, mode:model.mode}
    const owner = verification && !request.automatic ? {
      kind:'plan' as const,rootId,directory:request.directory,base:await head(request.directory),
      modelName:model.model,automatic:request.automatic,plan:tasks,
      sourceId:runs.registrations(project).find(item=>item.id===rootId)?.sourceId
    } : undefined
    validate(request)
    const [record] = decisions.receive(sessionId, id, '하위 작업 계획 확인', action, model.id, binding, owner)
    if (record.status === 'waiting') {
      if (!await decisions.waitForApproval(sessionId, id, shutdown)) throw new Error('작업 계획을 취소했습니다.')
      validate(request)
      decisions.claimContinuation(sessionId, id, action, model.id, binding)
    } else if (record.status !== 'automatic') throw new Error('계획 승인을 확인하세요.')
    validate(request)
    return identify(tasks)
  }
  function identify(tasks: Task[]) {
    const ids = new Map(tasks.map(task => [task.id, randomUUID()]))
    return tasks.map(task => ({ id:ids.get(task.id)!, prompt:task.prompt,
      dependsOn:task.dependsOn.map(parent => ids.get(parent)!) }))
  }

  function identifyEdit(plan: Recovery['plan'], name:string) {
    const tasks = parsePlan(JSON.stringify({tasks:plan}))
    if (tasks.length !== 1 || tasks[0].id !== name || tasks[0].dependsOn.length) throw new Error('편집 단계가 변경되었습니다.')
    return tasks
  }

  const active = new Set<string>()
  const tails = new Map<string, Promise<void>>()
  async function edit(project: string, rootId: string, planned: boolean, registration?: Registration, interruption?: AbortSignal, recovery?:Recovery) {
    const root = runs.list().find(row => row.id === rootId && row.project === project)
    if (!root?.sessionId || root.status !== 'completed' || (root.messageId ?? root.id) !== rootId)
      throw new Error('완료된 원본 요청을 선택하세요.')
    if (registration) {
      const source = runs.list().find(row => row.id === registration.sourceId && row.project === project)
      if (!source || source.sessionId !== root.sessionId || source.provider !== root.provider)
        throw new Error('원래 대화와 공급자가 달라 편집을 보류했습니다.')
    }
    if (active.has(rootId)) throw new Error('이미 편집을 요청했습니다.')
    const model = models().find(item => item.id === root.modelId)
    if (!model || model.provider !== root.provider || model.model !== root.modelName)
      throw new Error('CLI 모델로 새 대화를 진행한 후 편집하세요.')
    const directory = projects.resolveWorkspace(project, '.')
    const request: Request = { project, rootId, directory, model, prompt: recovery?.binding.prompt ?? registration?.prompt ?? root.prompt, planned, interruption,
      recovery,expectedBase:recovery?.base,
      automatic: decisions.settings(project).selfDrive }
    const sessionId = root.sessionId
    active.add(rootId)
    const previous = tails.get(project) ?? Promise.resolve()
    const job = previous.then(async () => {
      interruption?.throwIfAborted()
      shutdown.throwIfAborted()
      if (registration) {
        const candidates = () => {
          const policy = decisions.settings(project)
          const data = compare?.(project, registration)
          const eligible = models().filter(m => m.mode === 'cli' &&
            (m.provider === root.provider || runs.allowsHistory(sessionId, m.provider)))
          const action: DecisionRequest = { kind:'model', requiredDifficulty:data?.requiredDifficulty,
            recommendations:data?.recommendations?.filter(r => eligible.some(m => m.id === r.modelId)) }
          const choice = selectModel(action, {selfDrive:true, allowedModelIds:policy.selfDrive
            ? policy.allowedModelIds : eligible.map(m => m.id)}, root.modelId, eligible.map(m => m.id))
          return { policy, action, selected:eligible.find(m => m.id === choice.modelId) }
        }
        const {policy, action, selected} = candidates()
        if (policy.selfDrive !== request.automatic) throw new Error('Self Drive 설정이 변경되었습니다.')
        if (policy.selfDrive || (selected && selected.id !== root.modelId)) {
          const id = 'model-' + registration.sourceId
          action.reason = selected ? '작업 모델 변경 · ' + selected.model :
            !policy.allowedModelIds.length ? '허용 모델 목록이 비어 있습니다. 프로젝트의 허용 모델을 선택하세요.' :
            '난이도·능력·예상 비용 정보가 미제공이거나 조건에 맞는 허용 모델이 없어 자동 선택을 보류했습니다.'
          const binding = selected && {ownerKey:randomUUID(), project, prompt:request.prompt,
            modelId:selected.id, provider:selected.provider, mode:selected.mode}
          const [record] = decisions.receive(sessionId, id, '작업 모델 선택', action, selected?.id ?? root.modelId, binding)
          if (!selected || !binding) throw new Error(action.reason)
          request.model = selected
          request.checkSelection = () => {
            if (candidates().selected?.id !== selected.id) throw new Error('모델 선택 조건이 변경되었습니다.')
          }
          if (!policy.selfDrive) {
            if (record.status !== 'waiting' || !await decisions.waitForApproval(sessionId,id,interruption ?? shutdown))
              throw new Error('모델 변경을 취소했습니다.')
            validate(request)
            decisions.claimContinuation(sessionId,id,action,selected.id,binding)
          } else if (record.status !== 'automatic' || record.modelId !== selected.id)
            throw new Error('자동 모델 선택을 확인하세요.')
        }
      }
      validate(request)
      let tasks: Task[]
      if (recovery) {
        const {id,base,binding,action} = recovery
        const changed = () => new Error('원 요청이나 승인 조건이 달라 재개할 수 없습니다.')
        if (binding.prompt !== root.prompt || recovery.directory !== directory || recovery.modelName !== model.model || binding.modelId !== model.id ||
          binding.provider !== model.provider || binding.project !== project || recovery.automatic !== request.automatic ||
          !existing.has(id) || await head(directory) !== base) throw changed()
        if (recovery.kind === 'plan') {
          tasks = identify(parsePlan(JSON.stringify({tasks:recovery.plan})))
        } else {
          const prior = runs.list().find(item=>item.id===id && item.sessionId===sessionId && item.project===project)
          if (!prior || prior.status !== 'cancelled' || prior.steps.length!==1 || prior.messageId!==rootId ||
              prior.modelId!==model.id || prior.revisionId!==recovery.sourceId || await runs.reviewChanges(project,id) ||
              recovery.preset!==decisions.settings(project).presets[model.provider]) throw changed()
          tasks = identifyEdit(recovery.plan,prior.steps[0].name)
        }
        validate(request)
        if (runs.registrations(project).find(item=>item.id===rootId)?.sourceId !== recovery.sourceId) throw changed()
        decisions.claimContinuation(sessionId,id,action,model.id,binding)
        existing.delete(id)
      } else tasks = planned ? await propose(request, sessionId) : [{ id:randomUUID(), prompt:request.prompt, dependsOn:[] }]
      for (const task of tasks) pending.set(task.id, { ...request, prompt:task.prompt })
      try {
        const states = await queue.enqueue({ project, sessionId, messageId:rootId, tasks })
        const failed = tasks.find(task => states.get(task.id) !== 'completed')
        if (failed) throw new Error(failures.get(failed.id) ?? '편집을 중단했습니다. Git 루트, 격리 환경과 예산을 확인하세요.')
      } finally {
        for (const {id} of tasks) {
          pending.delete(id)
          approved.delete(id)
          failures.delete(id)
        }
      }
    })
    const tail = job.catch(() => {})
    tails.set(project, tail)
    try { await job } finally {
      active.delete(rootId)
      if (tails.get(project) === tail) tails.delete(project)
    }
  }

  const waiting = new Map<string,Map<string,Registration>>()
  const current = new Map<string,{id:string,controller:AbortController}>()
  function dispatch(project:string, task:Registration) {
    if(shutdown.aborted)return
    const pendingTasks=waiting.get(project) ?? new Map<string,Registration>()
    waiting.set(project,pendingTasks)
    pendingTasks.set(task.id,task)
    const executing=current.get(project)
    if(executing) {
      if(executing.id===task.id) executing.controller.abort()
      return
    }
    const job=pump(project,pendingTasks)
    jobs.add(job)
    void job.catch(()=>console.error('등록 작업 상태를 저장하지 못했습니다.')).finally(()=>jobs.delete(job))
  }

  async function pump(project:string, tasks:Map<string,Registration>) {
    try {
      for(const task of tasks.values()) {
        if(shutdown.aborted)break
        tasks.delete(task.id)
        const controller=new AbortController()
        current.set(project,{id:task.id,controller})
        if(!runs.updateTask(project,task,'running'))continue
        try {
          await edit(project,task.id,false,task,AbortSignal.any([shutdown,controller.signal]))
          runs.updateTask(project,task,'review')
        } catch(error) {
          runs.updateTask(project,task,'held',error instanceof Error ? error.message : '편집을 보류했습니다.')
        }
      }
    } finally {
      current.delete(project)
      waiting.delete(project)
    }
  }

  const jobs = new Set<Promise<void>>()
  async function submit(project: string, rootId: string, planned: boolean) {
    shutdown.throwIfAborted()
    const job = edit(project, rootId, planned)
    jobs.add(job)
    try { await job } finally { jobs.delete(job) }
  }
  function recoverable(sessionId:string, id:string) {
    if (!existing.has(id)) return
    try {
      const saved = decisions.pendingCoding(sessionId,id)
      if (runs.list().some(run=>run.id===saved.rootId && run.sessionId===sessionId && run.project===saved.binding.project))
        return {...saved,id}
    } catch { /* No verifiable, unconsumed approval. */ }
  }
  return {
    resumable(sessionId:string) {
      return decisions.list(sessionId).filter(row=>recoverable(sessionId,row.id)).map(row=>row.id)
    },
    async resume(sessionId:string,id:string) {
      shutdown.throwIfAborted()
      const owner = recoverable(sessionId,id)
      if (!owner) throw new Error('재개할 승인을 확인하세요.')
      const job = edit(owner.binding.project,owner.rootId,owner.kind==='plan',undefined,undefined,owner)
      jobs.add(job)
      try { await job } finally { jobs.delete(job) }
    },
    dispatch,
    pendingReports: queue.pendingReports,
    markProcessed: queue.markProcessed,
    request: (project: string, rootId: string) => submit(project, rootId, false),
    plan: (project: string, rootId: string) => submit(project, rootId, true),
    async drain() { await Promise.allSettled([...jobs]) }
  }
}
