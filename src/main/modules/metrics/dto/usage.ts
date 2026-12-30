import type { Provider } from '../../model/dto/model'

export type TokenBreakdown = {
  input: number
  output: number
  cached?: number
  cacheWrite?: number
  reasoning?: number
}

export type Usage = {
  breakdown?: TokenBreakdown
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
