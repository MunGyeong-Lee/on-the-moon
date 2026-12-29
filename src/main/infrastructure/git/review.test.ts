import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createWorktree, git, reopen } from './worktrees'
import { apply, discard } from './review'

let root: string, path: string, base: string
const read = (dir: string, file = 'file') => readFile(join(dir, file), 'utf8')

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'moon-fixture-')))
  await git(root, ['init'])
  await writeFile(join(root, 'file'), 'before')
  await git(root, ['add', '.'])
  await git(root, ['-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-m', 'fixture'])
  const work = await createWorktree(root)
  path = work.path
  base = work.base
  await writeFile(join(path, 'file'), 'after')
  await writeFile(join(path, 'new'), 'isolated')
})

afterEach(async () => {
  if (path) await rm(join(path, '..'), { recursive: true, force: true })
  await rm(root, { recursive: true, force: true })
})

it('reopens without applying, then explicitly applies tracked and untracked changes', async () => {
  await writeFile(join(root, 'other'), 'keep')
  expect(await (await reopen(root, path, base)).changes()).toHaveLength(2)
  expect(await read(root)).toBe('before')
  await apply(root, path, base)
  expect(await read(root)).toBe('after')
  expect(await read(root, 'new')).toBe('isolated')
  expect(await read(root, 'other')).toBe('keep')
  await expect(realpath(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['file', 'new'])('preserves both sides on collision with %s', async file => {
  await writeFile(join(root, file), 'mine')
  await expect(apply(root, path, base)).rejects.toThrow()
  expect(await read(root, file)).toBe('mine')
  expect(await read(path)).toBe('after')
  expect(await read(path, 'new')).toBe('isolated')
})

it('refuses aliases, unrelated worktrees and incorrect bases before explicit discard', async () => {
  const alias = join(root, 'alias')
  await symlink(path, alias)
  const other = join(root, 'other')
  await git(root, ['worktree', 'add', '--detach', other, base])
  for (const target of [alias, other, root, path + '/../work']) {
    await expect(discard(root, target, base)).rejects.toThrow()
    expect(await read(target)).toBeTruthy()
  }
  await expect(discard(root, path, '0'.repeat(40))).rejects.toThrow()
  await discard(root, path, base)
  expect(await read(root)).toBe('before')
  await expect(realpath(path)).rejects.toThrow()
})

it('rolls back when Git refuses removal of a locked tree', async () => {
  await git(root, ['worktree', 'lock', path])
  await expect(apply(root, path, base)).rejects.toThrow()
  expect(await read(root)).toBe('before')
  await expect(read(root, 'new')).rejects.toThrow()
  expect(await read(path, 'new')).toBe('isolated')
})

it('protects nested repositories and refuses symlinks pointing outside isolation', async () => {
  await symlink(join(root, 'file'), join(path, 'link'))
  await expect(apply(root, path, base)).rejects.toThrow()
  expect(await read(root)).toBe('before')
  await git(path, ['init', 'nested'])
  await expect(discard(root, path, base)).rejects.toThrow()
  expect(await read(path, 'new')).toBe('isolated')
})

it('preserves ignored original files on collision', async () => {
  await writeFile(join(root, '.gitignore'), 'new\n')
  await writeFile(join(root, 'new'), 'private')
  await expect(apply(root, path, base)).rejects.toThrow()
  expect(await read(root, 'new')).toBe('private')
  expect(await read(root)).toBe('before')
  expect(await read(path, 'new')).toBe('isolated')
})

it.each([apply, discard])('requires the designated storage root through review with %s', async action => {
  const storage = join(dirname(path), 'persistent', 'tasks')
  const saved = await createWorktree(root, storage)
  await writeFile(join(saved.path, 'file'), 'saved')
  await expect(action(root, saved.path, saved.base)).rejects.toThrow()
  expect(await (await reopen(root, saved.path, saved.base, storage)).changes()).toHaveLength(1)
  await action(root, saved.path, saved.base, storage)
  expect(await read(root)).toBe(action === apply ? 'saved' : 'before')
  await expect(realpath(saved.path)).rejects.toThrow()
  expect(await read(path)).toBe('after')
})

it('refuses storage inside the repository before creating directories', async () => {
  const inside = join(root, 'forbidden')
  await expect(createWorktree(root, inside)).rejects.toThrow()
  await expect(realpath(inside)).rejects.toThrow()
})
