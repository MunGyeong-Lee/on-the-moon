import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorktree, git } from '../git/worktrees'
import { EventEmitter, getEventListeners } from 'node:events'
import { PassThrough } from 'node:stream'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { cli } from './cli'
import { executeCli, readOnlySandbox, runCoding } from './coding'

vi.mock('node:child_process', async original => {
  const child = await original<typeof import('node:child_process')>()
  return { ...child, spawn: vi.fn(child.spawn) }
})

function failNextSpawn(code: string, syscall = 'spawn fixture', pid?: number) {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), {
      pid, stdin: code === 'EAGAIN' ? new PassThrough() : undefined
    })
    process.nextTick(() => {
      child.emit('error', Object.assign(new Error('private-argument'), {
        code, syscall, spawnargs: ['private-argument']
      }))
      child.emit('close', -1)
    })
    return child as unknown as ChildProcess
  })
}

it.each(['EMFILE', 'ENFILE'])('settles %s once without pipes and leaves other calls usable', async code => {
  const controller = new AbortController()
  const options = { cwd: tmpdir(), env: {}, signal: controller.signal, maxBuffer: 128 }
  const done = vi.fn()
  failNextSpawn(code)
  executeCli('fixture', [], options, done)
  controller.abort()
  const result = await new Promise<string>((resolve, reject) => {
    executeCli(process.execPath, ['-e', "process.stdout.write('ok')"],
      { ...options, signal: new AbortController().signal },
      (error, output) => error ? reject(error) : resolve(output)).stdin.end()
  })
  expect(result).toBe('ok')
  expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code, message: 'CLI 실행 실패' }), '')
  expect(done.mock.calls[0][0]).not.toHaveProperty('spawnargs')
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

