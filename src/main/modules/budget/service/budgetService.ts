import type { DatabaseSync } from 'node:sqlite'
import type { Usage } from '../../metrics/dto/usage'
import { normalizeLimit, summarize } from '../domain/limits'
import type { BudgetAlert, BudgetLimit, BudgetSummary } from '../dto/budget'
import { createBudgetRepository } from '../repository/budgetRepository'

export function createBudget(db: DatabaseSync, metrics: { list(): Usage[] }, changed?: (alert: BudgetAlert) => void) {
  const repository = createBudgetRepository(db)

  function evaluate(project: string, runId: string, now: number, mode?: Usage['mode']): BudgetSummary[] {
    const limits = repository.list().filter(limit =>
      (limit.runId === undefined || limit.runId === runId) &&
      (limit.project === null || limit.project === project) &&
      (!mode || (limit.enabled &&
        (limit.unit === 'tokens' || limit.unit === (mode === 'api' ? 'usd' : 'subscription')))))
    if (!limits.length) return []
    const calls = metrics.list()
    return limits.map(limit => {
      const { bucket, used: known, unknown } = summarize(limit, calls, project, runId, now)
      const used = unknown.length ? null : known
      const alerts: BudgetAlert[] = []
      if (!limit.enabled) return { limit, used, alerts, reason: null }
      for (const threshold of limit.thresholds ?? []) {
        if (known >= limit.amount * (threshold / 100)) {
          const alert = { limit, used, threshold }
          alerts.push(alert)
          if (mode && changed && repository.mark(limit, [bucket, threshold])) changed(alert)
        }
      }
      if (unknown.length) {
        const alert = { limit, used: null, threshold: null }
        alerts.push(alert)
        if (mode && changed) {
          for (const id of unknown) {
            if (repository.mark(limit, ['unknown', bucket, project, runId, mode, id])) changed(alert)
          }
        }
      }
      return { limit, used, alerts, reason: known >= limit.amount ? 'limit' : unknown.length ? 'unknown' : null }
    })
  }

  return {
    save(limit: BudgetLimit) {
      repository.save(normalizeLimit(limit))
    },
    list: repository.list,
    check(project: string, runId: string, mode: Usage['mode'], now = Date.now()) {
      const rows = evaluate(project, runId, now, mode)
      return rows.find(row => row.reason === 'limit')?.reason ??
        rows.find(row => row.reason === 'unknown')?.reason ?? null
    },
    summary(project: string, runId: string, now = Date.now()) {
      return evaluate(project, runId, now)
    }
  }
}
