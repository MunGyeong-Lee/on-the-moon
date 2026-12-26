import { randomUUID } from 'node:crypto'
import { sealKey, openKey } from '../../../infrastructure/security/credentials'
import type { Effort } from '../../agent/dto/agent'
import type { Model, ModelInput } from '../dto/model'
import { api, checkApi, APIConnectionError } from '../../../infrastructure/llm/api'
import { cli, checkCli, CLIConnectionError } from '../../../infrastructure/llm/cli'
import { defaultTimeoutSeconds, type StoredModel, publicModel, validateModelId, validateSettings, validateRequest } from '../domain/settings'
import type { createModelRepository } from '../repository/modelRepository'

export function createProviders(
  repo: ReturnType<typeof createModelRepository>,
  ensureIdle: (id: string) => void
) {
  function lookup(id: string) {
    validateModelId(id)
    const row = repo.find(id)
    if (!row) throw new Error('등록된 모델을 찾을 수 없습니다.')
    return row
  }

  function save(input: ModelInput): Model {
    validateSettings(input)
    const { provider, mode, model, temperature, maxTokens, apiKey } = input
    const previous = input.id === undefined ? undefined : lookup(input.id)
    if (previous) ensureIdle(previous.id)
    const id = previous?.id ?? randomUUID()
    const secret = mode === 'api'
      ? sealKey(apiKey, previous?.provider === provider ? previous.secret : null)
      : null
    repo.save({ id, provider, mode, model, temperature, maxTokens, secret, timeoutSeconds: input.timeoutSeconds ?? previous?.timeoutSeconds })
    return publicModel(lookup(id))
  }

  async function run(id: string, prompt: string, signal: AbortSignal, effort: Effort = 'default') {
    const row = lookup(id)
    validateRequest(row, prompt, effort)
    return withTimeout(row, signal, async (m, bounded) => {
      const result = m.mode === 'cli'
        ? { text: await cli(m, prompt, bounded, effort), tokens: null }
        : await api(m, openKey(row.secret), prompt, bounded, effort)
      if (!result.text.trim()) throw new Error()
      return result
    })
  }

  async function withTimeout<T>(row: StoredModel, signal: AbortSignal, call: (model: Model, bounded: AbortSignal) => Promise<T>) {
    const deadline = new AbortController()
    const bounded = AbortSignal.any([signal, deadline.signal])
    const timer = setTimeout(() => deadline.abort(), (row.timeoutSeconds ?? defaultTimeoutSeconds) * 1000)
    const m = publicModel(row)
    try {
      bounded.throwIfAborted()
      const result = await call(m, bounded)
      bounded.throwIfAborted()
      return result
    } catch (error) {
      if (signal.aborted) throw new DOMException('요청을 취소했습니다.', 'AbortError')
      if (bounded.aborted) throw new Error('응답 대기 시간이 초과되었습니다.')
      if (error instanceof APIConnectionError || error instanceof CLIConnectionError) throw error
      throw new Error(m.mode === 'cli' ? 'CLI 설치 및 로그인 상태와 모델 이름을 확인하세요.' : 'API 키, 모델 설정 및 네트워크 연결을 확인하세요.')
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    list: (): Model[] => repo.list().map(publicModel),
    save,
    remove(id: string): void {
      lookup(id)
      ensureIdle(id)
      repo.remove(id)
    },
    async test(id: string, generate = false): Promise<string> {
      const signal = new AbortController().signal
      if (generate === true) {
        await run(id, 'Reply with OK.', signal)
        return '연결 성공'
      }
      const row = lookup(id)
      validateSettings(row)
      return withTimeout(row, signal, (m, bounded) => m.mode === 'cli'
        ? checkCli(m, bounded)
        : checkApi(m, openKey(row.secret), bounded))
    },
    run
  }
}
