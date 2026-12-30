import type { Handle } from '../../../common/ipc'
import type { DashboardPeriod, DashboardResult } from '../dto/dashboard'
import type { createMetrics } from '../service/metricsService'

export function registerMetricsController(handle: Handle, metrics: Pick<ReturnType<typeof createMetrics>, 'dashboard'|'trend'>) {
  handle('metrics:dashboard', (...args: unknown[]): DashboardResult => {
    const period = args[0] as Partial<DashboardPeriod> | null
    if (args.length !== 1 || !period || typeof period !== 'object' || Array.isArray(period) ||
        Object.keys(period).some(key => !['project','from','to'].includes(key)) ||
        typeof period.project !== 'string' || !period.project.trim() || period.project !== period.project.trim() ||
        period.project.includes('\0') || typeof period.from !== 'number' || typeof period.to !== 'number' ||
        !Number.isSafeInteger(period.from) || !Number.isSafeInteger(period.to) || period.from > period.to)
      throw new Error('프로젝트와 조회 기간을 확인하세요.')
    const { project, from, to } = period
    const query = { project, from, to }
    const dashboard = metrics.dashboard(query)
    let trend: DashboardResult['trend'] = null
    try { trend = metrics.trend(query) } catch { /* SQLite totals remain available. */ }
    return { ...dashboard, trend }
  })
}