describe.runIf(process.platform === 'darwin')('isolated CLI editing', () => {
  let directory: string, root: string, cwd: string, bin: string
  const model = { id: 'test', mode: 'cli', provider: 'openai', model: 'mock', temperature: 0, maxTokens: 10, hasKey: false } as const
  const signal = new AbortController().signal
  const fake = (command: string, script: string) =>
    writeFile(join(bin, command), '#!/bin/sh\n' + script, { mode: 0o700 })

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'moon-coding-')))
    vi.stubEnv('HOME', directory)
    await mkdir(join(directory, '.gemini'))
    await writeFile(join(directory, '.gemini/oauth_creds.json'), 'fixture')
    await writeFile(join(directory, '.gemini/settings.json'), 'private')
    root = join(directory, 'repo')
    bin = join(directory, 'bin')
    await mkdir(bin)
    await mkdir(root)
    await git(root, ['init'])
    await git(root, ['-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'fixture'])
    cwd = (await createWorktree(root, directory)).path
    vi.stubEnv('PATH', bin + ':/usr/bin:/bin')
    vi.stubEnv('OPENAI_API_KEY', 'secret')
    vi.stubEnv('ANTHROPIC_API_KEY', 'secret')
    vi.stubEnv('GEMINI_API_KEY', 'secret')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  })

  it.each(['codex', 'claude', 'gemini'])('does not expose a login to %s version checks', async command => {
    await fake(command, 'test "$HOME" = /private/var/empty && test -z "$OPENAI_API_KEY$ANTHROPIC_API_KEY$GEMINI_API_KEY" && echo version')
    const {file,args,cwd,env} = await readOnlySandbox(command, true)
    expect(args).toContain('AUTH=/dev/null')
    expect((await promisify(execFile)(file, [...args, '--version'], {cwd,env})).stdout).toBe('version\n')
  })

  const gemini = { ...model, provider: 'gemini' } as const
  const boundary = `test "$(cat "$HOME/.gemini/oauth_creds.json")" = fixture || exit 10
if cat "$HOME/.gemini/settings.json"; then exit 11; fi
if ls "$HOME/.gemini"; then exit 12; fi
if echo changed > "$HOME/.gemini/oauth_creds.json"; then exit 13; fi`

  it('limits Gemini to one read-only credential and suppresses failure output', async () => {
    await fake('gemini', boundary + `
cat >/dev/null; echo '{"response":"ok"}'`)
    expect(await cli(gemini, 'ok', signal, 'default')).toEqual({text:'ok',tokens:null})
    await fake('gemini', 'cat >/dev/null; echo private >&2; exit 1')
    await expect(cli(gemini, 'request', signal, 'default')).rejects.toThrow(/^Gemini CLI.*차단됩니다[.]$/)
    await expect(runCoding(gemini, cwd, 'request', signal)).rejects.toThrow(/추가 설정 접근은 차단/)
  })

  it('blocks missing and aliased credentials without affecting version checks', async () => {
    await fake('gemini', 'exit 0')
    const credential = join(directory, '.gemini/oauth_creds.json')
    await rm(credential)
    const blocked = () => expect(cli(gemini, '', signal, 'default')).rejects.toThrow(/실행을 차단/)
    await blocked()
    for (const alias of [link, symlink]) {
      await alias(join(directory, '.gemini/settings.json'), credential)
      await blocked()
      await rm(credential)
    }
    await rm(join(directory, '.gemini'), { recursive: true })
    await symlink(root, join(directory, '.gemini'))
    await writeFile(join(root, 'oauth_creds.json'), 'fixture')
    await blocked()
    expect((await readOnlySandbox('gemini', true)).env.HOME).toBe('/private/var/empty')
  })

  it('denies project reads and writes during read-only calls', async () => {
    const file = join(cwd, 'private')
    await writeFile(file, 'protected')
    await fake('codex', `if cat "${file}"; then exit 1; fi
if echo changed > "${file}"; then exit 2; fi
echo ok`)
    const { file: executable, args, env, cwd: directory } = await readOnlySandbox('codex')
    const result = await promisify(execFile)(executable, args, { cwd: directory, env })
    expect(result.stdout).toBe('ok\n')
    expect(await readFile(file, 'utf8')).toBe('protected')
  })

  it.each([['openai', 'codex'], ['anthropic', 'claude'], ['gemini', 'gemini']] as const)(
    'runs %s with stdin and enforces write boundaries', async (provider, command) => {
      const outside = join(root, 'original')
      const other = join(directory, 'other-project')
      await mkdir(other)
      await writeFile(join(other, 'secret'), 'protected')
      await writeFile(outside, 'protected')
      const marker = await readFile(join(cwd, '.git'), 'utf8')
      await fake(command, `set -e
test -z "$OPENAI_API_KEY$ANTHROPIC_API_KEY$GEMINI_API_KEY" || exit 1
case "$*" in *private*|*bypass*|*yolo*|*acceptEdits*) exit 2;; esac
${provider === 'gemini' ? boundary : ''}
cat > edited
test "$(cat edited)" = private
if cat "${other}/secret"; then exit 7; fi
if cat "${outside}"; then exit 8; fi
if echo changed > .git; then exit 3; fi
if echo changed > "${outside}"; then exit 4; fi
if ln "${outside}" hard; then exit 5; fi
ln -s "${outside}" escape
if cat escape; then exit 9; fi
if echo changed > escape; then exit 6; fi
unlink escape
case "$*" in *--json*|*"--output-format json"*) ;; *) exit 19;; esac
echo '${JSON.stringify({
  openai: { type:'turn.completed', usage:{input_tokens:3, output_tokens:4} },
  anthropic: { type:'result', usage:{input_tokens:3, output_tokens:4} },
  gemini: { stats:{models:{m:{tokens:{total:7}}}} }
}[provider])}'`)
      const totals: (number|null)[] = []
      await runCoding({ ...model, provider }, cwd, 'private', signal, usage => totals.push(usage.tokens))
      expect(totals).toEqual([7])
      expect(await readFile(join(cwd, 'edited'), 'utf8')).toBe('private')
      expect(await readFile(join(cwd, '.git'), 'utf8')).toBe(marker)
      expect(await readFile(outside, 'utf8')).toBe('protected')
    })

  it.each([
    ['EMFILE', 'spawn fixture', undefined, false],
    ['ENFILE', 'spawn fixture', undefined, false],
    ['EAGAIN', 'spawn fixture', undefined, true],
    ['EAGAIN', 'write', undefined, false],
    ['EAGAIN', 'spawn fixture', 123, false]
  ] as const)('classifies %s from %s with pid %s without retrying in the adapter', async (code, syscall, pid, retry) => {
    await fake('codex', 'exit 1')
    vi.mocked(spawn).mockClear()
    failNextSpawn(code, syscall, pid)
    const error = await runCoding(model, cwd, 'private-request', signal).catch(reason => reason)
    expect(error.message).toBe('격리된 CLI 편집에 실패했습니다.')
    expect(error.code).toBe(retry ? 'SPAWN_NOT_STARTED' : undefined)
    expect(error).not.toHaveProperty('spawnargs')
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('rejects a worktree with a replaced owner record before launching', async () => {
    const admin = (await git(cwd, ['rev-parse', '--absolute-git-dir'])).trim()
    await writeFile(join(admin, 'moon-owner'), JSON.stringify([root, cwd, (await git(cwd, ['rev-parse', 'HEAD'])).trim()]))
    await fake('codex', 'touch started')
    await expect(runCoding(model, cwd, '', signal)).rejects.toThrow()
    await expect(readFile(join(cwd, 'started'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects unapproved targets, links, cancellation and CLI failure', async () => {
    await fake('codex', 'cat > started; exit 1')
    await expect(runCoding(model, root, '', signal)).rejects.toThrow()
    await expect(runCoding({ ...model, mode: 'api' } as unknown as typeof model, cwd, '', signal)).rejects.toThrow()
    await expect(runCoding(model, cwd, '', AbortSignal.abort())).rejects.toThrow()
    for (const alias of [link, symlink]) {
      const file = join(cwd, 'alias')
      await alias(join(cwd, '.git'), file)
      await expect(runCoding(model, cwd, '', signal)).rejects.toThrow()
      await rm(file)
    }
    await expect(readFile(join(cwd, 'started'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(runCoding(model, cwd, 'failed', signal)).rejects.not.toHaveProperty('code', 'SPAWN_NOT_STARTED')
    expect(await readFile(join(cwd, 'started'), 'utf8')).toBe('failed')
  })
})
