import { execFile } from 'node:child_process'
import { readFile, writeFile, lstat, mkdir, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Change } from '../../modules/orchestration/domain/conflicts'

const run = promisify(execFile)

export async function git(cwd: string, args: string[], index?: string) {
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

async function prepareStorage(root: string, directory: string): Promise<string> {
  let canonical: string
  try {
    canonical = await realpath(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || directory === dirname(directory)) throw error
    const parent = await prepareStorage(root, dirname(directory))
    const child = join(parent, basename(directory))
    await mkdir(child, { mode: 0o700, recursive: true })
    canonical = await realpath(child)
  }
  if (canonical === root || canonical.startsWith(root + sep)) throw new Error('저장소 밖에 보관 경로가 필요합니다')
  return canonical
}

// Reject on any isolation error. Only a successful return provides an execution path.
export async function createWorktree(repository: string, storageRoot = tmpdir()) {
  const root = await realpath(repository)
  if ((await git(root, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '') !== root)
    throw new Error('저장소 루트가 아닙니다')
  const base = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const tempRoot = await prepareStorage(root, resolve(storageRoot))
  const parent = await mkdtemp(join(tempRoot, 'moon-task-'))
  const path = join(parent, 'work')
  try {
    await git(root, ['worktree', 'add', '--detach', path, base])
    const admin = await registration(root, path, base, storageRoot)
    await writeFile(join(admin, 'moon-owner'), await identity(root, path, base), { flag: 'wx' })
  } catch (error) {
    await rmdir(parent).catch(() => undefined)
    throw error
  }
  return handle(root, path, base, storageRoot)
}

async function identity(root: string, path: string, base: string) {
  const { dev, ino } = await lstat(path, { bigint: true })
  return JSON.stringify([root, path, base, String(dev), String(ino)])
}

async function registration(root: string, path: string, base: string, storageRoot: string) {
  const parent = dirname(path)
  const invalid = new Error('격리 작업 트리를 확인할 수 없습니다')
  if (dirname(parent) !== await realpath(storageRoot) || path.startsWith(root + sep) || !/^moon-task-[a-zA-Z0-9]{6}$/.test(basename(parent)) ||
      path !== join(parent, 'work') || path !== await realpath(path) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
      !(await lstat(join(path, '.git'))).isFile() ||
      await git(root, ['rev-parse', '--show-toplevel']) !== root + '\n') throw invalid
  const common = (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd()
  const admin = (await git(path, ['rev-parse', '--absolute-git-dir'])).trimEnd()
  if (dirname(admin) !== join(common, 'worktrees') || await realpath(admin) !== admin ||
      (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd() !== join(path, '.git') ||
      await git(path, ['rev-parse', '--show-toplevel']) !== path + '\n' ||
      await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'HEAD\n' ||
      await git(path, ['rev-parse', 'HEAD']) !== base + '\n') throw invalid
  return admin
}

export async function reopen(repository: string, path: string, base: string, storageRoot = tmpdir()) {
  const root = await realpath(repository)
  const admin = await registration(root, path, base, storageRoot)
  if (await readFile(join(admin, 'moon-owner'), 'utf8') !== await identity(root, path, base))
    throw new Error('다른 작업 트리입니다')
  return handle(root, path, base, storageRoot)
}

function handle(root: string, path: string, base: string, storageRoot: string) {
  const parent = dirname(path)
  return {
    path, base,
    async changes() {
      await reopen(root, path, base, storageRoot)
      return changes(path, base)
    },
    async remove() {
      await reopen(root, path, base, storageRoot)
      if ((await git(path, ['rev-parse', 'HEAD'])).trim() !== base ||
          await git(path, ['status', '--porcelain', '--ignored', '--untracked-files=all']))
        throw new Error('변경이 남은 작업 트리는 보존합니다')
      await git(root, ['worktree', 'remove', path])
      await rmdir(parent).catch(() => undefined)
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
