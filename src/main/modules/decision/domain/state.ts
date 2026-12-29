import type { DecisionAnswer, DecisionRecord, DecisionRequest, DecisionResult } from '../dto/decision'

export function answeredStatus(record: DecisionRecord, answer: DecisionAnswer) {
  if (record.status !== 'waiting' || !['approve', 'reject'].includes(answer))
    throw new Error('결정에 응답할 수 없습니다.')
  if (record.kind === 'configure' && answer === 'approve')
    throw new Error('프로젝트 모델 설정이 필요합니다.')
  return answer === 'approve' ? 'approved' : 'rejected'
}

export function decisionRecords(sessionId: string, id: string, title: string,
  request: DecisionRequest, result: DecisionResult): DecisionRecord[] {
  const records: DecisionRecord[] = []
  const base = { sessionId, id, title, createdAt: Date.now(),
    ...(result.modelId ? { modelId: result.modelId } : {}) }
  if (result.decision === 'configure')
    return [{ ...base, kind: 'configure', status: 'waiting', reason: request.reason?.trim() || '프로젝트의 허용 모델 설정을 확인하세요.' }]

  if (request.kind !== 'execution') {
    const selected = request.recommendations?.filter(item =>
      item.modelId === result.modelId && Number.isFinite(item.capability)
      && (item.capability ?? -1) >= (request.requiredDifficulty ?? Infinity)
      && Number.isFinite(item.cost) && (item.cost ?? -1) >= 0)
      .sort((a, b) => Number(a.cost) - Number(b.cost))[0]
    const reason = request.kind === 'model' && selected
      ? [request.reason, selected.modelId, '요구 난이도 ' + request.requiredDifficulty,
        '모델 능력 ' + selected.capability, '적격 모델 중 최저 비용 ' + selected.cost].filter(Boolean).join(' · ')
      : request.reason?.trim() || title
    records.push({ ...base, kind: request.kind, reason,
      status: result.decision === 'ready' ? 'automatic' : 'waiting' })
  }
  if (request.kind === 'execution' || request.action) {
    const automatic = result.permission === 'allowed'
    records.push({ ...base, id: records.length ? id + ':execution' : id, kind: 'execution',
      status: automatic ? 'automatic' : 'waiting',
      reason: [request.action, automatic ? '실행 권한 설정으로 허용' : '실행 승인 필요', request.reason]
        .filter(Boolean).join(' · ') })
  }
  return records
}
