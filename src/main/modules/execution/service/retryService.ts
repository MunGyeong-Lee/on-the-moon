import { decideRetry, type CliFailure, type RetryChecks, type RetryDecision } from '../domain/retry'
import { ExecutionBlocked, guarded, reportStop, type ExecutionGuard } from './executionGuard'

export type FailedAttempt = { failure: CliFailure; retryAt: number; checks: RetryChecks }
export type RetryPorts = {
  save: (failure: CliFailure, decision: RetryDecision) => void
  attempt: (number: number) => Promise<FailedAttempt | null>
}

const reasons = {
  authentication: 'CLI 인증 실패', budget: '예산 한도 도달', permanent: '재시도할 수 없는 오류',
  limit: '재시도 한도 도달', running: '기존 실행 진행 중', unknown: '기존 실행 여부 미확인'
}

// Enter only after a failed attempt. A recovered result is never submitted again.
export async function runRetry(guard: ExecutionGuard, ports: RetryPorts, failed: FailedAttempt, retries = 0) {
  for (;;) {
    const { failure, retryAt, checks } = failed
    const decision = await decideRetry(failure, retries, retryAt, checks, guard.signal)
    guard.signal.throwIfAborted()
    if (decision.action !== 'retry') {
      ports.save(failure, decision)
      if (decision.action === 'completed') return 'recovered' as const
      return reportStop(guard, 'retry', reasons[decision.reason])
    }
    retries = decision.retries
    try {
      const next = await guarded(guard, 'retry', async () => {
        if (!checks.online() || Date.now() < retryAt) throw new ExecutionBlocked('연결 또는 대기 시간 확인 필요')
        const latest = await decideRetry(failure, retries - 1, retryAt, checks, guard.signal)
        guard.signal.throwIfAborted()
        if (latest.action !== 'retry') {
          ports.save(failure, latest)
          return latest
        }
        if (!guard.withinBudget() || !guard.isolated()) throw new ExecutionBlocked('예산 또는 격리 상태 변경')
        ports.save(failure, decision)
        guard.signal.throwIfAborted()
        return ports.attempt(retries)
      })
      if (next === null) return 'completed' as const
      if ('action' in next) {
        if (next.action === 'completed') return 'recovered' as const
        return reportStop(guard, 'retry', reasons[next.reason])
      }
      failed = next
    } catch (error) {
      if (!(error instanceof ExecutionBlocked)) throw error
      return reportStop(guard, 'retry', error.message)
    }
  }
}
