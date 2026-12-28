import type { DatabaseSync } from 'node:sqlite'
import type { Session } from '../dto/session'

export function createConversationRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name)
  )`)
  return {
    begin: () => db.exec('BEGIN'),
    commit: () => db.exec('COMMIT'),
    rollback: () => db.exec('ROLLBACK'),
    ensureHome(project: string) {
      db.prepare("INSERT OR IGNORE INTO sessions VALUES('home',?)").run(project)
    },
    insert(id: string, project: string) {
      db.prepare('INSERT INTO sessions VALUES(?,?)').run(id, project)
    },
    find(id: string) {
      return db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as Session | undefined
    },
    list: () => db.prepare('SELECT * FROM sessions ORDER BY rowid DESC').all() as Session[]
  }
}
