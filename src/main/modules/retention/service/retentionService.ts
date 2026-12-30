import type { DatabaseSync } from 'node:sqlite'
import type { DeletionRequest } from '../dto/deletion'
import { validateDeletion } from '../domain/scope'
import { createRetentionRepository } from '../repository/retentionRepository'

export function createRetention(db: DatabaseSync) {
  const records = createRetentionRepository(db)
  return {
    remove(request: DeletionRequest): void {
      const { project, sessionId, scope } = validateDeletion(request)
      let failure = '프로젝트 기록을 삭제하지 못했습니다.'
      try {
        records.transaction(() => {
          const reason = records.blocker(project, sessionId)
          if (reason) {
            failure = reason
            throw new Error(reason)
          }
          if (scope === 'all') records.clearMetrics(project)
          records.clearProject(project)
        })
      } catch {
        throw new Error(failure)
      }
    }
  }
}
