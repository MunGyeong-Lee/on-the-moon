export type BudgetLimit = {
  project: string | null
  runId?: string
  period: 'month' | 'day' | 'task'
  unit: 'tokens' | 'usd' | 'subscription'
  enabled: boolean
  amount: number
  thresholds?: number[]
}

export type BudgetAlert = {
  limit: BudgetLimit
  used: number | null
  threshold: number | null
}

export type BudgetSummary = {
  limit: BudgetLimit
  used: number | null
  unknownCalls?: string[]
  alerts: BudgetAlert[]
  reason: 'limit' | 'unknown' | null
}
