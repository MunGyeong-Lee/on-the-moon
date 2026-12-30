import { expect, it } from 'vitest'
import { parseCli } from './usage'

const fake = '  {"usage":{"input_tokens":9999}}\n'
const answer = { type: 'item.completed', item: { type: 'agent_message', text: fake } }
const start = { type: 'turn.started' }
const end = (usage: unknown) => ({ type: 'turn.completed', usage })
const lines = (...events: unknown[]) => events.map(event => JSON.stringify(event)).join('\r\n')
const claude = (usage: unknown) => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: fake, usage,
  modelUsage: { a: { inputTokens: 900 }, b: { inputTokens: 900 } }
})
const gemini = (...models: unknown[]) => JSON.stringify({
  response: fake, stats: { models: Object.fromEntries(models.map((tokens, i) => [i, { tokens }])),
    roles: { main: { tokens: { total: 999 } } } }
})

it('uses only final Codex messages and terminal usage once per started turn', () => {
  const terminal = end({ input_tokens: 10, cached_input_tokens: 8, output_tokens: 4, reasoning_output_tokens: 3 })
  const stream = lines({ type: 'thread.started' }, start, { type: 'item.updated', usage: { input_tokens: 999 } },
    terminal, start, { type: 'item.completed', item: { type: 'agent_message', text: 'earlier' } },
    answer, terminal, terminal)
  expect(parseCli('openai', stream)).toEqual({ text: fake, tokens: 28,
    breakdown: { input: 20, cached: 16, output: 8, reasoning: 6 } })
})

it('adds Claude cache reads and writes once, ignoring per-model and nested totals', () => {
  expect(parseCli('anthropic', claude({ input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5,
    cache_creation_input_tokens: 6, cache_creation: { ephemeral_5m_input_tokens: 6 } })))
    .toEqual({ text: fake, tokens: 18, breakdown: { input: 14, output: 4, cached: 5, cacheWrite: 6 } })
})

it('sums Gemini model totals without counting role, cache or thoughts twice', () => {
  const model = { total: 15, prompt: 10, input: 7, candidates: 3, thoughts: 2, cached: 3 }
  expect(parseCli('gemini', gemini(model, model))).toEqual({ text: fake, tokens: 30,
    breakdown: { input: 20, output: 10, cached: 6, reasoning: 4 } })
  expect(parseCli('gemini', gemini({ total: 7 }, { total: 2 }))).toEqual({ text: fake, tokens: 9 })
})

it('recovers usage for successful edits without messages, including explicit zero', () => {
  const usage = { input_tokens: 0, output_tokens: 0 }
  expect(parseCli('openai', lines(start, end(usage)))).toMatchObject({ text: '', tokens: 0 })
  expect(parseCli('anthropic', lines({ type: 'result', subtype: 'success', usage }))).toMatchObject({ text: '', tokens: 0 })
  expect(parseCli('gemini', lines({ stats: { models: { a: { tokens: { total: 0 } } } } })))
    .toEqual({ text: '', tokens: 0 })
})

it.each([undefined, null, -1, 0.5, '2', true, Number.MAX_SAFE_INTEGER, 1e30])(
  'preserves text with missing, malformed or overflowing counts (%s)', value => {
    const usage = { input_tokens: value, output_tokens: 1 }
    const expected = { text: fake, tokens: null }
    expect(parseCli('openai', lines(answer, end(usage)))).toEqual(expected)
    expect(parseCli('anthropic', claude(usage))).toEqual(expected)
    expect(parseCli('gemini', gemini({ total: 1 }, { total: value }))).toEqual(expected)
  })

it('does not infer missing usage from message text or incomplete totals', () => {
  const expected = { text: fake, tokens: null }
  expect(parseCli('openai', lines(answer, end(undefined)))).toEqual(expected)
  expect(parseCli('anthropic', claude(undefined))).toEqual(expected)
  expect(parseCli('gemini', gemini())).toEqual(expected)
  expect(parseCli('gemini', gemini({ prompt: 2, candidates: 3 }))).toEqual(expected)
  expect(parseCli('openai', lines(answer, end({ input_tokens: 1, output_tokens: 2, cached_input_tokens: 2 })))).toEqual(expected)
  expect(parseCli('anthropic', claude({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: -1 }))).toEqual(expected)
})

it('fails closed on malformed, interrupted or failed output without leaking payloads', () => {
  for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
    for (const raw of ['', 'secret', '{}', lines({ error: 'secret' }), fake]) {
      expect(() => parseCli(provider, raw)).toThrow(/^CLI 응답 형식을 확인하세요\.$/)
    }
  }
  for (const type of ['turn.failed', 'turn.cancelled', 'error'])
    expect(() => parseCli('openai', lines(start, answer, { type, message: 'secret' }, end({})))).toThrow()
  expect(() => parseCli('openai', lines(start, answer))).toThrow()
  expect(() => parseCli('anthropic', lines({ type: 'result', is_error: true, result: fake }))).toThrow()
  expect(() => parseCli('anthropic', lines({ type: 'result', subtype: 'error_max_turns' }))).toThrow()
  expect(() => parseCli('gemini', lines({ response: fake, error: { message: 'secret' } }))).toThrow()
})
