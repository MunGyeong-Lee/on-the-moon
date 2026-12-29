import type { Task } from '../dto/task'
import { validatePlan } from './scheduler'

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isTask(value: unknown): value is Task {
  return hasFields(value, ['id', 'prompt', 'dependsOn'])
    && nonBlank(value.id) && nonBlank(value.prompt)
    && Array.isArray(value.dependsOn) && value.dependsOn.every(nonBlank)
}

export function parsePlan(raw: string): Task[] {
  let plan: unknown
  try {
    plan = JSON.parse(raw)
  } catch {
    throw new Error('작업 계획 JSON을 읽을 수 없습니다.')
  }
  if (!hasFields(plan, ['tasks']) || !Array.isArray(plan.tasks)
    || !plan.tasks.length || !plan.tasks.every(isTask)) {
    throw new Error('작업 계획 형식이 올바르지 않습니다.')
  }
  validatePlan(plan.tasks)
  return plan.tasks
}

export function planPrompt(prompt: string): string {
  if (!nonBlank(prompt)) throw new Error('작업 요청이 비어 있습니다.')
  return [
    '요청을 실행하거나 파일을 변경하지 말고 하위 작업 계획만 작성하세요.',
    '설명, 코드 블록, 추가 필드 없이 다음 형식의 JSON 객체 하나만 반환하세요.',
    '{"tasks":[{"id":"a","prompt":"작업 내용","dependsOn":[]}]}',
    '작업은 한 개 이상이며 각 id는 고유해야 합니다. id와 prompt는 비어 있지 않은 문자열입니다.',
    'dependsOn에는 계획 안의 선행 작업 id만 중복 없이 넣고 순환을 피하세요. 선행 작업이 없으면 []를 쓰세요.',
    '원 요청(JSON 문자열)',
    JSON.stringify(prompt)
  ].join('\n')
}
