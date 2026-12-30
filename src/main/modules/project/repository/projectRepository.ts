import type { DatabaseSync } from 'node:sqlite'

export function createProjectRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, mainId TEXT UNIQUE NOT NULL, queueId TEXT UNIQUE NOT NULL
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS project_workspaces (
    project TEXT PRIMARY KEY REFERENCES projects(name) ON DELETE CASCADE,
    path TEXT NOT NULL, identity TEXT NOT NULL
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS project_verification (
    project TEXT PRIMARY KEY REFERENCES projects(name) ON DELETE CASCADE,
    settings TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS reset_project_verification
    AFTER UPDATE ON project_workspaces
    WHEN OLD.path <> NEW.path OR OLD.identity <> NEW.identity
    BEGIN DELETE FROM project_verification WHERE project = NEW.project; END`)
  db.exec(`CREATE TABLE IF NOT EXISTS review_consent (
    project TEXT PRIMARY KEY REFERENCES projects(name) ON DELETE CASCADE,
    selection TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS reset_review_consent
    AFTER UPDATE ON project_workspaces
    WHEN OLD.path <> NEW.path OR OLD.identity <> NEW.identity
    BEGIN DELETE FROM review_consent WHERE project = NEW.project; END`)
  return {
    reviewConsent(project: string) {
      const row = db.prepare('SELECT selection FROM review_consent WHERE project=?')
        .get(project) as { selection: string } | undefined
      return row?.selection
    },
    confirmReview(project: string, selection: string) {
      db.prepare(`INSERT INTO review_consent(project,selection) VALUES(?,?)
        ON CONFLICT(project) DO UPDATE SET selection=excluded.selection`).run(project, selection)
    },
    verification(project: string) {
      const row = db.prepare('SELECT settings FROM project_verification WHERE project=?')
        .get(project) as { settings: string } | undefined
      return row?.settings
    },
    saveVerification(project: string, settings: string | null) {
      if (settings === null) {
        db.prepare('DELETE FROM project_verification WHERE project=?').run(project)
        return
      }
      db.prepare(`INSERT INTO project_verification(project,settings) VALUES(?,?)
        ON CONFLICT(project) DO UPDATE SET settings=excluded.settings`).run(project, settings)
    },
    workspace(project: string) {
      return db.prepare('SELECT path, identity FROM project_workspaces WHERE project=?')
        .get(project) as { path: string, identity: string } | undefined
    },
    saveWorkspace(project: string, mainId: string, path: string, identity: string) {
      return db.prepare(`INSERT INTO project_workspaces(project,path,identity)
        SELECT name, ?, ? FROM projects WHERE name=? AND mainId=?
        ON CONFLICT(project) DO UPDATE SET path=excluded.path, identity=excluded.identity`)
        .run(path, identity, project, mainId).changes === 1
    },
    find(name: string) {
      return db.prepare('SELECT * FROM projects WHERE name=?').get(name) as
        { name: string; mainId: string; queueId: string } | undefined
    },
    insertIfMissing(name: string, mainId: string, queueId: string) {
      db.prepare('INSERT INTO projects VALUES(?,?,?) ON CONFLICT(name) DO NOTHING')
        .run(name, mainId, queueId)
    }
  }
}
