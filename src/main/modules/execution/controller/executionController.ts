import type { Handle } from '../../../common/ipc'
import type { createRuns } from '../service/executionService'

export function registerExecutionController(handle: Handle, runs: ReturnType<typeof createRuns>) {
  handle('runs:list', runs.list)
  handle('runs:start', runs.start)
  handle('runs:cancel', runs.cancel)
}
