import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { supportedEfforts } from '../domain/settings'
import { createProviders } from './modelService'
import { createModelRepository } from '../repository/modelRepository'
import type { ModelInput } from '../dto/model'

function reply(command: string) {
  if (command === 'codex') return [
    {type:'turn.started'}, {type:'item.completed',item:{type:'agent_message',text:'ok'}},
    {type:'turn.completed'}
  ].map(row=>JSON.stringify(row)).join('\n')
  if (command === 'claude') return JSON.stringify({type:'result',subtype:'success',is_error:false,result:'ok'})
  return JSON.stringify({response:'ok'})
}

const mocks = vi.hoisted(() => ({ executeCli: vi.fn() }))
vi.mock('../../../infrastructure/llm/coding', () => ({
  executeCli: mocks.executeCli,
  readOnlySandbox: async (command: string) => ({ file: command, args: [], cwd: '/', env: {} })
}))
let db: DatabaseSync
let providers: ReturnType<typeof createProviders>
const request = vi.fn()
const input: ModelInput = { provider: 'openai', mode: 'cli', model: 'model-1', temperature: 0.3, maxTokens: 321 }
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

it('blocks legacy rows without touching ciphertext or unrelated CLI models', async () => {
  const id = '12345678-1234-4321-8123-123456789abc'
  db.exec('ALTER TABLE models DROP COLUMN timeoutSeconds')
  db.prepare("INSERT INTO models VALUES (?, 'openai', 'api', 'old', 0, 123, ?)").run(id, Uint8Array.of(0, 255, 42))
  const original = db.prepare('SELECT * FROM models').get()
  const repo = createModelRepository(db)
  const service = createProviders(repo, vi.fn())
  const active = service.save(input)
  expect(service.list()).toEqual([active])
  expect(() => service.save({ ...input, id })).toThrow(/CLI 모델을 다시 선택/)
  expect(() => service.remove(id)).toThrow(/CLI 모델을 다시 선택/)
  expect(() => repo.save({ ...active, id })).toThrow(/CLI 모델을 다시 선택/)
  repo.remove(id)
  await expect(service.test(id)).rejects.toThrow(/CLI 모델을 다시 선택/)
  await expect(service.test(id, true)).rejects.toThrow(/CLI 모델을 다시 선택/)
  await expect(service.run(id, 'prompt', new AbortController().signal)).rejects.toThrow(/CLI 모델을 다시 선택/)
  expect(mocks.executeCli).not.toHaveBeenCalled()
  mocks.executeCli.mockImplementationOnce((_cmd, _args, _options, callback) => {
    callback(null, reply(_cmd))
    return {}
  })
  await expect(service.run(active.id, 'prompt', new AbortController().signal)).resolves.toEqual({ text: 'ok', tokens: null })
  expect(request).not.toHaveBeenCalled()
  expect(createModelRepository(db).list()).toEqual([active])
  expect(db.prepare('SELECT * FROM models WHERE id=?').get(id)).toEqual({ ...original, timeoutSeconds: 120 })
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
  const edit = { ...input, id: saved.id, model: 'model-2' }
  expect(() => service.save(edit)).toThrow(state)
  expect(() => service.remove(saved.id)).toThrow(state)
  expect(repo.find(saved.id)).toEqual(original)

  busyId = undefined
  expect(service.save(edit).model).toBe(edit.model)
  expect(repo.find(saved.id)?.model).toBe(edit.model)
  service.remove(saved.id)
  expect(repo.find(saved.id)).toBeUndefined()
})

it('fails closed on invalid settings and retired API fields', () => {
  for (const patch of [{ model: '--help' }, { model: '../x' }, { temperature: NaN }, { maxTokens: 1.5 }, { apiKey: 'x\ny' }]) {
    expect(() => providers.save({ ...input, ...patch })).toThrow()
  }
  for (const patch of [{ mode: 'api' }, { apiKey: '' }, { secret: null }]) {
    expect(() => providers.save({ ...input, ...patch } as ModelInput)).toThrow()
  }
  expect(providers.list()).toEqual([])
})

it.each(['cli'] as const)('rejects negative token limits before saving or dispatching %s', async mode => {
  const repo = createModelRepository(db)
  const service = createProviders(repo, vi.fn())
  const saved = service.save({ ...input, mode })
  const original = repo.find(saved.id)
  const save = vi.spyOn(repo, 'save')
  expect(() => service.save({ ...saved, maxTokens: -1 })).toThrow(/생성 설정/)
  expect(save).not.toHaveBeenCalled()
  expect(repo.find(saved.id)).toEqual(original)
  db.prepare('UPDATE models SET maxTokens = -1 WHERE id = ?').run(saved.id)
  await expect(service.test(saved.id)).rejects.toThrow(/생성 설정/)
  await expect(service.run(saved.id, 'prompt', new AbortController().signal)).rejects.toThrow(/생성 설정/)
  expect(request).not.toHaveBeenCalled()
  expect(mocks.executeCli).not.toHaveBeenCalled()
})

