import type { ChangeReview, InspectionResult, InboxReport, ReviewAction } from '../../../../shared'
import type { Handle } from '../../../common/ipc'

interface ReviewService {
  list(): { id:string; project?:string }[]
  limit(): number
  setLimit(value: number): void
  reviewChanges(project: string, runId: string): Promise<ChangeReview | null>
  finishReview(project: string, runId: string, revision: string, action: ReviewAction): Promise<void>
}

function token(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new Error('잘못된 ' + field + ' 입력입니다.')
  return value
}

export function registerOrchestrationController(handle: Handle, runs: ReviewService,
  edit: {
    resumable(sessionId:string):string[]
    resume(sessionId:string,id:string):Promise<void>
    plan(project: string, rootId: string): Promise<void>
    request(project: string, rootId: string): Promise<void>
    pendingReports(project: string): InboxReport[]
    markProcessed(project: string, id: number): boolean
  }, inspect: (project:string, runId:string, revision:string, expected:string) => Promise<InspectionResult>) {
  handle('orchestration:inspect', (project:unknown, id:unknown, revision:unknown, expected:unknown) =>
    inspect(token(project,'프로젝트'),token(id,'실행'),token(revision,'버전'),token(expected,'검수 설정')))
  handle('orchestration:resumable',(session:unknown)=>edit.resumable(token(session,'세션')))
  handle('orchestration:resume',(session:unknown,id:unknown)=>edit.resume(token(session,'세션'),token(id,'승인')))
  handle('orchestration:pendingReports', (project: unknown) =>
    edit.pendingReports(token(project, '프로젝트')))
  handle('orchestration:markProcessed', (project: unknown, id: unknown) => {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw new Error('잘못된 보고 ID입니다.')
    return edit.markProcessed(token(project, '프로젝트'), id)
  })
  handle('orchestration:plan', (project:unknown, rootId:unknown) =>
    edit.plan(token(project, '프로젝트'), token(rootId, '원본 요청')))
  handle('orchestration:edit', (project:unknown, rootId:unknown) =>
    edit.request(token(project, '프로젝트'), token(rootId, '원본 요청')))
  handle('orchestration:limit', () => runs.limit())
  handle('orchestration:setLimit', (value: unknown) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      throw new Error('동시 실행 한도는 양의 정수여야 합니다.')
    runs.setLimit(value)
  })
  handle('orchestration:review', async (project: unknown, runId: unknown): Promise<ChangeReview | null> => {
    const review = await runs.reviewChanges(token(project, '프로젝트'), token(runId, '작업 ID'))
    if (!review) {
      if (runs.list().some(run => run.project === project && run.id === runId)) return null
      throw new Error('검토할 작업을 찾을 수 없습니다.')
    }
    return {
      revision: review.revision,
      changes: review.changes.map(({ path, diff }) => ({ path, diff })),
      conflicts: review.conflicts.map(({ path, lineOverlap, runId }) => ({ path, lineOverlap, runId }))
    }
  })
  handle('orchestration:finish', (project: unknown, runId: unknown, revision: unknown, action: unknown) => {
    if (action !== 'apply' && action !== 'discard') throw new Error('잘못된 변경 처리 선택입니다.')
    return runs.finishReview(token(project, '프로젝트'), token(runId, '작업 ID'), token(revision, '검토 버전'), action)
  })
}
