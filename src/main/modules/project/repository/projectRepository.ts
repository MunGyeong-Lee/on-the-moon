import type { DatabaseSync } from 'node:sqlite'

export function createProjectRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, mainId TEXT UNIQUE NOT NULL, queueId TEXT UNIQUE NOT NULL
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS project_workspaces (
    project TEXT PRIMARY KEY REFERENCES projects(name) ON DELETE CASCADE,
    path TEXT NOT NULL, identity TEXT NOT NULL
  )`)
  return {
    workspace(project: string) {
      return db.prepare('SELECT path, identity FROM project_workspaces WHERE project=?')
        .get(project) as { path: string, identity: string } | undefined
    },
    saveWorkspace(project: string, path: string, identity: string) {
      db.prepare(`INSERT INTO project_workspaces(project,path,identity) VALUES(?,?,?)
        ON CONFLICT(project) DO UPDATE SET path=excluded.path, identity=excluded.identity`)
        .run(project, path, identity)
    },
    find(name: string) {
      return db.prepare('SELECT * FROM projects WHERE name=?').get(name)
    },
    insertIfMissing(name: string, mainId: string, queueId: string) {
      db.prepare('INSERT INTO projects VALUES(?,?,?) ON CONFLICT(name) DO NOTHING')
        .run(name, mainId, queueId)
    }
  }
}
