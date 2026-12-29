export type CliFailure = 'transient' | 'authentication' | 'budget' | 'permanent'
export type CliOutcome = 'completed' | 'running' | 'unknown' | 'not-started'
export type RetryDecision =
  | { action: 'stop'; reason: Exclude<CliFailure, 'transient'> | 'limit' | 'running' | 'unknown' }
  | { action: 'completed' }
  | { action: 'retry'; retries: number }

export type RetryChecks = {
  waitUntil: (timestamp: number, signal: AbortSignal) => Promise<void>
  waitOnline: (signal: AbortSignal) => Promise<void>
  online: () => boolean
  lookup: (signal: AbortSignal) => Promise<CliOutcome>
}

// Bind checks to a single live CLI execution. This does not authorize a new call.
export async function decideRetry(
  failure: CliFailure, retries: number, retryAt: number, checks: RetryChecks, signal: AbortSignal
): Promise<RetryDecision> {
  signal.throwIfAborted()
  if (failure !== 'transient') return { action: 'stop', reason: failure }
  if (!Number.isInteger(retries) || retries < 0 || retries >= 2) return { action: 'stop', reason: 'limit' }
  if (!Number.isSafeInteger(retryAt) || retryAt < 0) return { action: 'stop', reason: 'unknown' }
  try {
    if (retryAt > Date.now()) await checks.waitUntil(retryAt, signal)
    signal.throwIfAborted()
    if (!checks.online()) await checks.waitOnline(signal)
    signal.throwIfAborted()
    if (!checks.online() || Date.now() < retryAt) return { action: 'stop', reason: 'unknown' }
    const outcome = await checks.lookup(signal)
    signal.throwIfAborted()
    if (outcome === 'completed') return { action: 'completed' }
    if (outcome === 'running') return { action: 'stop', reason: 'running' }
    if (outcome === 'not-started' && checks.online() && Date.now() >= retryAt)
      return { action: 'retry', retries: retries + 1 }
  } catch {
    signal.throwIfAborted()
  }
  return { action: 'stop', reason: 'unknown' }
}
