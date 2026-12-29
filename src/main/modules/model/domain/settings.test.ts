import { expect, it } from 'vitest'
import type { Model } from '../dto/model'
import {
  supportedEfforts, validateModelId,
  validateRequest, validateSettings
} from './settings'

const row: Model = {
  id: '12345678-1234-4321-8123-123456789abc', provider: 'openai', mode: 'cli',
  model: 'gpt-5.5', temperature: 0, maxTokens: 1
}

it('accepts inclusive settings limits and rejects invalid values', () => {
  validateModelId(row.id)
  expect(() => validateModelId(row.id.slice(1))).toThrow(/ID/)
  validateSettings(row)
  validateSettings({ ...row, provider: 'anthropic', temperature: 1, timeoutSeconds: 1 })
  validateSettings({
    ...row, temperature: 2, maxTokens: 1_000_000, timeoutSeconds: 2_147_483,
    model: 'a'.repeat(128)
  })
  for (const field of [
    { temperature: -1 }, { temperature: 2.01 }, { temperature: NaN },
    { provider: 'anthropic' as const, temperature: 1.01 },
    { maxTokens: -1 }, { maxTokens: 0 }, { maxTokens: 1.5 }, { maxTokens: 1_000_001 },
    { timeoutSeconds: 0 }, { timeoutSeconds: 1.1 }, { timeoutSeconds: 2_147_484 },
    { model: 'a'.repeat(129) }, { model: '-invalid' }, { apiKey: 'k'.repeat(4097) }
  ]) expect(() => validateSettings({ ...row, ...field })).toThrow(/제한 시간|생성 설정/)
})

const codex = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
const common = ['default', 'low', 'medium', 'high']
it.each([
  ['openai', 'cli', 'gpt-5.5', codex.slice(0, 6)],
  ['openai', 'cli', 'gpt-5.2-codex', codex.slice(0, 6)],
  ['openai', 'cli', 'gpt-5.6-luna', codex.slice(0, 7)],
  ['openai', 'cli', 'gpt-5.6-luna-alt', codex],
  ['anthropic', 'cli', 'haiku', ['default']],
  ['anthropic', 'cli', 'haiku-alt', [...common, 'xhigh', 'max']],
  ['gemini', 'cli', 'gemini-3-pro-preview', ['default']],
] as const)('checks %s %s %s effort choices', (provider, mode, model, expected) => {
  const target = { ...row, provider, mode, model }
  expect(supportedEfforts(target)).toEqual(expected)
  for (const effort of codex) {
    const request = () => validateRequest(target, 'hello', effort)
    if (expected.some(choice => choice === effort)) request()
    else expect(request).toThrow(/선택 가능한 값/)
  }
})
