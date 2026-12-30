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

it('rejects control characters without rewriting existing project names', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const repo = createProjectRepository(db)
    repo.insertIfMissing('기존\t기록', 'legacy-main', 'legacy-queue')
    const projects = createProjects(repo)
    const normal = projects.ensure('  달  탐사  ')
    expect(normal.name).toBe('달  탐사')
    const before = projectRows(db)
    for (let code = 0; code <= 31; code++) {
      expect(() => projects.ensure('새' + String.fromCharCode(code) + '기록')).toThrow('프로젝트 이름')
    }
    expect(projects.ensure('달  탐사')).toEqual(normal)
    expect(projects.find('기존\t기록').mainId).toBe('legacy-main')
    expect(projectRows(db)).toEqual(before)
  } finally {
    db.close()
  }
})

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

it('persists verification per project and clears only on confirmed folder changes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moon-verification-')))
  const path = join(root, 'db')
  const a = join(root, 'a'), b = join(root, 'b')
  let db = new DatabaseSync(path)
  try {
    mkdirSync(a)
    mkdirSync(b)
    const projects = createProjects(createProjectRepository(db))
    projects.ensure('A')
    projects.ensure('B')
    const config = { enabled: true, file: '/bin/cat', args: ['a b', '한글'] }
    expect(projects.getVerification('A')).toBeNull()
    await projects.chooseWorkspace('A', async () => a, async () => true)
    expect(projects.saveVerification('A', config)).toEqual(config)
    expect(projects.getVerification('B')).toBeNull()
    const disabled = { ...config, enabled: false }
    projects.saveVerification('B', disabled)
    db.close()
    db = new DatabaseSync(path)
    const reopened = createProjects(createProjectRepository(db))
    const select = (folder: string, confirmed: boolean) =>
      reopened.chooseWorkspace('A', async () => folder, async () => confirmed)
    await select(a, true)
    await select(b, false)
    expect(reopened.getVerification('A')).toEqual(config)
    await select(b, true)
    expect(reopened.getVerification('A')).toBeNull()
    reopened.saveVerification('A', config)
    renameSync(b, b + '-old')
    mkdirSync(b)
    expect(() => reopened.getVerification('A')).toThrow('교체')
    await select(b, true)
    expect(reopened.getVerification('A')).toBeNull()
    expect(reopened.getVerification('B')).toEqual(disabled)
    expect(reopened.saveVerification('B', null)).toBeNull()
    expect(reopened.getVerification('B')).toBeNull()
  } finally {
    if (db.isOpen) db.close()
    rmSync(root, { recursive: true })
  }
})

it('rejects malformed verification IPC without replacing a saved command', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const projects = createProjects(createProjectRepository(db))
    projects.ensure('A')
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    registerProjectController((key, fn) => handlers.set(key, fn as (...args: unknown[]) => unknown), projects)
    const save = handlers.get('workspace:saveVerification')!
    const get = handlers.get('workspace:getVerification')!
    const config = { enabled: false, file: '/bin/cat', args: [] }
    expect(await save('A', config)).toEqual(config)
    for (const args of [[], ['A'], ['A', config, true], [' A', config], ['missing', config], ['A', undefined]])
      await expect(save(...args)).rejects.toThrow()
    await expect(get('A', true)).rejects.toThrow()
    for (const patch of [
      { enabled: 1 }, { file: 'cat' }, { file: '/tmp/cat' }, { file: '/bin/../bin/cat' },
      { file: '/bin/no-such-moon-tool' }, { args: 'x' }, { args: [3] }, { args: ['x\n'] },
      { args: ['\0'] }, { args: Array(129).fill('') }, { args: ['a'.repeat(4097)] }, { shell: true }
    ]) await expect(save('A', { ...config, ...patch })).rejects.toThrow()
    expect(await get('A')).toEqual(config)
    db.exec("UPDATE project_verification SET settings='invalid'")
    await expect(get('A')).rejects.toThrow('저장된')
  } finally {
    db.close()
  }
})

it('keeps the confirmed review scope only for the selected project and folder across restart', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moon-review-')))
  const path = join(root, 'review.sqlite')
  let db = new DatabaseSync(path)
  try {
    let projects = createProjects(createProjectRepository(db))
    const selection = { modelId: 'm', provider: 'openai', model: 'mock', scope: 'paths' }
    for (const name of ['A', 'B']) {
      projects.ensure(name)
      expect(() => projects.confirmReview(name, selection)).toThrow()
      await projects.chooseWorkspace(name, async () => root, async () => true)
    }
    projects.confirmReview('A', selection)
    db.close()
    db = new DatabaseSync(path)
    projects = createProjects(createProjectRepository(db))
    for (const invalid of [null, { scope: 'all' }, { provider: 'api' }, { modelId: '' }, { extra: true }])
      expect(() => projects.confirmReview('A', invalid && { ...selection, ...invalid })).toThrow()
    expect(projects.getReviewConsent('A')).toEqual(selection)
    expect(projects.getReviewConsent('B')).toBeNull()
    projects.confirmReview('A', { ...selection, scope: 'diff' })
    expect(projects.getReviewConsent('A')?.scope).toBe('diff')
    mkdirSync(join(root, 'other'))
    await projects.chooseWorkspace('A', async () => join(root, 'other'), async () => true)
    expect(projects.getReviewConsent('A')).toBeNull()
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['pick', 'confirm'] as const)('rejects stale %s results after deletion with or without name reuse', async phase => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moon-workspace-owner-')))
  const db = new DatabaseSync(join(root, 'db'))
  try {
    db.exec('PRAGMA foreign_keys=ON')
    const repo = createProjectRepository(db)
    const projects = createProjects(repo)
    const fresh = join(root, 'fresh')
    const stale = join(root, 'stale')
    mkdirSync(fresh)
    mkdirSync(stale)
    const settings = { enabled: true, file: '/bin/cat', args: [] }
    const consent = { modelId: 'm', provider: 'openai', model: 'mock', scope: 'paths' }
    for (const recreate of [false, true]) {
      const original = projects.ensure('A')
      if (phase === 'confirm') await projects.chooseWorkspace('A', async () => root, async () => true)
      async function removeOriginal() {
        db.prepare('DELETE FROM projects WHERE mainId=?').run(original.mainId)
        if (!recreate) return
        const next = createProjects(repo)
        expect(next.ensure('A').mainId).not.toBe(original.mainId)
        await next.chooseWorkspace('A', async () => fresh, async () => true)
        next.saveVerification('A', settings)
        next.confirmReview('A', consent)
      }
      const confirm = vi.fn(async () => {
        await removeOriginal()
        return true
      })
      await expect(projects.chooseWorkspace('A', async () => {
        if (phase === 'pick') await removeOriginal()
        return stale
      }, confirm)).rejects.toThrow('프로젝트가 삭제되거나 변경')
      expect(confirm).toHaveBeenCalledTimes(phase === 'confirm' ? 1 : 0)
      expect(repo.saveWorkspace('A', original.mainId, stale, 'obsolete')).toBe(false)
      if (!recreate) {
        expect(repo.find('A')).toBeUndefined()
        expect(repo.workspace('A')).toBeUndefined()
      } else {
        expect(projects.getWorkspace('A')).toBe(fresh)
        expect(projects.getVerification('A')).toEqual(settings)
        expect(projects.getReviewConsent('A')).toEqual(consent)
      }
    }
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
