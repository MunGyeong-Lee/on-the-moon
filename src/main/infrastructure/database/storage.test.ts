import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { createAppState, openStorage } from './storage'

function temporaryDirectory() {
  const dir = mkdtempSync(join(tmpdir(), 'moon-storage-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

it('keeps legacy projects and the saved value across a read-only restart', async () => {
  const dir = temporaryDirectory()
  const legacy = new DatabaseSync(join(dir, 'moon.sqlite'))
  try {
    legacy.exec("CREATE TABLE projects(name TEXT); INSERT INTO projects VALUES('moon-01')")
  } finally {
    legacy.close()
  }
  const db = openStorage(dir)
  try {
    expect(db.prepare('SELECT name FROM projects').get()?.name).toBe('moon-01')
    expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1)
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
    await createAppState(db).saveLastProjectId('moon-01')
  } finally {
    db.close()
  }
  const reader = openStorage(dir, true)
  try {
    const state = createAppState(reader)
    await expect(state.saveLastProjectId('changed')).rejects.toThrow()
    expect(reader.isTransaction).toBe(false)
    expect(await state.readLastProjectId()).toBe('moon-01')
    expect(() => reader.exec("UPDATE projects SET name='changed'")).toThrow(/readonly/i)
    expect(reader.prepare('SELECT name FROM projects').get()?.name).toBe('moon-01')
  } finally {
    reader.close()
  }
})

it('rolls back a partial update and serializes subsequent requests', async () => {
  const db = openStorage(temporaryDirectory())
  try {
    const state = createAppState(db)
    expect(await state.readLastProjectId()).toBeNull()
    await state.saveLastProjectId('original')
    // FAIL keeps the statement's preceding changes until the transaction rolls back.
    db.exec(`CREATE TRIGGER reject_update AFTER UPDATE ON app_state
      WHEN NEW.value = 'fail' BEGIN SELECT RAISE(FAIL, 'rejected'); END`)
    await expect(state.saveLastProjectId('fail')).rejects.toThrow()
    expect(db.isTransaction).toBe(false)
    expect(await state.readLastProjectId()).toBe('original')
    await Promise.all([state.saveLastProjectId('first'), state.saveLastProjectId("moon'02")])
    expect(await state.readLastProjectId()).toBe("moon'02")
  } finally {
    db.close()
  }
})
