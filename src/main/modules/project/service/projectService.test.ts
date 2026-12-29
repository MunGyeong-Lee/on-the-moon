import { mkdirSync, realpathSync, renameSync, symlinkSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { createProjectRepository } from '../repository/projectRepository'
import { createProjects } from './projectService'

function projectRows(db: DatabaseSync) {
  return db.prepare('SELECT name, mainId, queueId FROM projects ORDER BY name').all()
}

it('preserves both project pairs across repeated opens, restart and a failed lookup', () => {
  const directory = mkdtempSync(join(tmpdir(), 'moon-projects-'))
  const path = join(directory, 'projects.sqlite')
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path)
    const projects = createProjects(createProjectRepository(db))
    const a = projects.ensure('A')
    const b = projects.ensure('B')
    expect(projects.ensure(' A ')).toEqual(a)
    expect(projects.ensure('B')).toEqual(b)
    expect(b.mainId).not.toBe(a.mainId)
    expect(b.queueId).not.toBe(a.queueId)
    expect(() => projects.ensure(' ')).toThrow('프로젝트 이름을 확인하세요.')
    expect(projectRows(db)).toEqual([a, b])
    db.close()

    db = new DatabaseSync(path)
    const reopened = createProjects(createProjectRepository(db))
    expect(reopened.find('A')).toEqual(a)
    expect(reopened.find('B')).toEqual(b)
    expect(projectRows(db)).toEqual([a, b])
    expect(() => reopened.find('missing')).toThrow('프로젝트가 없습니다.')
    expect(projectRows(db)).toEqual([a, b])
  } finally {
    if (db?.isOpen) db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps existing IDs on a name conflict and rejects duplicate main or queue IDs', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const repository = createProjectRepository(db)
    repository.insertIfMissing('A', 'main-a', 'queue-a')
    repository.insertIfMissing('A', 'main-b', 'queue-b')
    expect(() => repository.insertIfMissing('B', 'main-a', 'queue-b'))
      .toThrow(/UNIQUE constraint failed: projects.mainId/)
    expect(() => repository.insertIfMissing('B', 'main-b', 'queue-a'))
      .toThrow(/UNIQUE constraint failed: projects.queueId/)
    expect(projectRows(db)).toEqual([{ name: 'A', mainId: 'main-a', queueId: 'queue-a' }])
  } finally {
    db.close()
  }
})

import { registerProjectController } from '../controller/projectController'
import { dialog } from 'electron'
vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() } }))

it('isolates persistent folders and checks native selection, confirmation and path identity', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moon-folders-')))
  const [a, b, c] = ['a', 'b', 'c'].map(name => join(root, name))
  const file = join(root, 'db')
  let db = new DatabaseSync(file)
  try {
    for (const path of [a, b, c]) mkdirSync(path)
    const projects = createProjects(createProjectRepository(db))
    projects.ensure('A')
    projects.ensure('B')
    const handlers = new Map<string, (...args: string[]) => unknown>()
    registerProjectController((key, fn) => handlers.set(key, fn as (...args: string[]) => unknown), projects)
    const choose = handlers.get('workspace:choose')!
    const get = handlers.get('workspace:get')!
    const pick = vi.mocked(dialog.showOpenDialog)
    const confirm = vi.mocked(dialog.showMessageBox)
    await expect(choose('A', a)).rejects.toThrow()
    await expect(choose('missing')).rejects.toThrow()
    expect(pick).not.toHaveBeenCalled()
    pick.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await choose('A')).toBeNull()
    const select = (path: string) => pick.mockResolvedValueOnce({ canceled: false, filePaths: [path] })
    select(a)
    expect(await choose('A')).toBe(a)
    expect(await get('B')).toBeNull()
    select(b)
    expect(await choose('B')).toBe(b)
    expect(confirm).not.toHaveBeenCalled()
    select(c)
    confirm.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    expect(await choose('A')).toBe(a)
    expect(await get('A')).toBe(a)
    select(c)
    confirm.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    expect(await choose('A')).toBe(c)
    db.close()
    db = new DatabaseSync(file)
    const reopened = createProjects(createProjectRepository(db))
    expect(reopened.getWorkspace('A')).toBe(c)
    expect(reopened.getWorkspace('B')).toBe(b)
    symlinkSync(b, join(c, 'link'))
    mkdirSync(join(c, 'inside'))
    expect(reopened.resolveWorkspace('A', 'inside')).toBe(join(c, 'inside'))
    for (const path of ['../b', b, 'link', 'link/child'])
      expect(() => reopened.resolveWorkspace('A', path)).toThrow()
    await expect(reopened.chooseWorkspace('A', async () => a, async () => {
      renameSync(a, a + '-old')
      mkdirSync(a)
      return true
    })).rejects.toThrow('교체')
    expect(reopened.getWorkspace('A')).toBe(c)
    renameSync(c, c + '-old')
    symlinkSync(b, c)
    expect(() => reopened.getWorkspace('A')).toThrow('심볼릭')
    rmSync(c)
    mkdirSync(c)
    expect(() => reopened.getWorkspace('A')).toThrow('교체')
  } finally {
    if (db.isOpen) db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
