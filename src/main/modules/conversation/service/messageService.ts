import type { DatabaseSync } from 'node:sqlite'
import { createMessageRepository, type Message } from '../repository/messageRepository'

export function createMessageService(db: DatabaseSync) {
  const repo = createMessageRepository(db)
  function validate(id: string, sessionId?: string, project?: string) {
    if (typeof id !== 'string' || !id.trim() ||
        [sessionId,project].some(value => value !== undefined && typeof value !== 'string'))
      throw new Error('메시지 식별자와 소속을 확인하세요.')
  }
  return {
    save(input: Message) {
      validate(input.messageId, input.sessionId, input.project)
      if (typeof input.prompt !== 'string' || typeof input.response !== 'string' || !repo.write(input))
        throw new Error('기존 메시지의 소속이나 원문을 변경할 수 없습니다.')
    },
    get(id: string, sessionId?: string, project?: string) {
      validate(id, sessionId, project)
      const message = repo.read(id, sessionId, project)
      if (!message) throw new Error('해당 대화에서 메시지를 찾을 수 없습니다.')
      return message
    }
  }
}
