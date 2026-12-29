import type { Provider } from '../../model/dto/model'
import type { ContextSession } from '../dto/context'

export type Measurement = {
  last?: { totalTokens?: number | null } | null
  modelContextWindow?: number | null
}

export function measureContext(usage?: Measurement | null) {
  const used = usage?.last?.totalTokens
  const limit = usage?.modelContextWindow
  if (used == null || limit == null || !Number.isSafeInteger(used) || !Number.isSafeInteger(limit) ||
      used < 0 || limit <= 0) return { percent: null, target: null }
  const reached = BigInt(used) * 100n >= BigInt(limit) * 35n
  return {
    percent: Math.min(100, used * 100 / limit),
    target: reached ? Number(BigInt(limit) * 15n / 100n) : null
  }
}

type Turn = ContextSession & { provider?: Provider, prompt: string, response: string, status: string }
export type CompressionRequest = {
  provider: Provider
  usage?: Measurement | null
  history: readonly Turn[]
  grant?: ContextSession & { provider: Provider }
}
export type Background = { user: string, assistant: string }[]
export type Summarize = (background: Background, targetTokens: number) => Promise<string>

export function allowedBackground(key: ContextSession, request: CompressionRequest): Background {
  const matches = (item: ContextSession) => item.project === key.project &&
    item.kind === key.kind && item.sessionId === key.sessionId
  const granted = request.grant && matches(request.grant) && request.grant.provider === request.provider
  return request.history.filter(turn => matches(turn) && turn.status === 'completed' &&
    turn.provider && (turn.provider === request.provider || granted))
    .map(turn => ({ user: turn.prompt, assistant: turn.response }))
}
