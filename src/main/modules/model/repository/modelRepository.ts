import type { Model } from '../dto/model'
import type { DatabaseSync } from 'node:sqlite'
import { defaultTimeoutSeconds, selectCliMessage, validateSettings } from '../domain/settings'

export function createModelRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, mode TEXT NOT NULL, model TEXT NOT NULL,
    temperature REAL NOT NULL, maxTokens INTEGER NOT NULL, secret BLOB
  )`)

  if (!db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='timeoutSeconds'").get()) {
    db.exec(`ALTER TABLE models ADD COLUMN timeoutSeconds INTEGER NOT NULL DEFAULT ${defaultTimeoutSeconds}`)
  }

  // Never load credentials, including when a stale ID targets a legacy row.
  const columns = 'id, provider, mode, model, temperature, maxTokens, timeoutSeconds'
  function save(input: Model) {
    validateSettings(input)
    const { id, provider, model, temperature, maxTokens, timeoutSeconds = defaultTimeoutSeconds } = input
    const result = db.prepare(`INSERT INTO models (${columns})
      VALUES (?,?,'cli',?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider,
      model=excluded.model, temperature=excluded.temperature, maxTokens=excluded.maxTokens,
      timeoutSeconds=excluded.timeoutSeconds WHERE models.mode='cli'`)
      .run(id, provider, model, temperature, maxTokens, timeoutSeconds)
    if (!result.changes) throw new Error(selectCliMessage)
  }

  return {
    save,
    isLegacyApi(id: string) {
      return Boolean(db.prepare("SELECT 1 FROM models WHERE id=? AND mode='api'").get(id))
    },
    find(id: string) {
      const row = db.prepare(`SELECT ${columns} FROM models WHERE id=?`).get(id)
      if (row && row.mode !== 'cli') throw new Error(selectCliMessage)
      return row as Model | undefined
    },
    list() {
      return db.prepare(`SELECT ${columns} FROM models WHERE mode='cli' ORDER BY rowid`).all() as Model[]
    },
    remove(id: string) {
      db.prepare("DELETE FROM models WHERE id=? AND mode='cli'").run(id)
    }
  }
}
