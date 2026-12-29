import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { supportedEfforts } from '../domain/settings'
import { createProviders } from './modelService'
import { createModelRepository } from '../repository/modelRepository'
import type { ModelInput } from '../dto/model'

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), available: vi.fn(() => true) }))
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }))
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: mocks.available,
    getSelectedStorageBackend: () => 'mock',
    encryptString: (value: string) => Buffer.from(value).reverse(),
    decryptString: (value: Buffer) => value.reverse().toString()
  }
}))

let db: DatabaseSync
let providers: ReturnType<typeof createProviders>
const request = vi.fn()
const input: ModelInput = { provider: 'openai', mode: 'api', model: 'model-1', apiKey: 'private-key', temperature: 0.3, maxTokens: 321 }
beforeEach(() => {
  db = new DatabaseSync(':memory:')
  providers = createProviders(createModelRepository(db), vi.fn())
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  db.close()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('protects stored credentials and prevents cross-provider reuse', () => {
  const model = providers.save(input)
  expect(providers.list()).toEqual([model])
  expect(Object.keys(model)).not.toContain('secret')
  expect(model).not.toHaveProperty('apiKey')
  expect(Buffer.from(db.prepare('SELECT secret FROM models').get()!.secret as Uint8Array).toString()).not.toContain('private-key')
  expect(providers.save({ ...model, apiKey: '' }).hasKey).toBe(true)
  expect(() => providers.save({ ...model, provider: 'gemini' })).toThrow()
  expect(providers.save({ ...model, mode: 'cli' }).hasKey).toBe(false)
  providers.remove(model.id)
  expect(providers.list()).toEqual([])
})

it.each(['queued', 'running'])('blocks direct edits and removal while %s', state => {
  const repo = createModelRepository(db)
  let busyId: string | undefined
  const service = createProviders(repo, id => {
    if (id === busyId) throw new Error(state)
  })
  const saved = service.save(input)
  const original = repo.find(saved.id)
  busyId = saved.id
  const edit = { ...input, id: saved.id, model: 'model-2', apiKey: 'replacement' }
  expect(() => service.save(edit)).toThrow(state)
  expect(() => service.remove(saved.id)).toThrow(state)
  expect(repo.find(saved.id)).toEqual(original)

  busyId = undefined
  expect(service.save(edit).model).toBe(edit.model)
  expect(repo.find(saved.id)?.secret).not.toEqual(original?.secret)
  service.remove(saved.id)
  expect(repo.find(saved.id)).toBeUndefined()
})

it('fails closed on invalid settings and unavailable secure storage', () => {
  for (const patch of [{ model: '--help' }, { model: '../x' }, { temperature: NaN }, { maxTokens: 1.5 }, { apiKey: 'x\ny' }]) {
    expect(() => providers.save({ ...input, ...patch })).toThrow()
  }
  mocks.available.mockReturnValueOnce(false)
  expect(() => providers.save(input)).toThrow()
  expect(providers.list()).toEqual([])
})

it.each([
  ['openai', 'api.openai.com', { choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 7 } }],
  ['anthropic', 'api.anthropic.com', { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 2 } }],
  ['gemini', 'generativelanguage.googleapis.com', { candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { totalTokenCount: 7 } }]
] as const)('tests %s and sends per-model settings', async (provider, host, response) => {
  request.mockResolvedValue({ ok: true, json: async () => response })
  const models = [
    { model: 'test-a', temperature: 0.2, maxTokens: 100, apiKey: 'key-alpha' },
    { model: 'test-b', temperature: 0.9, maxTokens: 432, apiKey: 'key-beta' }
  ].map(settings => ({ ...settings, id: providers.save({ ...input, provider, ...settings }).id }))
  expect(JSON.stringify(providers.list())).not.toMatch(/key-alpha|key-beta/)
  await Promise.all(models.map(async ({ id, model }) => {
    expect(await providers.test(id, true)).toBe('연결 성공')
    expect(await providers.run(id, model, new AbortController().signal)).toEqual({ text: 'ok', tokens: 7 })
  }))
  expect(request).toHaveBeenCalledTimes(4)
  for (const { model, temperature, maxTokens, apiKey } of models) {
    const calls = request.mock.calls.filter(([url, options]) =>
      provider === 'gemini' ? url.endsWith('/' + model + ':generateContent') : JSON.parse(options.body).model === model)
    expect(calls).toHaveLength(2)
    const prompts = calls.map(([url, options]) => {
      expect(new URL(url).hostname).toBe(host)
      expect(url + options.body).not.toMatch(/key-alpha|key-beta/)
      const headers = new Headers(options.headers)
      if (provider === 'openai') expect(headers.get('Authorization')).toBe('Bearer ' + apiKey)
      else expect(headers.get(provider === 'gemini' ? 'x-goog-api-key' : 'x-api-key')).toBe(apiKey)
      const body = JSON.parse(options.body)
      const settings = body.generationConfig ?? body
      expect(settings.temperature).toBe(temperature)
      expect(settings.max_tokens ?? settings.max_completion_tokens ?? settings.maxOutputTokens).toBe(maxTokens)
      return provider === 'gemini' ? body.contents[0].parts[0].text : body.messages[0].content
    })
    expect(prompts).toEqual(['Reply with OK.', model])
  }
  request.mockResolvedValueOnce({ ok: false, status: 401 })
  await expect(providers.test(providers.list()[0].id, true)).rejects.toThrow(/API 인증/)
})

