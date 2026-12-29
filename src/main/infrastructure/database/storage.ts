import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { drizzle } from 'drizzle-orm/sqlite-proxy'

const state = sqliteTable('app_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull()
})

export function openStorage(directory: string, readOnly = false) {
  const db = new DatabaseSync(join(directory, 'moon.sqlite'), { readOnly })
  try {
    db.exec('PRAGMA foreign_keys=ON')
    if (!readOnly) {
      db.exec('PRAGMA journal_mode=WAL')
      db.exec(`CREATE TABLE IF NOT EXISTS worker_inbox (
        id INTEGER PRIMARY KEY, project TEXT NOT NULL, sessionId TEXT NOT NULL,
        messageId TEXT NOT NULL, worker TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('completed','decision','error')),
        text TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0 CHECK(processed IN (0,1))
      )`)
      db.exec('CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function createAppState(db: DatabaseSync) {
  const orm = drizzle(async (sql, params, method) => {
    const statement = db.prepare(sql)
    if (method === 'run') {
      statement.run(...params)
      return { rows: [] }
    }
    statement.setReturnArrays(true)
    if (method === 'get') {
      const row = statement.get(...params)
      return { rows: Array.isArray(row) ? row : [] }
    }
    return { rows: statement.all(...params) }
  })

  // Keep reads and writes outside other requests' transactions on this connection.
  let pending = Promise.resolve()
  function enqueue<T>(operation: () => Promise<T>) {
    const result = pending.then(operation)
    pending = result.then(() => {}, () => {})
    return result
  }

  const key = 'lastProjectId'
  return {
    readLastProjectId: () => enqueue(async () => {
      const [row] = await orm.select().from(state).where(eq(state.key, key))
      return row?.value ?? null
    }),
    saveLastProjectId: (value: string) => enqueue(() => orm.transaction(async tx => {
      await tx.insert(state).values({ key, value })
        .onConflictDoUpdate({ target: state.key, set: { value } })
    }))
  }
}
