import { describe, expect, it } from 'vitest'
import { parsePlan, planPrompt } from './plan'

const task = { id: 'a', prompt: '분석', dependsOn: [] }

describe('parsePlan', () => {
  it('입력 순서와 계획 내부 ID를 유지한다', () => {
    const tasks = [{ id: 'c', prompt: '합류', dependsOn: ['a', 'b'] }, task, { ...task, id: 'b' }]
    expect(parsePlan(JSON.stringify({ tasks }))).toEqual(tasks)
  })

  const valid = JSON.stringify({ tasks: [task] })
  it.each(['', '설명 ' + valid, '```json\n' + valid + '\n```', 'null', '[]', '{}',
    '{"tasks":[]}', '{"tasks":{}}', JSON.stringify({ tasks: [task], approved: true })
  ])('형식 오류를 거부한다 %s', raw => {
    expect(() => parsePlan(raw)).toThrow()
  })

  it.each([
    [null], [{ ...task, id: ' ' }], [{ ...task, prompt: '\t' }], [{ ...task, prompt: 1 }],
    [{ id: 'a', prompt: '분석' }], [{ ...task, extra: true }], [{ ...task, dependsOn: [1] }],
    [task, task], [task, { ...task, id: 'b', dependsOn: ['a', 'a'] }],
    [{ ...task, dependsOn: ['missing'] }], [{ ...task, dependsOn: ['a'] }],
    [{ ...task, dependsOn: ['b'] }, { ...task, id: 'b', dependsOn: ['a'] }]
  ].map(tasks => ({ tasks })))('잘못된 작업 또는 의존성을 거부한다 %#', plan => {
    expect(() => parsePlan(JSON.stringify(plan))).toThrow()
  })
})

it('계획 예시와 원 요청을 별도 JSON으로 전달한다', () => {
  const prompt = '첫 줄\n"두 번째 줄"'
  const lines = planPrompt(prompt).split('\n')
  expect(parsePlan(lines.find(line => line.startsWith('{'))!)).toHaveLength(1)
  expect(JSON.parse(lines.at(-1)!)).toBe(prompt)
  expect(() => planPrompt(' ')).toThrow()
})
