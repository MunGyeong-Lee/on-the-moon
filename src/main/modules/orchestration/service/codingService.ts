import { permissionFor } from '../../decision/domain/policy'
import type { DecisionStore } from '../../decision/service/decisionService'
import { randomUUID } from 'node:crypto'
import { runCoding } from '../../../infrastructure/llm/coding'
import { isRepository } from '../../../infrastructure/git/worktrees'
import type { createRuns } from '../../execution/service/executionService'
import type { createProjects } from '../../project/service/projectService'
import type { createBudget } from '../../budget/service/budgetService'
import type { createMetrics } from '../../metrics/service/metricsService'
import type { Model } from '../../model/dto/model'

type Request = { project: string; rootId: string; directory: string; model: Model; prompt: string }
type Approval = Request & { runId: string; preset: string }

export function createCodingService(
  runs: ReturnType<typeof createRuns>, projects: Pick<ReturnType<typeof createProjects>, 'resolveWorkspace'>,
  models: () => Model[], budget: Pick<ReturnType<typeof createBudget>, 'check'>, metrics: Pick<ReturnType<typeof createMetrics>, 'record'>,
  decisions: DecisionStore, shutdown: AbortSignal
) {
  const pending = new Map<string, Request>()
  const approved = new Map<string, Approval>()
  const failures = new Map<string, string>()
  function validate(input: Request) {
    shutdown.throwIfAborted()
    const { project, rootId, directory, model } = input
    if (projects.resolveWorkspace(project, '.') !== directory) throw new Error('작업 폴더가 변경되었습니다.')
    const current = models().find(item => item.id === model.id)
    if (!current || current.mode !== 'cli' || current.provider !== model.provider || current.model !== model.model)
      throw new Error('CLI 모델을 다시 선택하세요.')
    if (budget.check(project, rootId, 'cli')) throw new Error('작업 예산과 미확인 사용량을 확인하세요.')
  }
  const queue = runs.coordinate({
    async relay() { throw new Error('단일 편집 요청입니다.') },
    async decide() { throw new Error('추가 판단은 별도 승인이 필요합니다.') },
    async execute({ task, cwd, runId }, send) {
      const input = approved.get(task.id)
      approved.delete(task.id)
      if (!input || !cwd || input.runId !== runId || cwd === input.directory) throw new Error('격리 또는 승인 확인 실패')
      validate(input)
      if (decisions.settings(input.project).presets[input.model.provider] !== input.preset)
        throw new Error('권한 설정이 변경되었습니다.')
      const { model, project, prompt } = input
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout((model.timeoutSeconds ?? 120) * 1000)])
      const createdAt = Date.now()
      try {
        await runCoding(model, cwd, prompt, signal)
      } catch {
        failures.set(task.id, 'CLI 편집 실패 · 설치와 로그인 및 격리 권한을 확인하세요.')
        await send({kind:'error', text:'격리 편집 실패'})
        throw new Error('편집 실패')
      } finally {
        metrics.record({ callId: task.id, project, runId, modelId: model.id, provider: model.provider,
          createdAt, mode: 'cli', tokens: null, subscriptionUnits: null })
        budget.check(project, input.rootId, 'cli')
      }
      await send({kind:'completed', text:'격리 편집 완료'})
    }
  }, undefined, {
    projects,
    async approve({ task, runId, sessionId }, directory, reportWaiting) {
      const request = pending.get(task.id)
      if (!request || !runId || directory !== request.directory || !await isRepository(directory)) return false
      validate(request)
      const preset = decisions.settings(request.project).presets[request.model.provider]
      const permission = permissionFor(request.model.provider, preset, 'edit')
      if (permission === 'unsupported') return false
      const input = { ...request, runId, preset }
      const action = {kind:'execution', action:'edit',
        reason: [request.project, directory, request.model.model, '원본 요청 ' + request.rootId,
          '격리 폴더에서만 편집하며 원본 반영은 별도로 선택합니다.'].join(' · ')} as const
      const binding = {ownerKey: randomUUID(), project: request.project, prompt: request.prompt,
        modelId: request.model.id, provider: request.model.provider, mode: request.model.mode}
      const [record] = decisions.receive(sessionId, runId, 'CLI 격리 편집 · ' + runId, action, request.model.id, binding)
      if (permission === 'waiting') {
        if (record.status !== 'waiting') return false
        reportWaiting()
        if (!await decisions.waitForApproval(sessionId, runId, shutdown)) {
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
  const active = new Set<string>()
  async function edit(project: string, rootId: string) {
    const root = runs.list().find(row => row.id === rootId && row.project === project)
    if (!root?.sessionId || root.status !== 'completed' || (root.messageId ?? root.id) !== rootId)
      throw new Error('완료된 원본 요청을 선택하세요.')
    if (active.has(rootId)) throw new Error('이미 편집을 요청했습니다.')
    const model = models().find(item => item.id === root.modelId)
    if (!model || model.provider !== root.provider || model.model !== root.modelName)
      throw new Error('CLI 모델로 새 대화를 진행한 후 편집하세요.')
    const directory = projects.resolveWorkspace(project, '.')
    const request = { project, rootId, directory, model, prompt: root.prompt }
    validate(request)
    const id = randomUUID()
    active.add(rootId)
    pending.set(id, request)
    try {
      const states = await queue.enqueue({ project, sessionId: root.sessionId, messageId: rootId,
        tasks: [{ id, prompt: root.prompt, dependsOn: [] }] })
      if (states.get(id) !== 'completed')
        throw new Error(failures.get(id) ?? '편집을 중단했습니다. Git 루트, 격리 환경과 예산을 확인하세요.')
    } finally {
      active.delete(rootId)
      pending.delete(id)
      approved.delete(id)
      failures.delete(id)
    }
  }

  const jobs = new Set<Promise<void>>()
  return {
    pendingReports: queue.pendingReports,
    markProcessed: queue.markProcessed,
    async request(project: string, rootId: string) {
      shutdown.throwIfAborted()
      const job = edit(project, rootId)
      jobs.add(job)
      try { await job } finally { jobs.delete(job) }
    },
    async drain() { await Promise.allSettled([...jobs]) }
  }
}
