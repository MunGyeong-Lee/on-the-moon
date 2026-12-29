import type { DatabaseSync } from 'node:sqlite'
import type { ContextSession, ContextState } from '../dto/context'

export function createContextRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_context (
    project TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('conversation','main','worker')),
    sessionId TEXT NOT NULL,
    contextPercent REAL CHECK(contextPercent BETWEEN 0 AND 100),
    autoCompress INTEGER NOT NULL DEFAULT 1 CHECK(autoCompress IN (0,1)),
    PRIMARY KEY(project, kind, sessionId)
  )`)
  const select = db.prepare(`SELECT contextPercent, autoCompress FROM session_context
    WHERE project = ? AND kind = ? AND sessionId = ?`)
  const usage = db.prepare(`INSERT INTO session_context(project, kind, sessionId, contextPercent)
    VALUES (?, ?, ?, ?) ON CONFLICT(project, kind, sessionId)
    DO UPDATE SET contextPercent = excluded.contextPercent`)
  const setting = db.prepare(`INSERT INTO session_context(project, kind, sessionId, autoCompress)
    VALUES (?, ?, ?, ?) ON CONFLICT(project, kind, sessionId)
    DO UPDATE SET autoCompress = excluded.autoCompress`)
  return {
    get(key: ContextSession): ContextState {
      const row = select.get(key.project, key.kind, key.sessionId)
      return { ...key, contextPercent: row?.contextPercent == null ? null : Number(row.contextPercent),
        autoCompress: !row || row.autoCompress === 1 }
    },
    recordUsage(key: ContextSession, percent: number | null) {
      usage.run(key.project, key.kind, key.sessionId, percent)
    },
    setAutoCompress(key: ContextSession, enabled: boolean) {
      setting.run(key.project, key.kind, key.sessionId, Number(enabled))
    }
  }
}
