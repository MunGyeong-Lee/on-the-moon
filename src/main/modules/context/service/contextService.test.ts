import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { createContextService } from './contextService'

const chat = { project: 'A', sessionId: 'same', kind: 'conversation' } as const
const main = { ...chat, kind: 'main' } as const
const worker = { ...chat, kind: 'worker' } as const

it('restores independent usage and settings after reopening an existing database', () => {
  const directory = mkdtempSync(join(tmpdir(), 'moon-context-'))
  const file = join(directory, 'moon.sqlite')
  let db = new DatabaseSync(file)
  try {
    db.exec("CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO app_state VALUES ('old','kept')")
    const service = createContextService(db)
    service.recordUsage(chat, 0)
    service.recordUsage(main, null)
    service.recordUsage(worker, 20)
    service.setAutoCompress(worker, false)
    service.recordUsage({ ...chat, project: 'B' }, 35)
    service.recordUsage({ ...chat, sessionId: 'other' }, 34.9)
    db.close()
    db = new DatabaseSync(file)
    const restored = createContextService(db)
    expect(restored.get(chat)).toEqual({ ...chat, contextPercent: 0, autoCompress: true })
    expect(restored.get(main)).toEqual({ ...main, contextPercent: null, autoCompress: true })
    expect(restored.get(worker)).toEqual({ ...worker, contextPercent: 20, autoCompress: false })
    expect(restored.get({ ...chat, project: 'B' }).contextPercent).toBe(35)
    expect(restored.get({ ...chat, sessionId: 'other' }).contextPercent).toBe(34.9)
    expect(db.prepare('SELECT value FROM app_state').get()?.value).toBe('kept')
  } finally {
    if (db.isOpen) db.close()
    rmSync(directory, { recursive: true })
  }
})

it('keeps settings across updates and clears stale usage when unavailable', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createContextService(db)
    expect(service.get(chat)).toEqual({ ...chat, contextPercent: null, autoCompress: true })
    expect(service.setAutoCompress(chat, false).contextPercent).toBeNull()
    expect(service.recordUsage(chat, 100).autoCompress).toBe(false)
    expect(service.recordUsage(chat, null)).toEqual({ ...chat, contextPercent: null, autoCompress: false })
    expect(service.setAutoCompress(chat, true).autoCompress).toBe(true)
  } finally {
    db.close()
  }
})

it('rejects invalid updates without overwriting the last measurement', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createContextService(db)
    const before = service.recordUsage(chat, 20)
    for (const value of [-1, 101, NaN, Infinity, '0', undefined])
      expect(() => service.recordUsage(chat, value as number)).toThrow()
    for (const invalid of [{ project: ' ' }, { sessionId: '' }, { kind: 'unknown' }])
      expect(() => service.recordUsage({ ...chat, ...invalid } as typeof chat, 0)).toThrow()
    expect(() => service.setAutoCompress(chat, 1 as unknown as boolean)).toThrow()
    expect(service.get(chat)).toEqual(before)
  } finally {
    db.close()
  }
})
