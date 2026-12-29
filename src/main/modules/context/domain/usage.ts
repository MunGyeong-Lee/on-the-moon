import type { ContextSession } from '../dto/context'

export function sessionKey(session: ContextSession): ContextSession {
  const { project, kind, sessionId } = session
  if (typeof project !== 'string' || !project.trim() || project.includes('\0') ||
      typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0') ||
      !['conversation', 'main', 'worker'].includes(kind))
    throw new Error('컨텍스트 세션을 확인하세요.')
  return { project, kind, sessionId }
}

export function usagePercent(value: number | null): number | null {
  if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100))
    throw new Error('컨텍스트 사용률을 확인하세요.')
  return value
}
