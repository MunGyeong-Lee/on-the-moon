import type { Usage } from './usage'

// Milliseconds since epoch, inclusive start and exclusive end.
export type DashboardPeriod = { project: string; archiveId?: string; from: number; to: number }
export type CallDetail = Usage & {
  requestId: string | null
  kind: 'original' | 'child' | 'review' | 'retry' | 'compression' | null
  responseMs: number | null
  outcome: 'success' | 'failure' | null
}

export type DashboardTotals = {
  calls: number
  tokens: number | null
  apiCostUsd: number | null
  subscriptionUnits: number | null
  averageResponseMs: number | null
  timedCalls: number
  successPercent: number | null
  resolvedCalls: number
}

export type Dashboard = {
  period: DashboardPeriod
  totals: DashboardTotals
  requests: (DashboardTotals & { requestId: string; rank: number | null; details: CallDetail[] })[]
  unlinked: CallDetail[]
}
export type DashboardResult = Dashboard & { archives: {id:string; name:string; legacy:boolean}[]; trend: {hour:number; calls:number; tokens:number|null}[] | null }
