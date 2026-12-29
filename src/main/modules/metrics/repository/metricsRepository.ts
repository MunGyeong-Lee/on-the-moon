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
  const insert = db.prepare(`INSERT INTO call_usage
    (call_id, project, run_id, model_id, provider, created_at, tokens, mode, estimated_cost_usd, subscription_units)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(call_id) DO NOTHING`)
  const read = db.prepare(`SELECT call_id AS callId, project, run_id AS runId, model_id AS modelId,
    provider, created_at AS createdAt, tokens, mode, estimated_cost_usd AS estimatedCostUsd,
    subscription_units AS subscriptionUnits FROM call_usage ORDER BY created_at, call_id`)

  return {
    insert(usage: Usage) {
      return insert.run(usage.callId, usage.project, usage.runId, usage.modelId, usage.provider,
        usage.createdAt, usage.tokens, usage.mode, usage.estimatedCostUsd ?? null,
        usage.subscriptionUnits ?? null).changes === 1
    },
    list(): Usage[] {
      return read.all() as Usage[]
    }
  }
}
