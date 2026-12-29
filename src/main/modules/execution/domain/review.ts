export type Verification = { exitCode: number | null; output: string }
export type Verdict = { approved: true } | { approved: false; reason: string }
export type ReviewResult = { verification: Verification | null; reworks: number } & (
  | { action: 'complete' }
  | { action: 'rework' | 'report'; reason: string }
)

// One round only. The caller persists the result before dispatching any new work.
export async function reviewTask(
  reworks: number,
  verify: (() => Promise<Verification>) | null,
  inspect: (verification: Verification | null) => Promise<Verdict>
): Promise<ReviewResult> {
  if (!Number.isInteger(reworks) || reworks < 0 || reworks > 2)
    throw new Error('재작업 횟수를 확인하세요.')
  const verification = verify ? await verify() : null
  const verdict = await inspect(verification)
  if (verdict.approved === true) return { action: 'complete', verification, reworks }
  if (verdict.approved !== false || !verdict.reason.trim()) throw new Error('검수 사유를 확인하세요.')
  const reason = verdict.reason
  return reworks === 2
    ? { action: 'report', verification, reworks, reason }
    : { action: 'rework', verification, reworks: reworks + 1, reason }
}
