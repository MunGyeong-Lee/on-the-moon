import { createHash } from 'node:crypto'
import type { Provider } from '../../model/dto/model'
import type { DecisionRequest, DecisionResult, ProjectPolicy } from '../dto/decision'
import { permissionFor, selectModel } from '../domain/policy'
import type { DatabaseSync } from 'node:sqlite'
import type { AiRequestBinding, DecisionAnswer, DecisionSettings } from '../dto/decision'
import { answeredStatus, decisionRecords } from '../domain/state'
import { createDecisionRepository } from '../repository/decisionRepository'

export function createDecisionService(policyFor: (project: string) => ProjectPolicy = () => ({})) {
  function evaluate(project: string, request: DecisionRequest, currentModelId: string,
    models: readonly { id: string; provider: Provider }[]): DecisionResult {
    const policy = policyFor(project)
    const selection = selectModel(request, policy, currentModelId, models.map(model => model.id))
    const model = models.find(candidate => candidate.id === selection.modelId)
    if (selection.decision === 'ready' && !model) return { decision: 'configure', permission: 'waiting' }
    const requiresPermission = request.kind === 'execution' || request.action !== undefined
    if (!requiresPermission) return { ...selection, permission: 'allowed' }
    const permission = model ? permissionFor(model.provider, policy.preset, request.action) : 'waiting'
    return { ...selection, permission }
  }

  return { evaluate }
}


type CodingOwner = {
  kind: 'edit' | 'plan'; rootId: string; directory: string; base: string
  modelName?: string; automatic?: boolean; preset?: string; sourceId?: string
  plan?: readonly {id:string; prompt:string; dependsOn:string[]}[]
}
type CodingRequest = CodingOwner & { binding: AiRequestBinding; action: DecisionRequest }

type RegisteredModels = readonly { id: string; provider: Provider }[]

