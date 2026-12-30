import type { Handle } from '../../../common/ipc'
import type { DeletionRequest } from '../dto/deletion'

export function registerRetentionController(handle: Handle, retention: { remove(input: DeletionRequest): void }) {
  handle('retention:delete', (...args: unknown[]) => {
    const input = args[0]
    if (args.length !== 1 || !input || typeof input !== 'object' || Array.isArray(input) ||
        !Object.hasOwn(input, 'project') || !Object.hasOwn(input, 'scope') || !Object.hasOwn(input, 'sessionId') ||
        Object.keys(input).length !== 3)
      throw new Error('프로젝트와 삭제 범위를 확인하세요.')
    const { project, sessionId, scope } = input as Record<string, unknown>
    if (typeof sessionId !== 'string' || !sessionId || sessionId !== sessionId.trim() ||
      typeof project !== 'string' || !project || project !== project.trim() || project.length > 60 ||
        /[\x00-\x1f]/.test(project) || (scope !== 'metrics' && scope !== 'all'))
      throw new Error('프로젝트와 삭제 범위를 확인하세요.')
    try {
      retention.remove({ project, sessionId, scope })
    } catch {
      throw new Error('삭제하지 못했습니다. 실행 중인 작업, 대기 중인 승인, 미반영 변경을 확인하세요.')
    }
  })
}
