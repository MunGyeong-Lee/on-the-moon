import type { DatabaseSync } from 'node:sqlite'

export type Message = {
  messageId: string
  sessionId?: string
  project?: string
  prompt: string
  response: string
}

export function createMessageRepository(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    messageId TEXT PRIMARY KEY NOT NULL, sessionId TEXT, project TEXT,
    prompt TEXT NOT NULL, response TEXT NOT NULL
  )`)
  const read = db.prepare(`SELECT prompt, response FROM messages
    WHERE messageId=? AND sessionId IS ? AND project IS ?`)
  const write = db.prepare(`INSERT INTO messages(messageId,sessionId,project,prompt,response)
    VALUES (?,?,?,?,?) ON CONFLICT(messageId) DO UPDATE SET response=excluded.response
    WHERE messages.sessionId IS excluded.sessionId AND messages.project IS excluded.project
      AND messages.prompt=excluded.prompt AND (messages.response='' OR messages.response=excluded.response)`)
  return {
    read(id: string, sessionId?: string, project?: string) {
      return read.get(id, sessionId ?? null, project ?? null) as Pick<Message,'prompt'|'response'> | undefined
    },
    write({messageId,sessionId,project,prompt,response}: Message) {
      return write.run(messageId, sessionId ?? null, project ?? null, prompt, response).changes === 1
    }
  }
}
