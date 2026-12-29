import { reviewTask, type Verification, type Verdict, type ReviewResult } from '../domain/review'
import { guarded, ExecutionBlocked, reportStop, type ExecutionGuard } from './executionGuard'

export type ReviewPorts = {
  verify: (() => Promise<Verification>) | null
  inspect: (result: Verification | null) => Promise<Verdict>
  rework: (reason: string, round: number) => Promise<void>
  save: (result: ReviewResult) => void
}

export async function runReview(guard: ExecutionGuard, ports: ReviewPorts, reworks = 0) {
  try {
    for (;;) {
      const verify = ports.verify
      const result = await reviewTask(reworks,
        verify ? () => guarded(guard, 'verify', verify) : null,
        input => guarded(guard, 'inspect', () => ports.inspect(input)))
      guard.signal.throwIfAborted()
      ports.save(result)
      if (result.action === 'complete') return 'completed' as const
      if (result.action === 'report') return reportStop(guard, 'review', result.reason)
      reworks = result.reworks
      await guarded(guard, 'rework', () => ports.rework(result.reason, reworks))
    }
  } catch (error) {
    if (!(error instanceof ExecutionBlocked)) throw error
    return reportStop(guard, 'review', error.message)
  }
}
