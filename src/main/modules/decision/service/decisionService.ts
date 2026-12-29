import type { Provider } from '../../model/dto/model'
import type { DecisionRequest, DecisionResult, ProjectPolicy } from '../dto/decision'
import { permissionFor, selectModel } from '../domain/policy'
import type { DatabaseSync } from 'node:sqlite'
import type { DecisionAnswer, DecisionSettings } from '../dto/decision'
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

  function respond(sessionId: string, id: string, answer: DecisionAnswer) {
    const record = explain(sessionId, id)
    const status = answeredStatus(record, answer)
    repository.update(sessionId, id, status)
    changed(sessionId)
    return { ...record, status }
  }

  function receive(sessionId: string, id: string, title: string, request: DecisionRequest, currentModelId: string) {
    const project = repository.project(sessionId)
    if (!id.trim() || !title.trim() || !['decision', 'model', 'execution'].includes(request.kind)
      || (request.kind === 'execution' && !request.action)
      || (request.action !== undefined && !['tool', 'edit', 'file', 'command'].includes(request.action)))
      throw new Error('잘못된 결정 요청입니다.')
    const existing = repository.records(sessionId, id)
    if (existing.length) return existing
    const result = evaluate(project, request, currentModelId, models())
    const records = decisionRecords(sessionId, id, title, request, result)
    repository.insert(id, records)
    changed(sessionId)
    return records
  }

  return { settings, saveSettings, evaluate, list, explain, respond, receive }
}

export type DecisionStore = ReturnType<typeof createDecisionStore>
