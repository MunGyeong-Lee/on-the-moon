import { mkdtemp, readdir, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { git, reopen } from './worktrees'

const reviewing = new Set<string>()

// Never recurse into an independent checkout during forced removal.
async function checkContents(directory: string, top = true) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git') {
      if (top && entry.isFile()) continue
      throw new Error('중첩 저장소를 보존합니다')
    }
    if (entry.isDirectory()) await checkContents(join(directory, entry.name), false)
    else if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('특수 파일을 보존합니다')
  }
}

async function review(repository: string, path: string, base: string, merge: boolean, storageRoot?: string) {
  const root = await realpath(repository)
  if (reviewing.has(root)) throw new Error('변경사항을 처리 중입니다')
  reviewing.add(root)
  try {
    await reopen(root, path, base, storageRoot)
    await checkContents(path)
    if (!merge) return await removeOwned(root, path, base, storageRoot)

    const temp = await mkdtemp(join(tmpdir(), 'moon-review-'))
    const index = join(temp, 'index')
    const patch = join(temp, 'changes.patch')
    try {
      async function snapshot() {
        if (await git(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']))
          throw new Error('무시된 파일이 남아 있습니다')
        await git(path, ['read-tree', base], index)
        await git(path, ['add', '-A', '--', '.'], index)
        const tree = (await git(path, ['write-tree'], index)).trim()
        const staged = (await git(path, ['write-tree'])).trim()
        if (staged !== tree && staged !== (await git(path, ['rev-parse', base + '^{tree}'])).trim())
          throw new Error('별도로 스테이징된 변경이 있습니다')
        const raw = await git(path, ['diff', '--raw', '--no-renames', base, tree, '-z'])
        if (raw.split('\0').some((entry, i) => i % 2 === 0 && /^:(?:120000|160000|\d+ (?:120000|160000))/.test(entry)))
          throw new Error('링크와 하위 저장소는 직접 검토해야 합니다')
        return tree
      }
      const tree = await snapshot()
      await git(path, ['diff', '--output=' + patch, '--binary', '--no-renames', '--no-ext-diff',
        '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', base, tree])
      if (await git(root, ['rev-parse', 'HEAD']) !== base + '\n' ||
          await git(root, ['status', '--porcelain', '--untracked-files=no']))
        throw new Error('원본 변경과 충돌할 수 있습니다')
      const args = ['apply', '--whitespace=nowarn']
      await git(root, [...args, '--check', patch])
      await git(root, [...args, patch])
      try {
        await reopen(root, path, base, storageRoot)
        if (tree !== await snapshot()) throw new Error('검토 중 변경되었습니다')
        await removeOwned(root, path, base, storageRoot)
      } catch (error) {
        await git(root, [...args, '--reverse', patch])
        throw error
      }
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined)
    }
  } finally {
    reviewing.delete(root)
  }
}

async function removeOwned(root: string, path: string, base: string, storageRoot?: string) {
  await reopen(root, path, base, storageRoot)
  await checkContents(path)
  await git(root, ['worktree', 'remove', '--force', path])
  await rmdir(dirname(path)).catch(() => undefined)
}

export function apply(repository: string, path: string, base: string, storageRoot?: string) {
  return review(repository, path, base, true, storageRoot)
}

export function discard(repository: string, path: string, base: string, storageRoot?: string) {
  return review(repository, path, base, false, storageRoot)
}
