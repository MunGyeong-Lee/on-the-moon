import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorktree, git } from '../git/worktrees'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readOnlySandbox, runCoding } from './coding'

describe.runIf(process.platform === 'darwin')('isolated CLI editing', () => {
  let directory: string, root: string, cwd: string, bin: string
  const model = { id: 'test', mode: 'cli', provider: 'openai', model: 'mock', temperature: 0, maxTokens: 10, hasKey: false } as const
  const signal = new AbortController().signal
  const fake = (command: string, script: string) =>
    writeFile(join(bin, command), '#!/bin/sh\n' + script, { mode: 0o700 })

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'moon-coding-')))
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
unlink escape`)
      await runCoding({ ...model, provider }, cwd, 'private', signal)
      expect(await readFile(join(cwd, 'edited'), 'utf8')).toBe('private')
      expect(await readFile(join(cwd, '.git'), 'utf8')).toBe(marker)
      expect(await readFile(outside, 'utf8')).toBe('protected')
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
    await expect(runCoding(model, cwd, 'failed', signal)).rejects.toThrow('CLI')
    expect(await readFile(join(cwd, 'started'), 'utf8')).toBe('failed')
  })
})
