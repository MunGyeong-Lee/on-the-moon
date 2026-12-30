import { EventEmitter, getEventListeners } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as processes from 'node:child_process'
import { reopen } from '../git/worktrees'
import { runVerification } from './verificationRunner'

vi.mock('../git/worktrees', () => ({ reopen: vi.fn() }))
vi.mock('node:child_process', { spy: true })
let dir: string, root: string, cwd: string
let controller: AbortController
const approve = vi.fn(async () => true)
const run = (file: string, args: string[], timeout?: number) =>
  runVerification({ root, cwd, storageRoot: dir, base: 'a'.repeat(40), file, args }, approve, controller.signal, timeout)

beforeEach(() => {
  vi.clearAllMocks()
  controller = new AbortController()
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'verify-')))
  root = join(dir, 'original')
  cwd = join(dir, 'work')
  mkdirSync(root)
  mkdirSync(cwd)
  writeFileSync(join(root, 'original'), 'unchanged')
  writeFileSync(join(cwd, 'sample'), 'synthetic')
  writeFileSync(join(cwd, '.git'), 'marker')
  writeFileSync(join(dir, 'credential'), 'synthetic')
})
afterEach(() => {
  controller.abort()
  rmSync(dir, { recursive: true })
})

it('requires fresh approval and rechecks registration before each launch', async () => {
  approve.mockResolvedValueOnce(false)
  await expect(run('/bin/cat', ['sample'])).rejects.toThrow('승인')
  approve.mockImplementationOnce(async () => {
    vi.mocked(reopen).mockRejectedValueOnce(new Error('registration'))
    return true
  })
  await expect(run('/bin/cat', ['sample'])).rejects.toThrow('registration')
  expect(processes.spawn).not.toHaveBeenCalled()
  await run('/bin/cat', ['sample'])
  const params = vi.mocked(processes.spawn).mock.calls[0][1] as string[]
  const rules = params[params.indexOf('-p') + 1]
  expect(rules).toContain('(deny default)')
  expect(rules).not.toMatch(/network|mach-lookup|process-fork|file-write/)
  expect(approve).toHaveBeenCalledTimes(3)
  expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ cwd, file: '/bin/cat', args: ['sample'] }), controller.signal)
  expect(processes.spawn).toHaveBeenCalledWith('/usr/bin/sandbox-exec', expect.any(Array),
    { cwd, shell: false, env: { HOME: '/var/empty', PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['ignore','pipe','pipe'] })
})

it('rejects invalid commands, original paths, links and cancellation before launch', async () => {
  await expect(run('cat sample', [])).rejects.toThrow()
  await expect(run('/bin/cat', ['a\nb'])).rejects.toThrow()
  symlinkSync(root, join(cwd, 'link'))
  await expect(run('/bin/cat', [])).rejects.toThrow()
  rmSync(join(cwd, 'link'))
  linkSync(join(root, 'original'), join(cwd, 'hard'))
  await expect(run('/bin/cat', [])).rejects.toThrow()
  cwd = root
  await expect(run('/bin/cat', [])).rejects.toThrow()
  controller.abort()
  await expect(run('/bin/cat', [])).rejects.toThrow()
  expect(processes.spawn).not.toHaveBeenCalled()
  expect(approve).not.toHaveBeenCalled()
})

it('denies external reads, metadata reads and writes even with approval', async () => {
  for (const file of ['.git', '../credential', '../original/original'])
    await expect(run('/bin/cat', [file])).rejects.toThrow('격리 검증 실패')
  for (const file of ['sample', '../original/original'])
    await expect(run('/usr/bin/touch', ['-t', '200101010000', file])).rejects.toThrow('격리 검증 실패')
  expect(readFileSync(join(root, 'original'), 'utf8')).toBe('unchanged')
})

it('bounds time and combined output and cancels a running process', async () => {
  await expect(run('/bin/sleep', ['5'], 50)).rejects.toThrow('시간')
  await expect(run('/usr/bin/yes', [])).rejects.toThrow('출력 한도')
  const result = expect(run('/bin/sleep', ['5'])).rejects.toThrow('취소')
  await vi.waitFor(() => expect(processes.spawn).toHaveBeenCalledTimes(3))
  controller.abort()
  await result
})

it('rejects a link added during approval without starting a command', async () => {
  approve.mockImplementationOnce(async () => {
    symlinkSync(join(dir, 'credential'), join(cwd, 'late'))
    return true
  })
  await expect(run('/bin/cat', ['late'])).rejects.toThrow('링크')
  expect(processes.spawn).not.toHaveBeenCalled()
})

it.each(['EMFILE', 'ENFILE'])('cleans up %s before any output pipes exist', async code => {
  for (const cancel of [false, true]) {
    const request = new AbortController()
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() })
    vi.mocked(processes.spawn).mockImplementationOnce(() => {
      process.nextTick(() => {
        if (cancel) request.abort()
        child.emit('error', Object.assign(new Error(cwd), { code, spawnargs: ['synthetic-secret'] }))
        child.emit('close', -1)
      })
      return child as unknown as processes.ChildProcess
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const result = runVerification({ root, cwd, storageRoot: dir, base: 'a'.repeat(40),
        file: '/bin/echo', args: ['synthetic-secret'] }, approve, request.signal)
      await expect(result).rejects.toMatchObject({ message: cancel ? '검증 취소' : '검증 실행 실패' })
      await expect(result).rejects.not.toHaveProperty('spawnargs')
      expect(vi.getTimerCount()).toBe(0)
      expect(getEventListeners(request.signal, 'abort')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  }
  await run('/bin/cat', ['sample'])
  expect(approve).toHaveBeenCalledTimes(3)
  expect(processes.spawn).toHaveBeenCalledTimes(3)
})
