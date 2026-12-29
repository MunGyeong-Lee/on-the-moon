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
  // Ranking belongs to the difficulty/cost recommender. Never substitute a default model.
  const choice = request.recommendations?.find(item =>
    candidates.includes(item.modelId) && item.difficulty?.trim() && item.cost?.trim())
  return choice ? { decision: 'ready', modelId: choice.modelId } : { decision: 'waiting' }
}