it('dispatches only the surviving model when a deleted model is requested alongside it', async () => {
  const removed = providers.save(input)
  const active = providers.save({ ...input, model: 'model-2', apiKey: 'active-key' })
  providers.remove(removed.id)
  request.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) })
  const signal = new AbortController().signal
  await Promise.all([
    expect(providers.run(removed.id, 'removed prompt', signal)).rejects.toThrow(/등록된 모델을 찾을 수 없습니다/),
    expect(providers.run(active.id, 'active prompt', signal)).resolves.toMatchObject({ text: 'ok' })
  ])
  expect(request).toHaveBeenCalledTimes(1)
  const [, options] = request.mock.lastCall!
  expect(options.headers.Authorization).toBe('Bearer active-key')
  expect(JSON.parse(options.body)).toMatchObject({ model: active.model, messages: [{ content: 'active prompt' }] })
  expect(mocks.execFile).not.toHaveBeenCalled()
})

it.each(['api', 'cli'] as const)('rejects negative token limits before saving or dispatching %s', async mode => {
  const repo = createModelRepository(db)
  const service = createProviders(repo, vi.fn())
  const saved = service.save({ ...input, mode })
  const original = repo.find(saved.id)
  const save = vi.spyOn(repo, 'save')
  expect(() => service.save({ ...saved, maxTokens: -1, apiKey: 'replacement' })).toThrow(/생성 설정/)
  expect(save).not.toHaveBeenCalled()
  expect(repo.find(saved.id)).toEqual(original)
  db.prepare('UPDATE models SET maxTokens = -1 WHERE id = ?').run(saved.id)
  await expect(service.test(saved.id)).rejects.toThrow(/생성 설정/)
  await expect(service.run(saved.id, 'prompt', new AbortController().signal)).rejects.toThrow(/생성 설정/)
  expect(request).not.toHaveBeenCalled()
  expect(mocks.execFile).not.toHaveBeenCalled()
})

it('redacts echoed keys, hides transport errors and skips cancelled requests', async () => {
  const { id } = providers.save(input)
  await expect(providers.run(id, 'x', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
  request.mockRejectedValueOnce(new Error('private-key'))
  await expect(providers.test(id, true)).rejects.toThrow(/^API 키,/)
  request.mockResolvedValueOnce({ ok: true, json: async () => ({ choices: [{ message: { content: 'private-key' } }] }) })
  expect((await providers.run(id, 'x', new AbortController().signal)).text).toBe('[REDACTED]')
})

it.each([['openai', 'codex'], ['anthropic', 'claude'], ['gemini', 'gemini']] as const)('tests %s CLI via stdin', async (provider, name) => {
  const { id } = providers.save({ ...input, provider, mode: 'cli' })
  const end = vi.fn()
  mocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
    callback(null, 'ok')
    return { stdin: { on: vi.fn(), end } }
  })
  expect(await providers.test(id, true)).toBe('연결 성공')
  const [command, args] = mocks.execFile.mock.lastCall!
  expect(command).toBe(name)
  expect(args).toContain(input.model)
  expect(args.join(' ')).not.toMatch(/private-key|Reply with OK/)
  expect(end).toHaveBeenCalledWith('Reply with OK.')
  for (const code of ['ENOENT', 1]) {
    mocks.execFile.mockImplementationOnce((_cmd, _args, _options, callback) => {
      callback(Object.assign(new Error('private-key'), { code }), '', 'private-key')
      return {}
    })
    await expect(providers.test(id, true)).rejects.toThrow(code === 'ENOENT'
      ? name + ' CLI 실행 파일을 찾을 수 없습니다.'
      : name + ' CLI 실행에 실패했습니다. 로그인 상태와 모델 이름을 확인하세요.')
  }
  mocks.execFile.mockImplementationOnce(() => { throw new Error('private-key') })
  await expect(providers.test(id, true)).rejects.toThrow(/^CLI 설치/)
})

