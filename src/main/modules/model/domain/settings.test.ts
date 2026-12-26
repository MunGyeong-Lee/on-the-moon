import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { createModelRepository } from '../repository/modelRepository'
import {
  publicModel, supportedEfforts, supportsTemperature, validateModelId,
  validateRequest, validateSettings, type StoredModel
} from './settings'

const row: StoredModel = {
  id: '12345678-1234-4321-8123-123456789abc', provider: 'openai', mode: 'api',
  model: 'gpt-5.5', temperature: 0, maxTokens: 1, secret: null
}

it('accepts inclusive settings limits and rejects invalid values', () => {
  validateModelId(row.id)
  expect(() => validateModelId(row.id.slice(1))).toThrow(/ID/)
  validateSettings(row)
  validateSettings({ ...row, provider: 'anthropic', temperature: 1, timeoutSeconds: 1 })
  validateSettings({
    ...row, temperature: 2, maxTokens: 1_000_000, timeoutSeconds: 2_147_483,
    model: 'a'.repeat(128), apiKey: 'k'.repeat(4096)
  })
  for (const field of [
    { temperature: -1 }, { temperature: 2.01 }, { temperature: NaN },
    { provider: 'anthropic' as const, temperature: 1.01 },
    { maxTokens: -1 }, { maxTokens: 0 }, { maxTokens: 1.5 }, { maxTokens: 1_000_001 },
    { timeoutSeconds: 0 }, { timeoutSeconds: 1.1 }, { timeoutSeconds: 2_147_484 },
    { model: 'a'.repeat(129) }, { model: '-invalid' }, { apiKey: 'k'.repeat(4097) }
  ]) expect(() => validateSettings({ ...row, ...field })).toThrow(/제한 시간|생성 설정/)
  const apiKey = 'private value'
  const invalidKey = () => validateSettings({ ...row, apiKey })
  expect(invalidKey).toThrow(/키 형식/)
  expect(invalidKey).not.toThrow(apiKey)
})

const codex = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
const api = ['default', 'low', 'medium', 'high']
it.each([
  ['openai', 'cli', 'gpt-5.5', codex.slice(0, 6)],
  ['openai', 'cli', 'gpt-5.2-codex', codex.slice(0, 6)],
  ['openai', 'cli', 'gpt-5.6-luna', codex.slice(0, 7)],
  ['openai', 'cli', 'gpt-5.6-luna-alt', codex],
  ['anthropic', 'cli', 'haiku', ['default']],
  ['anthropic', 'cli', 'haiku-alt', [...api, 'xhigh', 'max']],
  ['gemini', 'cli', 'gemini-3-pro-preview', ['default']],
  ['openai', 'api', 'gpt-5.5', api],
  ['openai', 'api', 'gpt-5.5-alt', ['default']],
  ['anthropic', 'api', 'claude-opus-4-8', api],
  ['anthropic', 'api', 'opus', ['default']],
  ['gemini', 'api', 'gemini-3-pro-preview', ['default', 'low', 'high']],
  ['gemini', 'api', 'gemini-3.1-pro-preview', api]
] as const)('checks %s %s %s effort choices', (provider, mode, model, expected) => {
  const target = { ...row, provider, mode, model }
  expect(supportedEfforts(target)).toEqual(expected)
  for (const effort of codex) {
    const request = () => validateRequest(target, 'hello', effort)
    if (expected.some(choice => choice === effort)) request()
    else expect(request).toThrow(/선택 가능한 값/)
  }
})

it('distinguishes temperature support by provider and connection', () => {
  expect(supportsTemperature(row)).toBe(false)
  expect(supportsTemperature({ ...row, model: 'gpt-4o' })).toBe(true)
  expect(supportsTemperature({ ...row, provider: 'anthropic', model: 'claude-opus-4-6' })).toBe(true)
  expect(supportsTemperature({ ...row, provider: 'anthropic', model: 'claude-opus-4-7' })).toBe(false)
  const gemini = { ...row, provider: 'gemini' as const, model: 'gemini-3-pro-preview' }
  expect(supportsTemperature(gemini)).toBe(true)
  expect(supportsTemperature({ ...gemini, mode: 'cli' })).toBe(false)
})

it('preserves legacy IDs and ciphertext while exposing only key presence', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const secret = Uint8Array.of(0, 255, 42)
    db.exec('CREATE TABLE models (id TEXT PRIMARY KEY, provider TEXT, mode TEXT, model TEXT, temperature REAL, maxTokens INTEGER, secret BLOB)')
    db.prepare('INSERT INTO models VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.provider, row.mode, row.model, row.temperature, row.maxTokens, secret)
    const repo = createModelRepository(db)
    const legacy = repo.find(row.id)!
    expect(legacy).toEqual({ ...row, secret, timeoutSeconds: 120 })
    const { secret: _, ...fields } = row
    expect(publicModel(legacy)).toEqual({ ...fields, timeoutSeconds: 120, hasKey: true })
    expect(publicModel(row)).toEqual({ ...fields, hasKey: false })
    const edited = { ...legacy, maxTokens: 42, timeoutSeconds: 60 }
    repo.save(edited)
    const fresh = { ...row, id: 'aaaaaaaa-1234-4321-8123-123456789abc' }
    repo.save(fresh)
    const reopened = createModelRepository(db)
    expect(reopened.find(row.id)).toEqual({ ...edited, secret })
    expect(reopened.find(fresh.id)).toEqual({ ...fresh, timeoutSeconds: 120 })
  } finally {
    db.close()
  }
})
