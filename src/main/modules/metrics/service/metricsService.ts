import type { Usage } from '../dto/usage'
import type { createMetricsRepository } from '../repository/metricsRepository'

export function createMetrics(repository: ReturnType<typeof createMetricsRepository>) {
  return {
    record(usage: Usage) {
      const amount = usage.mode === 'api' ? usage.estimatedCostUsd : usage.subscriptionUnits
      if (!usage.callId.trim() || !Number.isSafeInteger(usage.createdAt) ||
          (usage.tokens !== null && (!Number.isSafeInteger(usage.tokens) || usage.tokens < 0)) ||
          (amount !== null && (!Number.isFinite(amount) || amount < 0))) {
        throw new Error('Invalid call usage')
      }
      return repository.insert(usage)
    },
    list: repository.list,
    apiCostUsd() {
      let total: number | null = null
      for (const usage of repository.list()) {
        if (usage.mode === 'api' && usage.estimatedCostUsd !== null) {
          total = (total ?? 0) + usage.estimatedCostUsd
        }
      }
      return total
    }
  }
}
