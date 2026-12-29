import type { DatabaseSync } from 'node:sqlite'
import type { Agent } from '../../../../shared'

export function createAgentRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS agents (
    project TEXT REFERENCES projects(name), role TEXT NOT NULL, modelId TEXT NOT NULL,
    effort TEXT NOT NULL, PRIMARY KEY(project, role)
  )`)
  function list(project: string) {
    return db.prepare('SELECT role, modelId, effort FROM agents WHERE project=? ORDER BY role')
      .all(project) as Agent[]
  }
  function save(project: string, agent: Agent) {
    db.prepare(`INSERT INTO agents VALUES(?,?,?,?) ON CONFLICT(project,role)
      DO UPDATE SET modelId=excluded.modelId, effort=excluded.effort`)
      .run(project, agent.role, agent.modelId, agent.effort)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS agent_defaults (
    role TEXT PRIMARY KEY NOT NULL, modelId TEXT NOT NULL
  )`)
  function defaults(): Record<string, string> {
    const rows = db.prepare('SELECT role, modelId FROM agent_defaults').all()
    return Object.fromEntries(rows.map(row => [row.role, row.modelId]))
  }
  function defaultFor(role: string) {
    return db.prepare('SELECT modelId FROM agent_defaults WHERE role=?').get(role)?.modelId
  }
  function setDefault(role: string, modelId: string) {
    if (!modelId) {
      db.prepare('DELETE FROM agent_defaults WHERE role=?').run(role)
      return
    }
    db.prepare(`INSERT INTO agent_defaults(role, modelId) VALUES(?,?)
      ON CONFLICT(role) DO UPDATE SET modelId=excluded.modelId`).run(role, modelId)
  }
  return { list, save, defaults, defaultFor, setDefault }
}
