import type { DatabaseSync } from 'node:sqlite'
import type { DecisionRecord, DecisionSettings } from '../dto/decision'

export function createDecisionRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS decision_settings (
    project TEXT PRIMARY KEY REFERENCES projects(name), settings TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id),
    requestId TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
    title TEXT NOT NULL, reason TEXT NOT NULL, modelId TEXT, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS decision_continuations (
    requestId TEXT PRIMARY KEY REFERENCES decisions(id), fingerprint TEXT NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS decision_ai_owners (
    requestId TEXT PRIMARY KEY REFERENCES decision_continuations(requestId), ownerKey TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS decision_coding_owners (
    requestId TEXT PRIMARY KEY REFERENCES decision_continuations(requestId),
    payload TEXT NOT NULL, digest TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS decisions_by_session ON decisions(sessionId,requestId)`)

  function records(sessionId: string, requestId?: string): DecisionRecord[] {
    const query = db.prepare(`SELECT id,sessionId,kind,status,title,reason,modelId,createdAt
      FROM decisions WHERE sessionId=? ${requestId === undefined ? '' : 'AND requestId=?'} ORDER BY rowid`)
    const rows = requestId === undefined ? query.all(sessionId) : query.all(sessionId, requestId)
    return rows.map(({ modelId, ...row }) => (modelId === null ? row : { ...row, modelId }) as DecisionRecord)
  }

  return {
    records,
    project(sessionId: string) {
      const row = db.prepare('SELECT project FROM sessions WHERE id=?').get(sessionId)
      if (!row) throw new Error('세션을 찾을 수 없습니다.')
      return String(row.project)
    },
    read(project: string): DecisionSettings | undefined {
      const row = db.prepare(`SELECT settings FROM projects LEFT JOIN decision_settings
        ON name=project WHERE name=?`).get(project)
      if (!row) throw new Error('프로젝트를 찾을 수 없습니다.')
      return row.settings ? JSON.parse(String(row.settings)) : undefined
    },
    save(project: string, settings: DecisionSettings) {
      db.prepare(`INSERT INTO decision_settings(project,settings) VALUES (?,?)
        ON CONFLICT(project) DO UPDATE SET settings=excluded.settings`).run(project, JSON.stringify(settings))
    },
    insert(requestId: string, records: DecisionRecord[], fingerprint?: string, aiOwner?: string,
      coding?: { payload: string; digest: string }) {
      const insert = db.prepare(`INSERT INTO decisions
        (id,sessionId,requestId,kind,status,title,reason,modelId,createdAt) VALUES (?,?,?,?,?,?,?,?,?)`)
      db.exec('SAVEPOINT receive_decision')
      try {
        for (const record of records) {
          insert.run(record.id, record.sessionId, requestId, record.kind, record.status,
            record.title, record.reason, record.modelId ?? null, record.createdAt)
        }
        if (fingerprint) db.prepare('INSERT INTO decision_continuations(requestId,fingerprint) VALUES (?,?)')
          .run(requestId, fingerprint)
        if (fingerprint && aiOwner)
          db.prepare('INSERT INTO decision_ai_owners(requestId,ownerKey) VALUES (?,?)').run(requestId, aiOwner)
        if (fingerprint && coding)
          db.prepare('INSERT INTO decision_coding_owners(requestId,payload,digest) VALUES (?,?,?)')
            .run(requestId, coding.payload, coding.digest)
        db.exec('RELEASE receive_decision')
      } catch (error) {
        db.exec('ROLLBACK TO receive_decision; RELEASE receive_decision')
        throw error
      }
    },
    pendingCoding(sessionId: string, requestId: string) {
      return db.prepare(`SELECT o.payload,o.digest,c.fingerprint,d.kind,d.modelId
        FROM decision_coding_owners o JOIN decision_continuations c ON c.requestId=o.requestId
        JOIN decisions d ON d.id=o.requestId AND d.requestId=o.requestId
        WHERE d.sessionId=? AND o.requestId=? AND c.claimed=0 AND d.status='approved'
        AND NOT EXISTS (SELECT 1 FROM decisions WHERE requestId=o.requestId AND id<>o.requestId)
        AND NOT EXISTS (SELECT 1 FROM decision_ai_owners WHERE requestId=o.requestId)`).get(sessionId, requestId)
    },
    aiOwner(sessionId: string, requestId: string) {
      const row = db.prepare(`SELECT o.ownerKey FROM decision_ai_owners o
        JOIN decision_continuations c ON c.requestId=o.requestId
        JOIN decisions d ON d.id=o.requestId AND d.requestId=o.requestId
        WHERE o.requestId=? AND d.sessionId=? AND c.claimed=0`).get(requestId, sessionId)
      if (!row || typeof row.ownerKey !== 'string' || !row.ownerKey)
        throw new Error('승인 요청의 실행 소유권을 확인할 수 없습니다.')
      return row.ownerKey
    },
    claim(sessionId: string, requestId: string, fingerprint: string) {
      const result = db.prepare(`UPDATE decision_continuations SET claimed=1
        WHERE requestId=? AND fingerprint=? AND claimed=0
        AND EXISTS (SELECT 1 FROM decisions WHERE id=? AND sessionId=? AND requestId=?)
        AND NOT EXISTS (SELECT 1 FROM decisions WHERE sessionId=? AND requestId=?
          AND (status NOT IN ('approved','automatic') OR kind='configure'))`)
        .run(requestId, fingerprint, requestId, sessionId, requestId, sessionId, requestId)
      if (!result.changes) throw new Error('이어갈 수 없는 요청입니다.')
    },
    update(sessionId: string, id: string, status: 'approved' | 'rejected' | 'cancelled') {
      const result = db.prepare("UPDATE decisions SET status=? WHERE sessionId=? AND id=? AND status='waiting'")
        .run(status, sessionId, id)
      if (!result.changes) throw new Error('대기 중인 결정이 없습니다.')
    }
  }
}
