import type { DashboardPeriod } from '../../modules/metrics/dto/dashboard'
import type { Usage } from '../../modules/metrics/dto/usage'

type Sample = Pick<Usage, 'callId' | 'project' | 'createdAt' | 'tokens' | 'estimatedCostUsd' | 'subscriptionUnits'>

// Synchronous test boundary only. Never starts a process or opens a connection.
export interface VictoriaMetrics {
  upsert(sample: Sample): void
  query(period: DashboardPeriod): Sample[]
}

export function memoryVictoriaMetrics() {
  const samples = new Map<string, Sample>()
  let online = true
  function check() {
    if (!online) throw new Error('Trend unavailable')
  }
  return {
    setOnline(value: boolean) { online = value },
    upsert(sample: Sample) {
      check()
      samples.set(sample.callId, { ...sample })
    },
    query({project, from, to}: DashboardPeriod) {
      check()
      return Array.from(samples.values())
        .filter(row => row.project === project && row.createdAt >= from && row.createdAt < to)
        .map(row => ({ ...row }))
    }
  }
}