export function createDecisionStore(db: DatabaseSync, models: () => RegisteredModels,
  changed: (sessionId: string) => void = () => {}) {
  const repository = createDecisionRepository(db)
  function settings(project: string): DecisionSettings {
    return repository.read(project) ?? {
      selfDrive: false, allowedModelIds: [], presets: { openai: 'ask', anthropic: 'ask', gemini: 'ask' }
    }
  }

  function saveSettings(project: string, input: DecisionSettings) {
    repository.read(project)
    const registered = new Set(models().map(model => model.id))
    const providers: Provider[] = ['openai', 'anthropic', 'gemini']
    if (typeof input?.selfDrive !== 'boolean' || !Array.isArray(input.allowedModelIds)
      || input.allowedModelIds.some(id => !registered.has(id))
      || new Set(input.allowedModelIds).size !== input.allowedModelIds.length
      || !input.presets || Object.keys(input.presets).length !== providers.length
      || providers.some(provider => typeof input.presets[provider] !== 'string'
        || permissionFor(provider, input.presets[provider]) === 'unsupported'))
      throw new Error('잘못된 프로젝트 결정 설정입니다.')
    const { selfDrive, allowedModelIds, presets } = input
    repository.save(project, { selfDrive, allowedModelIds, presets })
    return settings(project)
  }

  function evaluate(project: string, request: DecisionRequest, currentModelId: string, registered: RegisteredModels) {
    const policy = settings(project)
    const selection = selectModel(request, policy, currentModelId, registered.map(model => model.id))
    const provider = registered.find(model => model.id === selection.modelId)?.provider
    const preset = provider ? policy.presets[provider] : 'ask'
    return createDecisionService(() => ({ ...policy, preset })).evaluate(project, request, currentModelId, registered)
  }

  function list(sessionId: string) {
    repository.project(sessionId)
    return repository.records(sessionId)
  }

  function explain(sessionId: string, id: string) {
    const record = list(sessionId).find(item => item.id === id)
    if (!record) throw new Error('결정을 찾을 수 없습니다.')
    return record
  }

  const owners = new Map<string, (accepted: boolean) => void>()
  function waitForApproval(sessionId: string, id: string, signal: AbortSignal) {
    if (owners.has(id) || explain(sessionId, id).status !== 'waiting')
      throw new Error('승인 대기 요청을 확인하세요.')
    return new Promise<boolean>((resolve, reject) => {
      function finish(accepted: boolean) {
        signal.removeEventListener('abort', cancel)
        owners.delete(id)
        resolve(accepted)
      }
      function cancel() {
        try {
          repository.update(sessionId, id, 'cancelled')
          finish(false)
        } catch (error) {
          owners.delete(id)
          reject(error)
        }
      }
      owners.set(id, finish)
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, {once:true})
    })
  }

  function respond(sessionId: string, id: string, answer: DecisionAnswer) {
    const record = explain(sessionId, id)
    const status = answeredStatus(record, answer)
    repository.update(sessionId, id, status)
    owners.get(id)?.(status === 'approved')
    changed(sessionId)
    return { ...record, status }
  }

  // Bind approval to the original inputs without storing the conversation prompt.
  function fingerprint(sessionId: string, request: DecisionRequest, currentModelId: string, input: AiRequestBinding) {
    return createHash('sha256').update(JSON.stringify([
      sessionId, input.ownerKey, input.project, currentModelId, input.modelId, input.provider, input.mode, input.prompt,
      request.kind, request.action, request.reason, request.requiredDifficulty,
      request.recommendations?.map(candidate => [candidate.modelId, candidate.capability, candidate.cost])
    ])).digest('hex')
  }

  function checkContinuation(sessionId: string, id: string, request: DecisionRequest,
    currentModelId: string, input: AiRequestBinding) {
    const project = repository.project(sessionId)
    const records = repository.records(sessionId, id)
    const registered = models()
    const result = evaluate(project, request, currentModelId, registered)
    const model = registered.find(item => item.id === input.modelId)
    const approved = (kind: DecisionRequest['kind']) =>
      records.some(record => record.kind === kind && record.status === 'approved')
    if (!input.ownerKey || project !== input.project || model?.provider !== input.provider
      || (result.modelId ?? currentModelId) !== input.modelId
      || result.decision === 'configure' || result.permission === 'unsupported'
      || (result.decision === 'waiting' && !approved(request.kind))
      || (result.permission === 'waiting' && !approved('execution'))
      || !records.length || records.some(record => record.kind === 'configure'
        || !['automatic', 'approved'].includes(record.status)))
      throw new Error('승인 또는 현재 실행 정책을 확인하세요.')
  }

  function claimContinuation(sessionId: string, id: string, request: DecisionRequest,
    currentModelId: string, input: AiRequestBinding) {
    checkContinuation(sessionId, id, request, currentModelId, input)
    repository.claim(sessionId, id, fingerprint(sessionId, request, currentModelId, input))
  }

  function codingDigest(sessionId: string, id: string, payload: string) {
    return createHash('sha256').update(JSON.stringify([sessionId, id, payload])).digest('hex')
  }

  function validateCoding(owner: CodingRequest, project: string, modelId: string) {
    const { binding, action, kind, rootId, directory, base } = owner
    if (!binding || !action || binding.mode !== 'cli' || binding.project !== project || binding.modelId !== modelId
      || ![rootId, directory, base, binding.ownerKey, binding.prompt, modelId].every(v => typeof v === 'string' && v.trim())
      || !['openai', 'anthropic', 'gemini'].includes(binding.provider)
      || !(kind === 'edit' && action.kind === 'execution' && action.action === 'edit'
        || kind === 'plan' && action.kind === 'decision' && action.action === undefined))
      throw new Error('편집 또는 계획 승인 정보를 확인하세요.')
  }

  // Main process only. Reading an approval neither claims it nor starts a call.
  function pendingCoding(sessionId: string, id: string): CodingRequest {
    const row = repository.pendingCoding(sessionId, id)
    if (!row || typeof row.payload !== 'string' || codingDigest(sessionId, id, row.payload) !== row.digest)
      throw new Error('미소비 편집 또는 계획 승인을 확인할 수 없습니다.')
    const owner: CodingRequest = JSON.parse(row.payload)
    validateCoding(owner, repository.project(sessionId), owner.binding.modelId)
    if (row.kind !== owner.action.kind || (row.modelId !== null && row.modelId !== owner.binding.modelId)
      || row.fingerprint !== fingerprint(sessionId, owner.action, owner.binding.modelId, owner.binding))
      throw new Error('승인된 원본 요청과 일치하지 않습니다.')
    return owner
  }

  function receive(sessionId: string, id: string, title: string, request: DecisionRequest, currentModelId: string,
    input?: AiRequestBinding, owner?: 'ai' | CodingOwner) {
    const project = repository.project(sessionId)
    if (!id.trim() || !title.trim() || !['decision', 'model', 'execution'].includes(request.kind)
      || (request.kind === 'execution' && !request.action)
      || (request.action !== undefined && !['tool', 'edit', 'file', 'command'].includes(request.action)))
      throw new Error('잘못된 결정 요청입니다.')
    const existing = repository.records(sessionId, id)
    if (existing.length) return existing
    const result = evaluate(project, request, currentModelId, models())
    const records = decisionRecords(sessionId, id, title, request, result)
    const waiting = records.some(record => record.status === 'waiting' && record.kind !== 'configure')
    let coding: { payload: string; digest: string } | undefined
    if (owner && owner !== 'ai') {
      if (!input) throw new Error('승인 소유자가 없습니다.')
      const saved = { ...owner, binding: input, action: request }
      validateCoding(saved, project, currentModelId)
      if (waiting) {
        const payload = JSON.stringify(saved)
        coding = { payload, digest: codingDigest(sessionId, id, payload) }
      }
      // Public decision text can also contain the original edit prompt.
      const privateText = [input.prompt, input.ownerKey].flatMap(value =>
        [value, value.trim(), JSON.stringify(value.trim()).slice(1, -1)])
      for (const record of records) {
        for (const value of privateText) {
          record.title = record.title.replaceAll(value, '[비공개]')
          record.reason = record.reason.replaceAll(value, '[비공개]')
        }
      }
    }
    repository.insert(id, records, input && waiting ? fingerprint(sessionId, request, currentModelId, input) : undefined,
      owner === 'ai' ? input?.ownerKey : undefined, coding)
    changed(sessionId)
    return records
  }

  return { pendingCoding, aiOwner: repository.aiOwner, settings, saveSettings, evaluate, list, explain, respond, receive, waitForApproval, claimContinuation, checkContinuation }
}

export type DecisionStore = ReturnType<typeof createDecisionStore>
