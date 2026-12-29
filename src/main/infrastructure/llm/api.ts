import type { Effort } from '../../modules/agent/dto/agent'
import type { Model } from '../../modules/model/dto/model'

import { supportsTemperature } from '../../modules/model/domain/settings'

export class APIConnectionError extends Error {}

function readText(value: unknown): string {
  if (typeof value !== 'string') throw new Error('응답 형식 오류')
  return value
}

export async function api(m: Model, key: string, prompt: string, signal: AbortSignal, effort: Effort) {
  const { model, maxTokens } = m
  const temperature = supportsTemperature(m) ? m.temperature : undefined
  const messages = [{ role: 'user', content: prompt }]
  async function post(url: string, headers: Record<string, string>, body: unknown) {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })
    if (response.status === 401) throw new APIConnectionError('API 인증에 실패했습니다. 키를 확인하세요.')
    if (!response.ok) throw new Error('API 요청 실패')
    return response.json()
  }
  let text: unknown
  let tokens: unknown
  if (m.provider === 'openai') {
    const data = await post('https://api.openai.com/v1/chat/completions', { Authorization: 'Bearer ' + key },
      { model, temperature, max_completion_tokens: maxTokens, messages, reasoning_effort: effort === 'default' ? undefined : effort })
    text = data.choices[0].message.content
    tokens = data.usage?.total_tokens
  } else if (m.provider === 'anthropic') {
    const data = await post('https://api.anthropic.com/v1/messages',
      { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      { model, temperature, max_tokens: maxTokens, messages,
        output_config: effort === 'default' ? undefined : { effort } })
    text = data.content.map((part: { type: string; text?: string }) => part.type === 'text' ? readText(part.text) : '').join('')
    const { input_tokens: input, output_tokens: output } = data.usage ?? {}
    tokens = Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0
      ? input + output : null
  } else {
    const data = await post('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
      { 'x-goog-api-key': key },
      { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature, maxOutputTokens: maxTokens,
        thinkingConfig: effort === 'default' ? undefined : { thinkingLevel: effort.toUpperCase() } } })
    text = data.candidates[0].content.parts.map((part: { thought?: boolean; text?: string }) => part.thought || part.text === undefined ? '' : readText(part.text)).join('')
    tokens = data.usageMetadata?.totalTokenCount
  }
  if (typeof text !== 'string') throw new Error('응답 형식 오류')
  return {
    text: text.replaceAll(key, '[REDACTED]'),
    tokens: typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null
  }
}

export async function checkApi({ provider, model }: Model, key: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const endpoints = {
    openai: 'https://api.openai.com/v1/models/',
    anthropic: 'https://api.anthropic.com/v1/models/',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/models/'
  }
  const headers: Record<string, string> = provider === 'openai'
    ? { Authorization: 'Bearer ' + key }
    : provider === 'anthropic'
      ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
      : { 'x-goog-api-key': key }
  try {
    const response = await fetch(endpoints[provider] + encodeURIComponent(model), {
      method: 'GET', redirect: 'error', headers, signal
    })
    if (response.status === 401) throw new APIConnectionError('API 인증에 실패했습니다. 키를 확인하세요.')
    if (!response.ok) throw new Error()
    const metadata = await response.json()
    const identifier = provider === 'gemini' ? metadata.name : metadata.id
    if (typeof identifier !== 'string' || !identifier.trim()) throw new Error()
    return 'API에서 모델 정보를 조회했습니다. 응답 생성 가능 여부는 확인하지 않았습니다.'
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof APIConnectionError) throw error
    throw new APIConnectionError('모델 정보를 조회하지 못했습니다. API 키와 조회 권한, 모델 이름, 네트워크를 확인하세요.')
  }
}
