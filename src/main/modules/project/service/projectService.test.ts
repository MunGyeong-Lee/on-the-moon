import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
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
