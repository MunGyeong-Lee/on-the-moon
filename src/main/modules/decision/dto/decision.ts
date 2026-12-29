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
