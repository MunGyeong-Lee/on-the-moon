import { initializeArchives } from './archives'
import type { CallDetail, DashboardPeriod } from '../dto/dashboard'
import type { DatabaseSync } from 'node:sqlite'
import type { Usage } from '../dto/usage'

export function createMetricsRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS call_usage (
    call_id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, run_id TEXT NOT NULL,
    model_id TEXT NOT NULL, provider TEXT NOT NULL, created_at INTEGER NOT NULL,
    tokens INTEGER, mode TEXT NOT NULL, estimated_cost_usd REAL, subscription_units REAL,
    CHECK ((mode = 'api' AND subscription_units IS NULL)
        OR (mode = 'cli' AND estimated_cost_usd IS NULL))
  ) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS call_details (
    call_id TEXT PRIMARY KEY REFERENCES call_usage(call_id), project TEXT NOT NULL,
    request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
    kind TEXT CHECK(kind IN ('original','child','review','retry','compression')),
    response_ms INTEGER CHECK(response_ms >= 0), outcome TEXT CHECK(outcome IN ('success','failure'))
  ) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS call_tokens (
    call_id TEXT PRIMARY KEY REFERENCES call_usage(call_id) ON DELETE CASCADE,
    input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER, cache_write INTEGER, reasoning INTEGER
  ) STRICT`)
  const writeTokens = db.prepare('INSERT INTO call_tokens VALUES (?,?,?,?,?,?)')
  const split = 't.input,t.output,t.cached,t.cache_write,t.reasoning'
  function decode({input,output,cached,cache_write,reasoning,...usage}: Record<string,unknown>) {
    if (input === null) return usage
    return { ...usage, breakdown: {input,output, ...(cached === null ? {} : {cached}),
      ...(cache_write === null ? {} : {cacheWrite:cache_write}), ...(reasoning === null ? {} : {reasoning})} }
  }
  initializeArchives(db)
  // Missing acknowledgements survive interruption between SQLite insert and delivery.
  db.exec(`CREATE TABLE IF NOT EXISTS trend_receipts (
    call_id TEXT PRIMARY KEY REFERENCES call_usage(call_id)
  ) STRICT`)
  const acknowledge = db.prepare('INSERT OR IGNORE INTO trend_receipts VALUES (?)')
  const invalidate = db.prepare('DELETE FROM trend_receipts WHERE call_id=?')
  const missing = db.prepare(`SELECT u.call_id AS callId FROM call_usage u
    LEFT JOIN trend_receipts r ON r.call_id=u.call_id
    WHERE u.project=? AND u.created_at>=? AND u.created_at<? AND r.call_id IS NULL
      AND u.call_id NOT IN (SELECT call_id FROM metric_archives)
    ORDER BY u.created_at,u.call_id`)
  const insert = db.prepare(`INSERT INTO call_usage
    (call_id, project, run_id, model_id, provider, created_at, tokens, mode, estimated_cost_usd, subscription_units)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(call_id) DO NOTHING`)
  // A control character cannot occur in a valid project name. Archived calls
  // count once in app totals but never match an active project or task budget.
  const read = db.prepare(`SELECT call_id AS callId,
    coalesce(char(1) || archive_id, project) AS project, run_id AS runId, model_id AS modelId,
    provider, created_at AS createdAt, tokens, mode, estimated_cost_usd AS estimatedCostUsd,
    subscription_units AS subscriptionUnits, ${split} FROM call_usage LEFT JOIN metric_archives USING(call_id) LEFT JOIN call_tokens t USING(call_id) ORDER BY created_at, call_id`)

  const period = db.prepare(`SELECT u.call_id AS callId, u.project, u.run_id AS runId,
    u.model_id AS modelId, u.provider, u.created_at AS createdAt, u.tokens, u.mode,
    u.estimated_cost_usd AS estimatedCostUsd, u.subscription_units AS subscriptionUnits,
    d.request_id AS requestId, d.kind, d.response_ms AS responseMs, d.outcome, ${split}
    FROM call_usage u LEFT JOIN call_tokens t ON t.call_id=u.call_id LEFT JOIN call_details d ON d.call_id=u.call_id AND d.project=u.project
    LEFT JOIN metric_archives a ON a.call_id=u.call_id
    WHERE ((? IS NULL AND a.archive_id IS NULL AND u.project=?) OR a.archive_id=?)
      AND u.created_at>=? AND u.created_at<? ORDER BY u.created_at,u.call_id`)

  const attach = db.prepare(`INSERT INTO call_details
    (call_id, project, request_id, kind, response_ms, outcome)
    SELECT call_id, project, ?, ?, ?, ? FROM call_usage WHERE call_id=? AND project=?
      AND call_id NOT IN (SELECT call_id FROM metric_archives)
    ON CONFLICT(call_id) DO NOTHING`)

  db.exec('CREATE TABLE IF NOT EXISTS trend_targets(project TEXT PRIMARY KEY, address TEXT NOT NULL) STRICT')
  const owner = db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='mainId'").get()
    ? db.prepare('SELECT mainId FROM projects WHERE name=?') : undefined
  const readTarget = db.prepare('SELECT address FROM trend_targets WHERE project=?')
  const writeTarget = db.prepare('INSERT OR REPLACE INTO trend_targets VALUES (?,?)')
  const removeTarget = db.prepare('DELETE FROM trend_targets WHERE project=?')
  return {
    identity(project: string) {
      return owner?.get(project)?.mainId
    },
    address(project: string): string | null {
      return (readTarget.get(project) as {address:string}|undefined)?.address ?? null
    },
    setAddress(project: string, address: string | null) {
      if (address === null) removeTarget.run(project)
      else writeTarget.run(project,address)
    },
    invalidate(callId: string) { invalidate.run(callId) },
    acknowledge(callId: string) { acknowledge.run(callId) },
    missing({project, from, to}: DashboardPeriod) {
      return missing.all(project, from, to).map(row => String(row.callId))
    },
    attach(detail: Pick<CallDetail, 'callId'|'project'|'kind'|'responseMs'|'outcome'> & {requestId:string}) {
      return attach.run(detail.requestId, detail.kind, detail.responseMs, detail.outcome,
        detail.callId, detail.project).changes === 1
    },
    archives() {
      return db.prepare(`SELECT DISTINCT archive_id AS id, project AS name, legacy
        FROM metric_archives JOIN call_usage USING(call_id) ORDER BY name,id`).all()
        .map(row => ({id:String(row.id), name:String(row.name), legacy:row.legacy === 1}))
    },
    period({project, from, to, archiveId}: DashboardPeriod & {archiveId?:string}) {
      return period.all(archiveId ?? null, project, archiveId ?? null, from, to).map(decode) as CallDetail[]
    },
    insert(usage: Usage, detail?: Pick<CallDetail,'kind'|'outcome'|'responseMs'> & {requestId:string}) {
      db.exec('SAVEPOINT usage_detail')
      try {
        const added = insert.run(usage.callId, usage.project, usage.runId, usage.modelId, usage.provider,
          usage.createdAt, usage.tokens, usage.mode, usage.estimatedCostUsd ?? null,
          usage.subscriptionUnits ?? null).changes === 1
        if (added && usage.breakdown) {
          const {input,output,cached,cacheWrite,reasoning} = usage.breakdown
          if (input + output !== usage.tokens || [input,output,cached,cacheWrite,reasoning].some(
            n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
            (cached ?? 0) + (cacheWrite ?? 0) > input || (reasoning ?? 0) > output)
            throw new Error('Invalid token breakdown')
          writeTokens.run(usage.callId,input,output,cached ?? null,cacheWrite ?? null,reasoning ?? null)
        }
        if (added && detail && attach.run(detail.requestId, detail.kind, detail.responseMs, detail.outcome,
          usage.callId, usage.project).changes !== 1) throw new Error('호출 귀속 실패')
        db.exec('RELEASE usage_detail')
        return added
      } catch (error) {
        db.exec('ROLLBACK TO usage_detail; RELEASE usage_detail')
        throw error
      }
    },
    list(): Usage[] {
      return read.all().map(decode) as Usage[]
    }
  }
}
