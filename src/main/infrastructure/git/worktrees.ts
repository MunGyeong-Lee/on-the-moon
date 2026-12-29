import { execFile } from 'node:child_process'
import { lstat, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Change } from '../../modules/orchestration/domain/conflicts'

const run = promisify(execFile)

async function git(cwd: string, args: string[], index?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.LC_ALL = "C"
  if (index) env.GIT_INDEX_FILE = index
  const { stdout } = await run('git', ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, maxBuffer: 16 * 1024 * 1024 })
  return stdout
}

async function changes(path: string, base: string): Promise<Change[]> {
  // Snapshot the filesystem, including untracked files, without touching the worker's index.
  const temp = await mkdtemp(join(tmpdir(), 'moon-index-'))
  const index = join(temp, 'index')
  try {
    await git(path, ['read-tree', base], index)
    await git(path, ['add', '-A', '--', '.'], index)
    const diff = ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color']
    const names = await git(path, [...diff, '--name-only', '-z', base], index)
    const result: Change[] = []
    for (const file of names.split('\0').filter(Boolean)) {
      const patch = await git(path, [...diff, '-U0', base, '--', file], index)
      const ranges = Array.from(patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm),
        match => ({ start: Number(match[1]), count: Number(match[2] ?? 1) }))
      result.push({ path: file, diff: patch, ranges })
    }
    return result
  } finally {
    await rm(temp, { recursive: true })
  }
}

// Reject on any isolation error. Only a successful return provides an execution path.
export async function createWorktree(repository: string) {
  const root = await realpath(repository)
  if ((await git(root, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '') !== root)
    throw new Error('저장소 루트가 아닙니다')
  const base = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const tempRoot = await realpath(tmpdir())
  if (tempRoot === root || tempRoot.startsWith(root + sep))
    throw new Error('저장소 밖에 임시 경로가 필요합니다')
  const parent = await mkdtemp(join(tempRoot, 'moon-task-'))
  const path = join(parent, 'work')
  try {
    await git(root, ['worktree', 'add', '--detach', path, base])
  } catch (error) {
    await rmdir(parent).catch(() => undefined)
    throw error
  }
  return {
    path, base,
    changes: () => changes(path, base),
    async remove() {
      if ((await git(path, ['rev-parse', 'HEAD'])).trim() !== base ||
          await git(path, ['status', '--porcelain', '--ignored', '--untracked-files=all']))
        throw new Error('변경이 남은 작업 트리는 보존합니다')
      await git(root, ['worktree', 'remove', path])
      await rmdir(parent)
    }
  }
}

export async function isRepository(directory: string) {
  try {
    await git(directory, ['rev-parse', '--git-dir'])
    return true
  } catch (error) {
    const failure = error as { code?: number; stderr?: string }
    if (failure.code !== 128 || !failure.stderr?.startsWith('fatal: not a git repository (or any of the parent directories): .git'))
      throw error
    // A damaged checkout must never be treated as an ordinary directory.
    for (let current = directory; ; current = dirname(current)) {
      try {
        await lstat(join(current, '.git'))
        throw new Error('Git 저장소를 확인할 수 없습니다.')
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
      }
      if (current === dirname(current)) return false
    }
  }
}
