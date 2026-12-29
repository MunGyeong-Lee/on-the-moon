import type { DatabaseSync } from 'node:sqlite'
import type { RequestContext } from '../dto/task'

export type WorkerReport = { kind: 'completed' | 'decision' | 'error'; text: string }
type Received = RequestContext & WorkerReport & { from: string }
type Entry = Received & { id: number; processed: number }

export function createInboxRepository(db: DatabaseSync) {
  const insert = db.prepare(`INSERT INTO worker_inbox(project, sessionId, messageId, worker, kind, text)
    VALUES (?, ?, ?, ?, ?, ?)`)
  const pending = db.prepare(`SELECT id, project, sessionId, messageId, worker AS "from", kind, text, processed
    FROM worker_inbox WHERE project = ? AND processed = 0 ORDER BY id`)
  const process = db.prepare('UPDATE worker_inbox SET processed = 1 WHERE project = ? AND id = ? AND processed = 0')
  return {
    save(report: Received) {
      const { project, sessionId, messageId, from, kind, text } = report
      return Number(insert.run(project, sessionId, messageId, from, kind, text).lastInsertRowid)
    },
    pending(project: string) {
      return pending.all(project) as Entry[]
    },
    markProcessed(project: string, id: number) {
      return process.run(project, id).changes === 1
    }
  }
}
