import type { Handle } from '../../../common/ipc'
import type { createRuns } from '../service/executionService'

export function registerExecutionController(handle: Handle, runs: ReturnType<typeof createRuns>) {
  function requireText(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
      throw new Error('잘못된 ' + field + ' 입력입니다.')
    return value
  }

  handle('runs:recordSelection', (sessionId: unknown, project: unknown, modelId: unknown) =>
    runs.recordSelection(requireText(sessionId, '세션'), requireText(project, '프로젝트'), requireText(modelId, '모델')))
  handle('runs:listSelections', (sessionId: unknown, project: unknown) =>
    runs.listSelections(requireText(sessionId, '세션'), requireText(project, '프로젝트')))
  handle('runs:list', runs.list)
  handle('runs:start', runs.start)
  handle('runs:inspectResume', (id: unknown, session: unknown, project: unknown) =>
    runs.inspectResume(requireText(id, '실행'), requireText(session, '세션'), requireText(project, '프로젝트')))
  handle('runs:resume', (id: unknown, session: unknown, project: unknown) =>
    runs.resume(requireText(id, '실행'), requireText(session, '세션'), requireText(project, '프로젝트')))
  handle('runs:cancel', runs.cancel)
}
