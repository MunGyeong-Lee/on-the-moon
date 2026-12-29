import type { Provider } from '../../model/dto/model'
import type { DecisionRequest, DecisionResult, PermissionPreset, ProjectPolicy } from '../dto/decision'

const supported: Record<Provider, readonly PermissionPreset[]> = {
  anthropic: ['ask', 'acceptEdits', 'approveForMe', 'fullAccess'],
  openai: ['ask', 'approveForMe', 'fullAccess'],
  gemini: ['ask', 'fullAccess']
}

export function permissionFor(provider: Provider, preset: PermissionPreset = 'ask',
  action?: DecisionRequest['action']): DecisionResult['permission'] {
  if (!supported[provider]?.includes(preset)) return 'unsupported'
  if (!action || !['edit', 'file', 'command', 'tool'].includes(action)) return 'waiting'
  if (preset === 'fullAccess' || (preset === 'acceptEdits' && action === 'edit')) return 'allowed'
  // Ask and delegated approval both require a separate, verified verdict.
  return 'waiting'
}

export function selectModel(request: DecisionRequest, policy: ProjectPolicy,
  currentModelId: string, registered: readonly string[]): Pick<DecisionResult, 'decision' | 'modelId'> {
  if (request.kind === 'execution') return { decision: 'ready', modelId: currentModelId }
  if (policy.selfDrive !== true) return { decision: 'waiting' }
  if (request.kind === 'decision')
    return request.reason?.trim() ? { decision: 'ready', modelId: currentModelId } : { decision: 'waiting' }
  if (request.kind !== 'model') return { decision: 'waiting' }

  const allowed = policy.allowedModelIds
  const candidates = registered.filter(id => Array.isArray(allowed) && allowed.includes(id))
  if (!candidates.length) return { decision: 'configure' }
  const required = request.requiredDifficulty
  if (required === undefined || !Number.isFinite(required) || required < 0) return { decision: 'configure' }
  let cheapest: string | undefined
  let minimum = Infinity
  for (const { modelId, capability, cost } of request.recommendations ?? []) {
    if (!candidates.includes(modelId) || capability === undefined || !Number.isFinite(capability) ||
        capability < required || cost === undefined || !Number.isFinite(cost) || cost < 0) continue
    if (cost < minimum) {
      minimum = cost
      cheapest = modelId
    }
  }
  return cheapest ? { decision: 'ready', modelId: cheapest } : { decision: 'configure' }
}
