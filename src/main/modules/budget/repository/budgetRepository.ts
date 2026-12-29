import type { DatabaseSync } from 'node:sqlite'
import type { BudgetLimit } from '../dto/budget'

export function createBudgetRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS budget_limits (
    id TEXT PRIMARY KEY, setting TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS budget_events (
    setting TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(setting, event)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS budget_corrections (
    callId TEXT NOT NULL, unit TEXT NOT NULL, value REAL NOT NULL,
    PRIMARY KEY(callId, unit)
  ) STRICT`)
  const save = db.prepare(`INSERT INTO budget_limits VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET setting = excluded.setting`)
  const list = db.prepare('SELECT setting FROM budget_limits ORDER BY id')
  const mark = db.prepare('INSERT OR IGNORE INTO budget_events VALUES (?, ?)')
  const insertCorrection = db.prepare('INSERT OR IGNORE INTO budget_corrections VALUES (?, ?, ?)')
  const corrections = db.prepare('SELECT callId, unit, value FROM budget_corrections')
  return {
    correct(callId: string, unit: BudgetLimit['unit'], value: number) {
      return insertCorrection.run(callId, unit, value).changes === 1
    },
    corrections() {
      const values = new Map<string, Partial<Record<BudgetLimit['unit'], number>>>()
      for (const row of corrections.all()) {
        const id = String(row.callId)
        values.set(id, { ...values.get(id), [String(row.unit)]: Number(row.value) })
      }
      return values
    },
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
