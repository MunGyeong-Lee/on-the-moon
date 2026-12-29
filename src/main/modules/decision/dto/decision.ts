export type PermissionPreset = 'ask' | 'acceptEdits' | 'approveForMe' | 'fullAccess'
export type ProjectPolicy = {
  selfDrive?: boolean
  allowedModelIds?: readonly string[]
  preset?: PermissionPreset
}
export type DecisionRequest = {
  kind: 'decision' | 'model' | 'execution'
  action?: 'tool' | 'file' | 'edit' | 'command'
  recommendations?: readonly { modelId: string; difficulty: string; cost: string }[]
  reason?: string
}
export type DecisionResult = {
  decision: 'ready' | 'waiting' | 'configure'
  permission: 'allowed' | 'waiting' | 'unsupported'
  modelId?: string
}
