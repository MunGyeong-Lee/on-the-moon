import type { DeletionRequest } from '../dto/deletion'

export function validateDeletion({ project, sessionId, scope }: DeletionRequest): DeletionRequest {
  if (typeof sessionId !== 'string' || !sessionId || sessionId !== sessionId.trim() ||
      typeof project !== 'string' || !project || project !== project.trim() ||
      project.length > 60 || project.includes('\0') || (scope !== 'all' && scope !== 'metrics'))
    throw new Error('프로젝트와 삭제 범위를 확인하세요.')
  return { project, sessionId, scope }
}
