import type { Usage } from '../../metrics/dto/usage'
import type { BudgetLimit } from '../dto/budget'

export function normalizeLimit(input: BudgetLimit): BudgetLimit {
  const { project, runId, period, unit, amount, enabled, thresholds = [80, 100] } = input
  if ((project !== null && (typeof project !== 'string' || !project.trim())) ||
      (runId !== undefined && (period !== 'task' || typeof runId !== 'string' || !runId.trim())) ||
      !['month', 'day', 'task'].includes(period) ||
      !['tokens', 'usd', 'subscription'].includes(unit) ||
      typeof enabled !== 'boolean' || !Number.isFinite(amount) || amount <= 0 ||
      (unit === 'tokens' && !Number.isSafeInteger(amount)) ||
      !Array.isArray(thresholds) || thresholds.some(value =>
        !Number.isFinite(value) || value <= 0 || value > 100)) {
    throw new Error('Invalid budget limit')
  }
  return { project, runId, period, unit, enabled, amount,
    thresholds: [...new Set(thresholds)].sort((a, b) => a - b) }
}

export function summarize(limit: BudgetLimit, calls: Usage[], project: string, runId: string, now: number) {
  const date = new Date(now)
  date.setUTCHours(0, 0, 0, 0)
  if (limit.period === 'month') date.setUTCDate(1)
  const task = limit.period === 'task'
  const bucket = task ? [project, runId] : date.getTime()
  const unknown: string[] = []
  let used = 0
  let correction = 0
  for (const call of calls) {
    if (limit.project !== null && call.project !== limit.project) continue
    if (call.createdAt > now) continue
    if (task ? call.project !== project || call.runId !== runId : call.createdAt < date.getTime()) continue
    if (limit.unit === 'usd' && call.mode !== 'api') continue
    if (limit.unit === 'subscription' && call.mode !== 'cli') continue
    const value = limit.unit === 'tokens' ? call.tokens :
      call.mode === 'api' ? call.estimatedCostUsd : call.subscriptionUnits
    if (value === null) {
      unknown.push(call.callId)
      continue
    }
    // Compensate for rounding across many small charges.
    const increment = value - correction
    const next = used + increment
    correction = (next - used) - increment
    used = next
  }
  return { bucket, used, unknown }
}
