import type { Provider } from '../../model/dto/model'

export type PermissionPreset = 'ask' | 'acceptEdits' | 'approveForMe' | 'fullAccess'
export type ProjectPolicy = {
  selfDrive?: boolean
  allowedModelIds?: readonly string[]
  preset?: PermissionPreset
}
export type DecisionRequest = {
  kind: 'decision' | 'model' | 'execution'
  action?: 'tool' | 'file' | 'edit' | 'command'
  requiredDifficulty?: number
  recommendations?: readonly { modelId: string; capability?: number; cost?: number }[]
  reason?: string
}
export type DecisionResult = {
  decision: 'ready' | 'waiting' | 'configure'
  permission: 'allowed' | 'waiting' | 'unsupported'
  modelId?: string
}

export type DecisionSettings = { selfDrive: boolean; allowedModelIds: string[]; presets: Record<Provider, PermissionPreset> }
export type DecisionAnswer = 'approve' | 'reject'
export type DecisionRecord = {
  id: string; sessionId: string; kind: 'decision' | 'model' | 'execution' | 'configure'
  status: 'waiting' | 'approved' | 'rejected' | 'automatic' | 'cancelled'
  title: string; reason: string; modelId?: string; createdAt: number
}

export type AiRequestBinding = {
  ownerKey: string
  project: string
  prompt: string
  modelId: string
  provider: Provider
  mode?: 'api' | 'cli'
}
