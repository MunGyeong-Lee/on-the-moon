import type { Handle } from '../../../common/ipc'
import type { DashboardPeriod, DashboardResult } from '../dto/dashboard'
import type { createMetrics } from '../service/metricsService'

export function registerMetricsController(handle: Handle, metrics: Pick<ReturnType<typeof createMetrics>, 'identity'|'archives'|'dashboard'|'loadTrend'|'address'|'configure'>,
  confirm: (project:string,url:string)=>Promise<boolean>) {
  function projectName(value:unknown) {
    if (typeof value !== 'string' || !value.trim() || value.trim()!==value || /[\x00-\x1f]/.test(value))
      throw new Error('프로젝트를 확인하세요.')
    return value
  }
  handle('metrics:address', (project:unknown)=>metrics.address(projectName(project)))
  handle('metrics:configure', (value:unknown,address:unknown)=>{
    const project = projectName(value)
    if (address!==null && typeof address!=='string') throw new Error('주소를 확인하세요.')
    return metrics.configure(project,address,url=>confirm(project,url))
  })
  handle('metrics:dashboard', async (...args: unknown[]): Promise<DashboardResult> => {
    const period = args[0] as Partial<DashboardPeriod> | null
    if (args.length !== 1 || !period || typeof period !== 'object' || Array.isArray(period) ||
        Object.keys(period).some(key => !['project','from','to','archiveId'].includes(key)) ||
        typeof period.project !== 'string' || (!period.project.trim() && !(period.project==='' && typeof period.archiveId==='string')) || period.project !== period.project.trim() ||
        period.project.includes('\0') || typeof period.from !== 'number' || typeof period.to !== 'number' ||
        !Number.isSafeInteger(period.from) || !Number.isSafeInteger(period.to) || period.from > period.to)
      throw new Error('프로젝트와 조회 기간을 확인하세요.')
    const { project, from, to, archiveId } = period
    const archives = metrics.archives()
    if (archiveId !== undefined) {
      // The landing page has no current project. A list request reads only archive metadata.
      if (project==='' && archiveId==='') return {
        period:{project,archiveId,from,to}, archives, trend:null, requests:[], unlinked:[],
        totals:{calls:0,tokens:null,apiCostUsd:null,subscriptionUnits:null,averageResponseMs:null,
          timedCalls:0,successPercent:null,resolvedCalls:0}
      }
      const archive = archives.find(row => row.id === archiveId)
      if (!archive)
        throw new Error('보존 통계를 확인하세요.')
      return { ...metrics.dashboard({ project:archive.name, from, to, archiveId }),
        period:{project,from,to,archiveId}, archives, trend:null }
    }
    const owner = metrics.identity(project)
    const query = { project, from, to }
    const dashboard = metrics.dashboard(query)
    let trend: DashboardResult['trend'] = null
    try { trend = await metrics.loadTrend(query) } catch { /* SQLite totals remain available. */ }
    if (owner !== metrics.identity(project)) throw new Error('프로젝트가 변경되었습니다.')
    return { ...dashboard, archives, trend }
  })
}
