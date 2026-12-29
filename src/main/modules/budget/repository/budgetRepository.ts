import type { DatabaseSync } from 'node:sqlite'
import type { BudgetLimit } from '../dto/budget'

export function createBudgetRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS budget_limits (
    id TEXT PRIMARY KEY, setting TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS budget_events (
    setting TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(setting, event)
  ) STRICT`)
  const save = db.prepare(`INSERT INTO budget_limits VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET setting = excluded.setting`)
  const list = db.prepare('SELECT setting FROM budget_limits ORDER BY id')
  const mark = db.prepare('INSERT OR IGNORE INTO budget_events VALUES (?, ?)')
  return {
    save(limit: BudgetLimit) {
      save.run(JSON.stringify([limit.project, limit.period, limit.unit, limit.runId]), JSON.stringify(limit))
    },
    list(): BudgetLimit[] {
      return list.all().map(row => JSON.parse(String(row.setting)))
    },
    mark(limit: BudgetLimit, event: unknown[]) {
      return mark.run(JSON.stringify(limit), JSON.stringify(event)).changes === 1
    }
  }
}
