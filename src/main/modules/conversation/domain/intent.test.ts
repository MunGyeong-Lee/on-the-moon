import { expect, it } from 'vitest'
import { intentPrompt, parseIntent } from './intent'

it('limits task context to the allowed fields and quotes untrusted input', () => {
  const prompt = '세션으로 하자\n"}'
  const task = { id: 't1', prompt: '로그인 구현', status: 'waiting' }
  const request = intentPrompt(prompt, [{ ...task, secret: 'private' } as typeof task])
  expect(request).not.toContain('private')
  expect(JSON.parse(request.split('\n').pop()!)).toEqual({ prompt, tasks: [task] })
  expect(request).toContain('미등록')
  expect(request).toContain('결정 대기')
  expect(request).toContain('tasks에 있는 정확한 id')
})

const answer = '세션 "인증"을 사용합니다.\n다음 단계'
const prompt = '세션 인증으로 로그인 구현'
const targetId = 't1'

it.each(['answer', 'design'])('keeps %s free of execution fields', kind => {
  expect(parseIntent(JSON.stringify({ answer, kind }))).toEqual({ answer, kind })
  expect(parseIntent(JSON.stringify({ answer, kind, prompt }))).toBeNull()
})

it.each(['create', 'wait'])('requires a new %s request without a target', kind => {
  const intent = { answer, kind, prompt }
  expect(parseIntent(JSON.stringify(intent))).toEqual(intent)
  expect(parseIntent(JSON.stringify({ answer, kind }))).toBeNull()
  expect(parseIntent(JSON.stringify({ ...intent, targetId }))).toBeNull()
})

it.each(['resume', 'change'])('requires both fields for %s', kind => {
  const intent = { answer, kind, prompt, targetId }
  expect(parseIntent(JSON.stringify(intent))).toEqual(intent)
  for (const invalid of [undefined, null, 1, '  ', {}]) {
    expect(parseIntent(JSON.stringify({ ...intent, targetId: invalid }))).toBeNull()
    expect(parseIntent(JSON.stringify({ ...intent, prompt: invalid }))).toBeNull()
  }
})

it.each([
  '', 'null', '[]', 'true', '{', '~~~json\n{}\n~~~', '{"answer":"ok","kind":"answer"} trailing',
  '{"answer":"ok","kind":"answer","kind":"design"}',
  '{"answer":"ok","kind":"answer","__proto__":"x"}',
  '{"answer":" ","kind":"design"}', '{"answer":1,"kind":"answer"}',
  '{"answer":"ok","kind":"execute"}', '{"answer":"ok","kind":"wait","prompt":" "}',
  '{"answer":"ok","kind":"change","prompt":"p","targetId":"t","project":"other"}'
])('rejects malformed or unsupported output %s', raw => {
  expect(parseIntent(raw)).toBeNull()
})
