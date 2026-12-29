import type { ExecutionGuard } from '../../execution/service/executionGuard'
import { runReview, type ReviewPorts } from '../../execution/service/reviewService'

export type ReviewSetup = { guard: ExecutionGuard; ports: ReviewPorts; reworks: number }

// No review invocation or disclosure is permitted without a configured reviewer.
export async function reviewEdit(setup?: ReviewSetup) {
  if (!setup) return 'pending'
  return runReview(setup.guard, setup.ports, setup.reworks)
}
