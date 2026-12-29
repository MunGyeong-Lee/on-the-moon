import type { Handle } from '../../../common/ipc'
import type { createSessions } from '../../conversation/service/conversationService'
import type { createRuns } from '../../execution/service/executionService'
import { sessionKey } from '../domain/usage'
import type { ContextSession } from '../dto/context'
import type { createContextService } from '../service/contextService'

export function registerContextController(handle: Handle, context: ReturnType<typeof createContextService>,
  sessions: Pick<ReturnType<typeof createSessions>, 'get'>, runs: Pick<ReturnType<typeof createRuns>, 'list'>) {
  function resolve(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('컨텍스트 세션을 확인하세요.')
    const key = sessionKey(input as ContextSession)
    if (key.kind === 'worker') {
      const worker = runs.list().find(run => run.id === key.sessionId && run.project === key.project)
      if (!worker?.sessionId || !worker.messageId || worker.messageId === worker.id)
        throw new Error('하위 실행을 확인하세요.')
      sessions.get(worker.sessionId, key.project)
    } else sessions.get(key.sessionId, key.project)
    return key
  }

  handle('context:get', (input: unknown) => context.get(resolve(input)))
  handle('context:setAutoCompress', (input: unknown, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('자동 압축 설정을 확인하세요.')
    return context.setAutoCompress(resolve(input), enabled)
  })
}
