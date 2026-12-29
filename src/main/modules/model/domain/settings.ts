import type { Effort } from '../../agent/dto/agent'
import type { Model, ModelInput } from '../dto/model'

export const defaultTimeoutSeconds = 120

export const selectCliMessage = 'CLI 모델을 다시 선택하세요.'

export function validateModelId(id: string) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('잘못된 모델 ID입니다.')
}

export function validateSettings(input: ModelInput) {
  if (!input || typeof input !== 'object') throw new Error('잘못된 모델 설정입니다.')
  const { provider, mode, model, temperature, maxTokens, timeoutSeconds = defaultTimeoutSeconds } = input
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds * 1000 > 2_147_483_647) {
    throw new Error('제한 시간은 1~2,147,483초 사이의 정수로 입력하세요.')
  }
  if (!['openai', 'anthropic', 'gemini'].includes(provider) || mode !== 'cli' ||
      typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model) ||
      !Number.isFinite(temperature) || temperature < 0 || temperature > (provider === 'anthropic' ? 1 : 2) ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000 ||
      'apiKey' in input || 'secret' in input) {
    throw new Error('CLI 공급자와 모델 이름, 생성 설정을 확인하세요.')
  }
}

export function validateRequest(row: Model, prompt: string, effort: Effort) {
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
  if (mode !== 'cli') return []
  if (provider === 'openai') {
    const codex: Effort[] = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
    if (model === 'gpt-5.5' || model === 'gpt-5.2-codex') return codex.slice(0, codex.indexOf('max'))
    if (model === 'gpt-5.6-luna') return codex.slice(0, codex.indexOf('ultra'))
    return codex
  }
  if (provider === 'anthropic' && model !== 'haiku') return ['default', 'low', 'medium', 'high', 'xhigh', 'max']
  return ['default']
}
