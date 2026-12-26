import type { Effort } from '../../agent/dto/agent'
import type { Model, ModelInput } from '../dto/model'

export const defaultTimeoutSeconds = 120

export type StoredModel = Omit<Model, 'hasKey'> & { secret: Uint8Array | null }

export function publicModel({ secret, ...model }: StoredModel): Model {
  return { ...model, hasKey: !!secret }
}

export function validateModelId(id: string) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('잘못된 모델 ID입니다.')
}

export function validateSettings(input: ModelInput) {
  if (!input || typeof input !== 'object') throw new Error('잘못된 모델 설정입니다.')
  const { provider, mode, model, temperature, maxTokens, apiKey, timeoutSeconds = defaultTimeoutSeconds } = input
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds * 1000 > 2_147_483_647) {
    throw new Error('제한 시간은 1~2,147,483초 사이의 정수로 입력하세요.')
  }
  if (!['openai', 'anthropic', 'gemini'].includes(provider) || !['api', 'cli'].includes(mode) ||
      typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model) ||
      !Number.isFinite(temperature) || temperature < 0 || temperature > (provider === 'anthropic' ? 1 : 2) ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000 ||
      (apiKey !== undefined && (typeof apiKey !== 'string' || !/^[!-~]{0,4096}$/.test(apiKey)))) {
    throw new Error('공급자와 모델 이름, 생성 설정 및 키 형식을 확인하세요.')
  }
}

export function validateRequest(row: StoredModel, prompt: string, effort: Effort) {
  validateSettings(row)
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1_000_000) throw new Error('입력 내용을 확인하세요.')
  const allowed = supportedEfforts(row)
  if (!allowed.includes(effort)) {
    const choices = allowed.map(level => level === 'default' ? '기본값' : level).join(', ')
    throw new Error(`이 연결에서 지원하지 않는 추론 강도입니다. 선택 가능한 값은 ${choices}입니다.`)
  }
}

type Target = Pick<Model, 'provider' | 'mode' | 'model'>

// D-037 reflects product policy based on Orca 1.4.306. Installed CLI versions may differ.
export function supportedEfforts({ provider, mode, model }: Target): Effort[] {
  if (mode === 'cli') {
    if (provider === 'openai') {
      const codex: Effort[] = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      if (model === 'gpt-5.5' || model === 'gpt-5.2-codex') return codex.slice(0, codex.indexOf('max'))
      if (model === 'gpt-5.6-luna') return codex.slice(0, codex.indexOf('ultra'))
      return codex
    }
    if (provider === 'anthropic' && model !== 'haiku') return ['default', 'low', 'medium', 'high', 'xhigh', 'max']
    return ['default']
  }
  const levels: Effort[] = ['default', 'low', 'medium', 'high']
  if (provider === 'openai') {
    if (/^gpt-5(?:\.[1245]|(?:\.4)?-mini)?$/.test(model) || /^o(?:3|4-mini)$/.test(model)) return levels
  }
  if (provider === 'anthropic' && /^claude-(?:opus-(?:4-[5678]|5(?:-[56])?)|sonnet-(?:4-6|5(?:-5)?))$/.test(model)) return levels
  if (provider === 'gemini') {
    if (model === 'gemini-3-pro-preview') return ['default', 'low', 'high']
    if (/^gemini-(?:3-flash-preview|3\.1-pro-preview|3\.[15]-flash-lite|3\.[68]-flash|4-(?:carbon|neon|hydrogen)|helium)$/.test(model)) return levels
  }
  return ['default']
}

export function supportsTemperature({ provider, mode, model }: Target) {
  if (mode === 'cli') return false
  if (provider === 'openai') return !/^(gpt-[56]|o[134])(?:[.-]|$)/.test(model)
  if (provider === 'anthropic') return !/^claude-(?:[a-z]+-(?:4-[78]|5)|mythos|fable)/.test(model)
  return true
}