it.each([
  ['openai', 'gpt-5.4', { choices: [{ message: { content: 'ok' } }] }],
  ['anthropic', 'claude-opus-4-7', { content: [{ type: 'text', text: 'ok' }] }],
  ['gemini', 'gemini-3.1-pro-preview', { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]
] as const)('maps %s effort and omits unsupported temperature', async (provider, model, response) => {
  const { id } = providers.save({ ...input, provider, model })
  request.mockResolvedValue({ ok: true, json: async () => response })
  for (const effort of ['default', 'low', 'medium', 'high'] as const) {
    await providers.run(id, 'prompt', new AbortController().signal, effort)
    const body = JSON.parse(request.mock.lastCall![1].body)
    const value = effort === 'default' ? undefined : effort
    expect(body.temperature).toBeUndefined()
    if (provider === 'gemini') expect(body.generationConfig.temperature).toBe(input.temperature)
    expect(body.reasoning_effort).toBe(provider === 'openai' ? value : undefined)
    expect(body.output_config).toEqual(provider === 'anthropic' && value ? { effort } : undefined)
    expect(body.generationConfig?.thinkingConfig).toEqual(provider === 'gemini' && value ? { thinkingLevel: effort.toUpperCase() } : undefined)
  }
})

it.each([
  ['openai', 'gpt-5.4', ['-c', 'model_reasoning_effort="medium"']],
  ['anthropic', 'claude-sonnet-4-6', ['--effort', 'medium']]
] as const)('passes %s CLI effort without prompts or generation settings', async (provider, model, flags) => {
  const { id } = providers.save({ ...input, provider, model, mode: 'cli' })
  mocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
    callback(null, 'ok')
    return {}
  })
  for (const effort of ['default', 'medium'] as const) {
    await providers.run(id, 'private-prompt', new AbortController().signal, effort)
    const args = mocks.execFile.mock.lastCall![1]
    expect(args.includes(flags[0])).toBe(effort !== 'default')
    if (effort !== 'default') expect(args.slice(args.indexOf(flags[0]), args.indexOf(flags[0]) + 2)).toEqual(flags)
    expect(args.join(' ')).not.toMatch(/private|321|0\.3/)
  }
})

const codexLevels = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
const claudeLevels = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const

it.each([
  ['openai', 'gpt-5.6-sol', codexLevels],
  ['openai', 'gpt-5.6-terra', codexLevels],
  ['openai', 'gpt-5.6-luna', codexLevels.slice(0, -1)],
  ['openai', 'gpt-5.5', codexLevels.slice(0, -2)],
  ['openai', 'gpt-5.2-codex', codexLevels.slice(0, -2)],
  ['openai', 'gpt-5.5-custom', codexLevels],
  ['openai', 'unknown', codexLevels],
  ['anthropic', 'fable', claudeLevels],
  ['anthropic', 'opus', claudeLevels],
  ['anthropic', 'sonnet', claudeLevels],
  ['anthropic', 'haiku', ['default']],
  ['anthropic', 'haiku-custom', claudeLevels],
  ['gemini', 'gemini-3-pro-preview', ['default']]
] as const)('enforces CLI levels before dispatch for %s %s', async (provider, model, levels) => {
  const target = { ...input, provider, model, mode: 'cli' as const }
  expect(supportedEfforts(target)).toEqual(levels)
  const { id } = providers.save(target)
  mocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
    callback(null, 'ok')
    return {}
  })
  for (const effort of codexLevels) {
    const call = providers.run(id, 'prompt', new AbortController().signal, effort)
    if (!levels.some(level => level === effort)) {
      await expect(call).rejects.toThrow(/추론 강도.*기본값/)
      continue
    }
    await call
    const args = mocks.execFile.mock.lastCall![1]
    if (effort === 'default') expect(args.join(' ')).not.toMatch(/effort/)
    else if (provider === 'openai') expect(args).toContain('model_reasoning_effort="' + effort + '"')
    else expect(args.slice(-2)).toEqual(['--effort', effort])
  }
  expect(mocks.execFile).toHaveBeenCalledTimes(levels.length)
})

it.each([
  ['openai', 'gpt-5.6-sol', { choices: [{ message: { content: 'ok' } }] }],
  ['anthropic', 'opus', { content: [{ type: 'text', text: 'ok' }] }],
  ['gemini', 'unknown', { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]
] as const)('allows only defaults for unconfirmed API target %s %s', async (provider, model, response) => {
  const { id } = providers.save({ ...input, provider, model })
  const signal = new AbortController().signal
  await expect(providers.run(id, 'prompt', signal, 'high')).rejects.toThrow(/추론 강도.*기본값/)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValue({ ok: true, json: async () => response })
  await providers.run(id, 'prompt', signal, 'default')
  expect(request.mock.lastCall![1].body).not.toMatch(/reasoning_effort|output_config|thinkingConfig/)
})

it('rejects unsupported effort and invalid persisted settings before dispatch', async () => {
  const signal = new AbortController().signal
  for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
    for (const mode of ['cli', 'api'] as const) {
      if (mode === 'cli' && provider !== 'gemini') continue
      const saved = providers.save({ ...input, provider, mode })
      await expect(providers.run(saved.id, 'prompt', signal, 'high')).rejects.toThrow(/추론 강도/)
    }
  }
  for (const mode of ['api', 'cli'] as const) {
    const saved = providers.save({ ...input, mode, provider: 'gemini', model: 'gemini-3-pro-preview' })
    await expect(providers.run(saved.id, 'prompt', signal, 'medium')).rejects.toThrow(/추론 강도/)
  }
  const saved = providers.save(input)
  db.exec('UPDATE models SET temperature = -1')
  await expect(providers.test(saved.id)).rejects.toThrow(/생성 설정/)
  expect(request).not.toHaveBeenCalled()
  expect(mocks.execFile).not.toHaveBeenCalled()
})

