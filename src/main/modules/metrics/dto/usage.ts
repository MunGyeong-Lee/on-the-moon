import type { Provider } from '../../model/dto/model'

export type Usage = {
  callId: string
  project: string
  runId: string
  modelId: string
  provider: Provider
  createdAt: number
  tokens: number | null
} & (
  | { mode: 'api'; estimatedCostUsd: number | null; subscriptionUnits?: null }
  | { mode: 'cli'; subscriptionUnits: number | null; estimatedCostUsd?: null }
)
