import type { DecisionStore } from '../../decision/service/decisionService'

export type Operation = 'verify' | 'inspect' | 'rework' | 'retry'
export type ExecutionGuard = {
  runId: string
  sessionId: string
  modelId: string
  signal: AbortSignal
  decisions: Pick<DecisionStore, 'receive'>
  authorize: (operation: Operation, signal: AbortSignal) => Promise<boolean>
  withinBudget: () => boolean
  isolated: () => boolean
}

export class ExecutionBlocked extends Error {}

export async function guarded<T>(guard: ExecutionGuard, operation: Operation, invoke: () => Promise<T>) {
  guard.signal.throwIfAborted()
  const allowed = await guard.authorize(operation, guard.signal)
  guard.signal.throwIfAborted()
  if (allowed !== true) throw new ExecutionBlocked('실행 승인 거절')
  if (guard.withinBudget() !== true) throw new ExecutionBlocked('예산 또는 사용량 확인 필요')
  if (guard.isolated() !== true) throw new ExecutionBlocked('격리 작업 폴더 확인 필요')
  guard.signal.throwIfAborted()
  const result = await invoke()
  guard.signal.throwIfAborted()
  return result
}

export function reportStop(guard: ExecutionGuard, stage: 'review' | 'retry', reason: string) {
  guard.signal.throwIfAborted()
  const label = stage === 'review' ? '검수' : '재시도'
  guard.decisions.receive(guard.sessionId, stage + ':' + guard.runId,
    label + ' 중단 · ' + guard.runId + ' · ' + reason, { kind: 'decision', reason }, guard.modelId)
  return 'stopped' as const
}