it.each([['openai', 'codex'], ['anthropic', 'claude'], ['gemini', 'gemini']] as const)('tests %s CLI via stdin', async (provider, name) => {
  const { id } = providers.save({ ...input, provider, mode: 'cli' })
  const end = vi.fn()
  mocks.executeCli.mockImplementation((_cmd, _args, _options, callback) => {
    callback(null, reply(_cmd))
    return { stdin: { on: vi.fn(), end } }
  })
  expect(await providers.test(id, true)).toBe('연결 성공')
  const [command, args] = mocks.executeCli.mock.lastCall!
  expect(command).toBe(name)
  if (name==='codex') expect(args).toContain('--json')
  else expect(args.slice(args.indexOf('--output-format'),args.indexOf('--output-format')+2)).toEqual(['--output-format','json'])
  expect(args).toContain(input.model)
  expect(args.join(' ')).not.toMatch(/private-key|Reply with OK/)
  expect(end).toHaveBeenCalledWith('Reply with OK.')
  for (const code of ['ENOENT', 1]) {
    mocks.executeCli.mockImplementationOnce((_cmd, _args, _options, callback) => {
      callback(Object.assign(new Error('private-key'), { code }), '', 'private-key')
      return {}
    })
    await expect(providers.test(id, true)).rejects.toThrow(code === 'ENOENT'
      ? name + ' CLI 실행 파일을 찾을 수 없습니다.'
      : name + ' CLI 실행에 실패했습니다. 로그인 상태와 모델 이름을 확인하세요.')
  }
  mocks.executeCli.mockImplementationOnce(() => { throw new Error('private-key') })
  await expect(providers.test(id, true)).rejects.toThrow(/^CLI 설치/)
})

it.each([
  ['openai', 'gpt-5.4', ['-c', 'model_reasoning_effort="medium"']],
  ['anthropic', 'claude-sonnet-4-6', ['--effort', 'medium']]
] as const)('passes %s CLI effort without prompts or generation settings', async (provider, model, flags) => {
  const { id } = providers.save({ ...input, provider, model, mode: 'cli' })
  mocks.executeCli.mockImplementation((_cmd, _args, _options, callback) => {
    callback(null, reply(_cmd))
    return {}
  })
  for (const effort of ['default', 'medium'] as const) {
    await providers.run(id, 'private-prompt', new AbortController().signal, effort)
    const args = mocks.executeCli.mock.lastCall![1]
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
  mocks.executeCli.mockImplementation((_cmd, _args, _options, callback) => {
    callback(null, reply(_cmd))
    return {}
  })
  for (const effort of codexLevels) {
    const call = providers.run(id, 'prompt', new AbortController().signal, effort)
    if (!levels.some(level => level === effort)) {
      await expect(call).rejects.toThrow(/추론 강도.*기본값/)
      continue
    }
    await call
    const args = mocks.executeCli.mock.lastCall![1]
    if (effort === 'default') expect(args.join(' ')).not.toMatch(/effort/)
    else if (provider === 'openai') expect(args).toContain('model_reasoning_effort="' + effort + '"')
    else expect(args.slice(-2)).toEqual(['--effort', effort])
  }
  expect(mocks.executeCli).toHaveBeenCalledTimes(levels.length)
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

it.each(['cli'] as const)('aborts %s checks and generation at the configured deadline', async mode => {
  vi.useFakeTimers()
  try {
    for (const timeoutSeconds of [undefined, 3]) {
      const { id } = providers.save({ ...input, mode, timeoutSeconds })
      for (const generate of [false, true]) {
        let signal!: AbortSignal
        mocks.executeCli.mockImplementationOnce((_cmd, _args, options, callback) => {
          signal = options.signal
          signal.addEventListener('abort', () => callback(new Error()))
          return {}
        })
        const result = expect(providers.test(id, generate)).rejects.toThrow(/시간이 초과/)
        await vi.advanceTimersByTimeAsync((timeoutSeconds ?? 120) * 1000 - 1)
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

it('checks only the CLI version by default and skips cancelled requests', async () => {
  const { id } = providers.save(input)
  mocks.executeCli.mockImplementationOnce((_cmd, _args, _options, callback) => {
    callback(null, 'version')
    return {}
  })
  await providers.test(id)
  expect(mocks.executeCli.mock.lastCall![1]).toEqual(['--version'])
  await expect(providers.run(id, 'prompt', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(mocks.executeCli).toHaveBeenCalledTimes(1)
  expect(request).not.toHaveBeenCalled()
})

it('rejects a broken CLI envelope once without exposing its content', async () => {
  const {id}=providers.save(input)
  mocks.executeCli.mockImplementationOnce((_cmd,_args,_options,done)=>{
    done(null,'secret-value {"usage":{"input_tokens":7}}')
    return {}
  })
  await expect(providers.run(id,'private',new AbortController().signal)).rejects.toThrow(/^codex CLI 응답 형식을 확인할 수 없습니다\.$/)
  expect(mocks.executeCli).toHaveBeenCalledTimes(1)
})
