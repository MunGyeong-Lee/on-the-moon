import type { Handle } from '../../../common/ipc'
import type { createBudget } from '../service/budgetService'
import type { BudgetLimit } from '../dto/budget'
import { normalizeLimit } from '../domain/limits'

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.includes('\0'))
    throw new Error('프로젝트 또는 작업을 확인하세요.')
  return value
}

export function registerBudgetController(
  handle: Handle,
  budget: ReturnType<typeof createBudget>,
  resume: (runId: string) => void | Promise<void>,
  changed: () => void
) {
  handle('budget:list', () => budget.list())
  handle('budget:save', (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['project', 'runId', 'period', 'unit', 'amount', 'enabled', 'thresholds'].includes(key)))
      throw new Error('예산 설정을 확인하세요.')
    const limit = normalizeLimit(input as BudgetLimit)
    if (limit.project !== null) identifier(limit.project)
    if (limit.runId !== undefined) identifier(limit.runId)
    budget.save(limit)
    changed()
  })
  handle('budget:summary', (project: unknown, runId: unknown) =>
    budget.summary(identifier(project), runId === '' ? '' : identifier(runId)))
  handle('budget:correct', (callId: unknown, unit: unknown, value: unknown) => {
    if ((unit !== 'tokens' && unit !== 'usd' && unit !== 'subscription') || typeof value !== 'number')
      throw new Error('보정할 단위와 사용량을 확인하세요.')
    budget.correct(identifier(callId), unit, value)
    changed()
  })
  handle('budget:resume', (runId: unknown) => resume(identifier(runId)))
}
