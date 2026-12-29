import type { DatabaseSync } from 'node:sqlite'
import { sessionKey, usagePercent } from '../domain/usage'
import type { ContextSession } from '../dto/context'
import { createContextRepository } from '../repository/contextRepository'

export function createContextService(db: DatabaseSync) {
  const repo = createContextRepository(db)
  return {
    get(session: ContextSession) {
      return repo.get(sessionKey(session))
    },
    recordUsage(session: ContextSession, percent: number | null) {
      const key = sessionKey(session)
      repo.recordUsage(key, usagePercent(percent))
      return repo.get(key)
    },
    setAutoCompress(session: ContextSession, enabled: boolean) {
      const key = sessionKey(session)
      if (typeof enabled !== 'boolean') throw new Error('자동 압축 설정을 확인하세요.')
      repo.setAutoCompress(key, enabled)
      return repo.get(key)
    }
  }
}
