import { randomUUID } from 'node:crypto'
import type { Run, RunContext, Step } from '../../../../shared'

function step(name: string, parent?: Step): Step {
  return {
    id: randomUUID(), name, dependsOn: parent ? [parent.id] : [], status: 'queued',
    startedAt: null, endedAt: null, tokens: null, logs: ['대기 중']
  }
}

export function createRun(modelId: string, prompt: string, context?: RunContext): Run {
  const prepare = step('준비')
  const call = step('모델 호출', prepare)
  return {
    ...context, id: randomUUID(), modelId, prompt, response: '', status: 'queued',
    createdAt: Date.now(), steps: [prepare, call, step('응답 저장', call)]
  }
}

export function stop(run: Run, reason: string, failed = false) {
  run.status = failed ? 'failed' : 'cancelled'
  for (const item of run.steps) {
    if (item.status !== 'running' && item.status !== 'queued') continue
    item.logs.push(item.status === 'queued' && failed ? '선행 단계 실패로 취소' : reason)
    item.status = item.status === 'running' ? run.status : 'cancelled'
    item.endedAt = Date.now()
  }
}

export function startStep(run: Run, item: Step) {
  run.status = 'running'
  item.status = 'running'
  item.startedAt = Date.now()
  item.logs.push(item.name + ' 시작')
}

export function completeStep(run: Run, item: Step) {
  item.status = 'completed'
  item.endedAt = Date.now()
  item.logs.push(item.name + ' 완료')
  if (item === run.steps.at(-1)) run.status = 'completed'
}

export function logSelectionChanges(previous: Run, current: Run, item: Step) {
  const from = previous.modelName ?? previous.modelId
  const to = current.modelName ?? current.modelId
  if (from !== to) {
    item.logs.push(`모델 변경: ${from} → ${to}`)
  } else if (previous.modelId !== current.modelId) {
    item.logs.push(`모델 변경: ${from} (${previous.modelId}) → ${to} (${current.modelId})`)
  }
  // Older snapshots may omit the selection. Only compare known values.
  for (const [key, label] of [['role', '역할'], ['effort', '추론 강도']] as const) {
    if (previous[key] && current[key] && previous[key] !== current[key]) {
      item.logs.push(`${label} 변경: ${previous[key]} → ${current[key]}`)
    }
  }
}
