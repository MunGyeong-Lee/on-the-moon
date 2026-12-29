import type { Provider } from '../../model/dto/model'
import type { DecisionRequest, DecisionResult, ProjectPolicy } from '../dto/decision'
import { permissionFor, selectModel } from '../domain/policy'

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
