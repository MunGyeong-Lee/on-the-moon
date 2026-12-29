import type { Handle } from '../../../common/ipc'
import type { createSessions } from '../service/conversationService'

export function registerConversationController(
  handle: Handle,
  sessions: ReturnType<typeof createSessions>,
  changed: () => void
) {
  handle('sessions:list', sessions.list)
  handle('sessions:create', (project: string) => {
    const result = sessions.create(project)
    changed()
    return result
  })
}
