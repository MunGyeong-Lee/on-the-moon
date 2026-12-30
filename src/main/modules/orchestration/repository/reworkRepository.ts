import type { DatabaseSync } from 'node:sqlite'

export function createReworks(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS edit_reworks (
    runId TEXT PRIMARY KEY REFERENCES pending_reviews(runId) ON DELETE CASCADE,
    prompt TEXT NOT NULL, model TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 2),
    state TEXT NOT NULL DEFAULT 'ready'
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS forget_reworks AFTER DELETE ON pending_reviews
    BEGIN DELETE FROM edit_reworks WHERE runId=OLD.runId; END`)
  return {
    remember(id:string,prompt:string,model:string) {
      db.prepare('INSERT INTO edit_reworks(runId,prompt,model) VALUES(?,?,?)').run(id,prompt,model)
    },
    get(id:string) {
      return db.prepare('SELECT * FROM edit_reworks WHERE runId=?').get(id) as
        { prompt:string; model:string; attempts:number; state:string } | undefined
    },
    transition(id:string,from:string,to:string) {
      const result=db.prepare(`UPDATE edit_reworks SET state=?, attempts=attempts+?
        WHERE runId=? AND state=?`).run(to,Number(to==='editing'),id,from)
      if (!result.changes) throw new Error('재작업이 중단됐거나 이미 처리되었습니다.')
    }
  }
}
