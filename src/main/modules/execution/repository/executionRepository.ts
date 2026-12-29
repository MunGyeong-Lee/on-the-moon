import type { DatabaseSync } from 'node:sqlite'
import { createMessageService } from '../../conversation/service/messageService'
import type { Provider } from '../../model/dto/model'
import type { ModelSelection, Run } from '../dto/run'

type Snapshot = Omit<Run, 'prompt' | 'response'> & { messageId: string }

export function createExecutionRepository(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL)')
  db.exec(`CREATE TABLE IF NOT EXISTS session_provider_grants (
    session_id TEXT NOT NULL, provider TEXT NOT NULL, PRIMARY KEY (session_id, provider)
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS model_selections (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    model_id TEXT NOT NULL, model_name TEXT NOT NULL, provider TEXT NOT NULL, created_at INTEGER NOT NULL
  )`)
  const insertSelection = db.prepare(`INSERT INTO model_selections
    (session_id, project, model_id, model_name, provider, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
  const readSelections = db.prepare(`SELECT session_id AS sessionId, project, model_id AS modelId,
    model_name AS modelName, provider, created_at AS createdAt FROM model_selections
    WHERE session_id = ? AND project = ? ORDER BY created_at, id`)
  const messages = createMessageService(db)
  const grant = db.prepare('INSERT INTO session_provider_grants VALUES (?, ?) ON CONFLICT DO NOTHING')
  const lookup = db.prepare('SELECT 1 FROM session_provider_grants WHERE session_id = ? AND provider = ?')
  const write = db.prepare(`INSERT INTO runs (id, snapshot) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot`)
  const read = db.prepare('SELECT snapshot FROM runs ORDER BY rowid DESC')

  function transaction(action: () => void) {
    db.exec('BEGIN')
    try {
      action()
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function persist(run: Run) {
    const { prompt, response, ...metadata } = run
    const messageId = run.messageId ?? run.id
    messages.save({ messageId, sessionId: run.sessionId, project: run.project, prompt, response })
    write.run(run.id, JSON.stringify({ ...metadata, messageId }))
  }

  transaction(() => {
    for (const row of db.prepare('SELECT id, snapshot FROM runs ORDER BY rowid').all()) {
      const run = JSON.parse(String(row.snapshot))
      if (!run || typeof run.id !== 'string' || run.id !== row.id) throw new Error('잘못된 실행 기록입니다.')
      if (!('prompt' in run) && !('response' in run) && typeof run.messageId === 'string') continue
      if (typeof run.prompt !== 'string' || typeof run.response !== 'string') {
        throw new Error('문답 원문이 누락되었습니다.')
      }
      persist(run)
    }
  })

  function list(): Run[] {
    return read.all().map(row => {
      const { messageId, ...run }: Snapshot = JSON.parse(String(row.snapshot))
      const text = messages.get(messageId, run.sessionId, run.project)
      // Keep the original UI shape when the run ID already identifies the message.
      return messageId === run.id ? { ...run, ...text } : { ...run, messageId, ...text }
    })
  }

  function save(run: Run) {
    transaction(() => persist(run))
  }

  function allowsHistory(sessionId: string, provider: Provider) {
    return Boolean(lookup.get(sessionId, provider))
  }

  function saveWithGrant(run: Run, provider: Provider) {
    if (!run.sessionId || run.status !== 'completed') throw new Error('완료된 대화가 없습니다.')
    const sessionId = run.sessionId
    transaction(() => {
      persist(run)
      grant.run(sessionId, provider)
    })
  }

  function recordSelection(selection: ModelSelection) {
    const { sessionId, project, modelId, modelName, provider, createdAt } = selection
    insertSelection.run(sessionId, project, modelId, modelName, provider, createdAt)
  }

  function listSelections(sessionId: string, project: string): ModelSelection[] {
    return readSelections.all(sessionId, project) as ModelSelection[]
  }

  function claimInterrupted(run: Run, state: 'ready' | 'finish') {
    const { prompt, response, ...metadata } = run
    const result = db.prepare(`UPDATE runs SET snapshot = ?
      WHERE id = ? AND json_extract(snapshot, '$.status') = 'cancelled'
        AND json_extract(snapshot, '$.resumeState') = ?
        AND json_extract(snapshot, '$.messageId') = id`)
      .run(JSON.stringify({ ...metadata, messageId:run.id }), run.id, state)
    if (result.changes !== 1) throw new Error('이미 처리한 실행입니다.')
  }

  return { claimInterrupted, list, save, allowsHistory, saveWithGrant, recordSelection, listSelections }
}
