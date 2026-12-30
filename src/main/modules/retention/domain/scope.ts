import type { DeletionRequest } from '../dto/deletion'

export function validateDeletion({ project, sessionId, scope }: DeletionRequest): DeletionRequest {
  if (typeof sessionId !== 'string' || !sessionId || sessionId !== sessionId.trim() ||
      typeof project !== 'string' || !project || project !== project.trim() ||
      project.length > 60 || project.includes('\0') || (scope !== 'all' && scope !== 'metrics'))
    throw new Error('프로젝트와 삭제 범위를 확인하세요.')
  if (project === '내 프로젝트') throw new Error('기본 프로젝트는 삭제할 수 없습니다.')
  return { project, sessionId, scope }
}
