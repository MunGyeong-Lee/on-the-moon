import type { DatabaseSync } from 'node:sqlite'

export function createProjectRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, mainId TEXT UNIQUE NOT NULL, queueId TEXT UNIQUE NOT NULL
  )`)
  return {
    find(name: string) {
      return db.prepare('SELECT * FROM projects WHERE name=?').get(name)
    },
    insertIfMissing(name: string, mainId: string, queueId: string) {
      db.prepare('INSERT INTO projects VALUES(?,?,?) ON CONFLICT(name) DO NOTHING')
        .run(name, mainId, queueId)
    }
  }
}
