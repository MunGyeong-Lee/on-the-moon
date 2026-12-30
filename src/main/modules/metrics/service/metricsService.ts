import type { Usage } from '../dto/usage'
import type { createMetricsRepository } from '../repository/metricsRepository'

import type { CallDetail, Dashboard, DashboardPeriod, DashboardTotals } from '../dto/dashboard'

function sum(values: (number | null)[]) {
  if (!values.length || values.includes(null)) return null
  return values.reduce<number>((total, value) => total + Number(value), 0)
}

function totals(rows: CallDetail[]): DashboardTotals {
  const timed = rows.flatMap(row => row.responseMs === null ? [] : [row.responseMs])
  const resolved = rows.filter(row => row.outcome !== null)
  return {
    calls: rows.length,
    tokens: sum(rows.map(row => row.tokens)),
    apiCostUsd: sum(rows.filter(row => row.mode === 'api').map(row => row.estimatedCostUsd ?? null)),
    subscriptionUnits: sum(rows.filter(row => row.mode === 'cli').map(row => row.subscriptionUnits ?? null)),
    averageResponseMs: timed.length ? timed.reduce((a,b) => a+b, 0) / timed.length : null,
    timedCalls: timed.length,
    successPercent: resolved.length ? 100 * resolved.filter(row => row.outcome === 'success').length / resolved.length : null,
    resolvedCalls: resolved.length
  }
}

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
    attach: repository.attach,
    dashboard(period: DashboardPeriod): Dashboard {
      if (!period.project.trim() || !Number.isSafeInteger(period.from) ||
          !Number.isSafeInteger(period.to) || period.from > period.to) throw new Error('Invalid dashboard period')
      const calls = repository.period(period)
      const groups = new Map<string, CallDetail[]>()
      const unlinked: CallDetail[] = []
      for (const call of calls) {
        if (call.requestId === null) {
          unlinked.push(call)
          continue
        }
        const group = groups.get(call.requestId) ?? []
        group.push(call)
        groups.set(call.requestId, group)
      }
      const requests = Array.from(groups, ([requestId, details]) => ({ requestId, details, ...totals(details) }))
        .sort((a,b) => (b.tokens ?? -1) - (a.tokens ?? -1) || a.requestId.localeCompare(b.requestId))
      return {
        period: { ...period }, totals: totals(calls), unlinked,
        requests: requests.map((row, index) => ({ ...row, rank: row.tokens === null ? null : index + 1 }))
      }
    },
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
