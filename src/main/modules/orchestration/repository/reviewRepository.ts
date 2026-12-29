import type { DatabaseSync } from 'node:sqlite'

export type PendingReview = { project:string; runId:string; root:string; path:string; base:string }

export function createReviewRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_reviews(
    runId TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE, base TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS parallel_settings(
    id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER NOT NULL CHECK(workers>0)
  ) STRICT`)
  const add = db.prepare('INSERT INTO pending_reviews(runId,project,root,path,base) VALUES(?,?,?,?,?)')
  const remove = db.prepare('DELETE FROM pending_reviews WHERE runId=? AND project=?')
  const all = db.prepare('SELECT project,runId,root,path,base FROM pending_reviews')
  const read = db.prepare('SELECT workers FROM parallel_settings WHERE id=1')
  const write = db.prepare('INSERT OR REPLACE INTO parallel_settings VALUES(1,?)')
  return {
    add(row:PendingReview) { add.run(row.runId,row.project,row.root,row.path,row.base) },
    remove(id:string,project:string) { remove.run(id,project) },
    all: () => all.all() as PendingReview[],
    limit: () => Number(read.get()?.workers ?? 3),
    setLimit(n:number) {
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('동시 실행 수를 확인하세요.')
      write.run(n)
    }
  }
}
