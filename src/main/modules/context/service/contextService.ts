import type { DatabaseSync } from 'node:sqlite'
import { allowedBackground, measureContext, type CompressionRequest, type Summarize } from '../domain/compression'
import { sessionKey, usagePercent } from '../domain/usage'
import type { ContextSession } from '../dto/context'
import { createContextRepository } from '../repository/contextRepository'

export function createContextService(db: DatabaseSync) {
  const repo = createContextRepository(db)
  const summaries = new Map<string, { input: string, result: Promise<string | null> }>()
  return {
    async compress(session: ContextSession, request: CompressionRequest, summarize: Summarize) {
      const key = sessionKey(session)
      const { percent, target } = measureContext(request.usage)
      repo.recordUsage(key, percent)
      const background = allowedBackground(key, request)
      if (!target || !background.length || !repo.get(key).autoCompress) return background

      const scope = JSON.stringify([key, request.provider])
      const input = JSON.stringify([target, background, request.grant?.provider,
        request.history.map(turn => turn.provider)])
      let entry = summaries.get(scope)
      if (!entry || entry.input !== input) {
        const result = Promise.resolve().then(() => summarize(structuredClone(background), target))
          .then(text => typeof text === 'string' && text.trim() ? text : null)
          .catch(() => null)
        entry = { input, result }
        summaries.set(scope, entry)
      }
      const summary = await entry.result
      if (summaries.get(scope) !== entry || !repo.get(key).autoCompress) return background
      if (!summary) {
        summaries.delete(scope)
        return background
      }
      return { summary }
    },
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
