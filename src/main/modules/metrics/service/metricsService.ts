import { normalizeAddress, syncTrend } from '../../../infrastructure/monitoring/localTrend'
import type { VictoriaMetrics } from '../../../infrastructure/monitoring/victoriaMetrics'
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

function validatePeriod(period: DashboardPeriod) {
  if (!period.project.trim() || !Number.isSafeInteger(period.from) ||
      !Number.isSafeInteger(period.to) || period.from > period.to) throw new Error('Invalid dashboard period')
}

export function createMetrics(repository: ReturnType<typeof createMetricsRepository>, client?: VictoriaMetrics) {
  function deliver(usage: Usage) {
    if (!client) return
    const {callId, project, createdAt, tokens, estimatedCostUsd, subscriptionUnits} = usage
    try {
      client.upsert({callId, project, createdAt, tokens,
        estimatedCostUsd: estimatedCostUsd ?? null, subscriptionUnits: subscriptionUnits ?? null})
    } catch {
      repository.invalidate(callId)
      return
    }
    repository.acknowledge(callId)
  }

  const pending = new Map<string,AbortController>()
  const configuring = new Set<string>()
  return {
    identity: repository.identity,
    archives: repository.archives,
    address: repository.address,
    trendBusy: (project: string) => configuring.has(project) || pending.has(project),
    async configure(project:string, raw:string|null, confirm:(url:string)=>Promise<boolean>) {
      if (configuring.has(project)) throw new Error('이미 확인 중입니다.')
      const target = raw === null ? null : normalizeAddress(raw)
      configuring.add(project)
      try {
        if (target !== null && await confirm(target) !== true) return repository.address(project)
        pending.get(project)?.abort()
        repository.setAddress(project,target)
        return target
      } finally { configuring.delete(project) }
    },
    stopTrends() {
      for (const controller of pending.values()) controller.abort()
    },
    async loadTrend(period:DashboardPeriod) {
      validatePeriod(period)
      if (period.archiveId !== undefined) return null
      const {project} = period
      const target = repository.address(project)
      if (!target) return null
      pending.get(project)?.abort()
      const controller = new AbortController()
      pending.set(project,controller)
      try {
        const samples = repository.period(period).map(({callId,createdAt,tokens})=>({callId,createdAt,tokens}))
        const result = await syncTrend(normalizeAddress(target),project,samples,controller.signal)
        controller.signal.throwIfAborted()
        return result
      } finally {
        if (pending.get(project)===controller) pending.delete(project)
      }
    },
    record(usage: Usage & { attribution?: {requestId:string; kind:NonNullable<CallDetail['kind']>; success:boolean} }) {
      const amount = usage.mode === 'api' ? usage.estimatedCostUsd : usage.subscriptionUnits
      if (!usage.callId.trim() || !Number.isSafeInteger(usage.createdAt) ||
          (usage.tokens !== null && (!Number.isSafeInteger(usage.tokens) || usage.tokens < 0)) ||
          (amount !== null && (!Number.isFinite(amount) || amount < 0))) {
        throw new Error('Invalid call usage')
      }
      const info = usage.attribution
      const elapsed = Date.now() - usage.createdAt
      const inserted = repository.insert(usage, info && {
        requestId:info.requestId, kind:info.kind, responseMs:elapsed >= 0 ? elapsed : null,
        outcome:info.success ? 'success' : 'failure'
      })
      if (inserted) deliver(usage)
      return inserted
    },
    recoverTrend(period: DashboardPeriod) {
      validatePeriod(period)
      if (!client || period.archiveId !== undefined) throw new Error('Trend unavailable')
      // Replay even acknowledged calls: the downstream store itself may have been lost.
      for (const call of repository.period(period)) deliver(call)
      return repository.missing(period)
    },
    trend(period: DashboardPeriod) {
      validatePeriod(period)
      if (!client || period.archiveId !== undefined) throw new Error('Trend unavailable')
      const samples = client.query(period)
      const ids = new Set(samples.map(row => row.callId))
      const original = repository.period(period)
      if (repository.missing(period).length || ids.size !== samples.length ||
          ids.size !== original.length || original.some(row => !ids.has(row.callId)))
        throw new Error('Trend incomplete')
      const hours = new Map<number, typeof samples>()
      for (const sample of samples) {
        const hour = Math.floor(sample.createdAt / 3600000) * 3600000
        const bucket = hours.get(hour) ?? []
        bucket.push(sample)
        hours.set(hour, bucket)
      }
      return Array.from(hours, ([hour, rows]) => ({
        hour, calls: rows.length, tokens: sum(rows.map(row => row.tokens))
      })).sort((a,b) => a.hour - b.hour)
    },
    list: repository.list,
    attach: repository.attach,
    dashboard(period: DashboardPeriod): Dashboard {
      validatePeriod(period)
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
