import type { DatabaseSync } from 'node:sqlite'
import { defaultTimeoutSeconds, type StoredModel } from '../domain/settings'

export function createModelRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, mode TEXT NOT NULL, model TEXT NOT NULL,
    temperature REAL NOT NULL, maxTokens INTEGER NOT NULL, secret BLOB
  )`)

  if (!db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='timeoutSeconds'").get()) {
    db.exec(`ALTER TABLE models ADD COLUMN timeoutSeconds INTEGER NOT NULL DEFAULT ${defaultTimeoutSeconds}`)
  }

  function save({ id, provider, mode, model, temperature, maxTokens, secret, timeoutSeconds = defaultTimeoutSeconds }: StoredModel) {
    db.prepare(`INSERT INTO models (id,provider,mode,model,temperature,maxTokens,secret,timeoutSeconds)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider,
      mode=excluded.mode, model=excluded.model, temperature=excluded.temperature,
      maxTokens=excluded.maxTokens, secret=excluded.secret, timeoutSeconds=excluded.timeoutSeconds`)
      .run(id, provider, mode, model, temperature, maxTokens, secret, timeoutSeconds)
  }

  return {
    save,
    find(id: string) {
      return db.prepare('SELECT * FROM models WHERE id=?').get(id) as StoredModel | undefined
    },
    list() {
      return db.prepare('SELECT * FROM models ORDER BY rowid').all() as StoredModel[]
    },
    remove(id: string) {
      db.prepare('DELETE FROM models WHERE id=?').run(id)
    }
  }
}