it('keeps saved settings intact when replacement fails and avoids sending empty keys', async () => {
  const saved = providers.save(input)
  for (const patch of [{ temperature: -1 }, { temperature: 2.1 }, { maxTokens: 0 }, { maxTokens: 1000001 },
    { provider: 'anthropic' as const, temperature: 1.1 }, { apiKey: 'bad key' }]) {
    expect(() => providers.save({ ...input, id: saved.id, ...patch })).toThrow()
  }
  expect(providers.list()).toEqual([saved])
  db.exec("UPDATE models SET secret = X''")
  await expect(providers.test(saved.id)).rejects.toThrow(/API/)
  expect(request).not.toHaveBeenCalled()
})

it('checks metadata and CLI availability without generating by default', async () => {
  request.mockResolvedValueOnce({ ok: true, json: async () => ({ id: input.model }) })
  expect(await providers.test(providers.save(input).id)).toContain('모델 정보')
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.lastCall![1].method).toBe('GET')
  expect(request.mock.lastCall![1].body).toBeUndefined()
  mocks.execFile.mockImplementationOnce((_cmd, _args, _options, callback) => {
    callback(null)
    return {}
  })
  expect(await providers.test(providers.save({ ...input, mode: 'cli' }).id, false)).toContain('버전')
  expect(mocks.execFile).toHaveBeenCalledTimes(1)
  expect(mocks.execFile.mock.lastCall![1]).toEqual(['--version'])
})

it('migrates existing models and preserves custom deadlines across reopening and legacy edits', () => {
  const saved = providers.save(input)
  expect(saved.timeoutSeconds).toBe(120)
  db.exec('ALTER TABLE models DROP COLUMN timeoutSeconds')
  const reopened = createProviders(createModelRepository(db), vi.fn())
  expect(reopened.list()).toEqual([saved])
  reopened.save({ ...saved, timeoutSeconds: 2_147_483 })
  expect(providers.save({ ...input, id: saved.id }).timeoutSeconds).toBe(2_147_483)
  for (const timeoutSeconds of [0, -1, 1.1, NaN, Infinity, 2_147_484]) {
    expect(() => providers.save({ ...saved, timeoutSeconds })).toThrow(/제한 시간/)
  }
  expect(createModelRepository(db).find(saved.id)?.timeoutSeconds).toBe(2_147_483)
})

it.each(['api', 'cli'] as const)('aborts %s checks and generation at the configured deadline', async mode => {
  vi.useFakeTimers()
  try {
    for (const timeoutSeconds of [undefined, 3]) {
      const { id } = providers.save({ ...input, mode, timeoutSeconds })
      for (const generate of [false, true]) {
        let signal!: AbortSignal
        if (mode === 'api') {
          request.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
            signal = options.signal
            signal.addEventListener('abort', reject)
          }))
        } else {
          mocks.execFile.mockImplementationOnce((_cmd, _args, options, callback) => {
            signal = options.signal
            signal.addEventListener('abort', () => callback(new Error()))
            return {}
          })
        }
        const result = expect(providers.test(id, generate)).rejects.toThrow(/시간이 초과/)
        vi.advanceTimersByTime((timeoutSeconds ?? 120) * 1000 - 1)
        expect(signal.aborted).toBe(false)
        vi.advanceTimersByTime(1)
        expect(signal.aborted).toBe(true)
        await result
      }
    }
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  [null, 4, null], [4, null, null], [undefined, 4, null], [4, undefined, null],
  [-1, 4, null], [4, 1.5, null], [Number.MAX_SAFE_INTEGER, 1, null], [0, 0, 0]
])('validates Anthropic input %s and output %s before summing', async (inputTokens, outputTokens, expected) => {
  const { id } = providers.save({ ...input, provider: 'anthropic' })
  request.mockResolvedValueOnce({ ok: true, json: async () => ({
    content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens }
  }) })
  expect(await providers.run(id, 'test', new AbortController().signal)).toEqual({ text: 'ok', tokens: expected })
})
