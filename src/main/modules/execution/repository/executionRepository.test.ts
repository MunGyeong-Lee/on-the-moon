import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Run } from '../dto/run'
import { createExecutionRepository } from './executionRepository'

let db: DatabaseSync
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'execution-'))
  db = new DatabaseSync(join(directory, 'runs.db'))
})
afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true })
})

const original: Run = {
  id: 'first', project: 'A', sessionId: 'one', modelId: 'model', provider: 'openai',
  prompt: '같은 질문', response: '같은 답변', status: 'completed', createdAt: 1,
  steps: [{ id: 'step', name: '준비', dependsOn: [], status: 'completed',
    startedAt: 1, endedAt: 2, tokens: null, logs: ['선택 유지'] }]
}
const derived = ['child', 'retry', 'resume'].map(id => ({ ...original, id, messageId: original.id }))
const rows = () => db.prepare('SELECT * FROM runs ORDER BY rowid').all()
const messages = () => db.prepare('SELECT * FROM messages ORDER BY messageId').all()

it('migrates all legacy snapshots atomically and keeps references across two restarts', () => {
  db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE session_provider_grants (session_id TEXT, provider TEXT, PRIMARY KEY(session_id, provider));
    INSERT INTO session_provider_grants VALUES ('one', 'anthropic')`)
  const legacy = [original, { ...original, id: 'second', provider: undefined }, ...derived]
  for (const run of legacy) db.prepare('INSERT INTO runs VALUES (?, ?)').run(run.id, JSON.stringify(run))
  const before = rows()
  db.exec(`CREATE TRIGGER reject_child BEFORE UPDATE ON runs WHEN NEW.id = 'child'
    BEGIN SELECT RAISE(ABORT, 'migration failure'); END`)
  expect(() => createExecutionRepository(db)).toThrow('migration failure')
  expect(db.isTransaction).toBe(false)
  expect(rows()).toEqual(before)
  expect(messages()).toEqual([])
  db.exec('DROP TRIGGER reject_child')
  createExecutionRepository(db)
  expect(messages().map(row => row.messageId)).toEqual(['first', 'second'])
  expect(rows().map(row => JSON.parse(String(row.snapshot)))).toEqual(
    legacy.map(({ prompt, response, ...run }) => ({ ...run, messageId: run.messageId ?? run.id }))
  )
  db.exec(`CREATE TRIGGER reject_rewrite BEFORE UPDATE ON runs
    BEGIN SELECT RAISE(ABORT, 'already migrated'); END`)
  for (let i = 0; i < 2; i++) {
    db.close()
    db = new DatabaseSync(join(directory, 'runs.db'))
    const repo = createExecutionRepository(db)
    expect(repo.list()).toEqual([...legacy].reverse())
    expect(repo.allowsHistory('one', 'anthropic')).toBe(true)
    expect(repo.allowsHistory('one', 'openai')).toBe(false)
    expect(messages()).toHaveLength(2)
  }
})

it('shares one message across child, retry and resume while separating independent requests', () => {
  const repo = createExecutionRepository(db)
  repo.save({ ...original, status: 'queued', response: '' })
  repo.save(original)
  for (const run of derived) repo.save(run)
  repo.save({ ...original, id: 'second' })
  expect(messages()).toHaveLength(2)
  expect(repo.list()).toEqual([{ ...original, id: 'second' }, ...[...derived].reverse(), original])
  for (const row of rows()) {
    const snapshot = JSON.parse(String(row.snapshot))
    expect(snapshot.messageId).toBe(row.id === 'second' ? 'second' : 'first')
    expect(snapshot).not.toHaveProperty('prompt')
    expect(snapshot).not.toHaveProperty('response')
  }
})

it.each([{ sessionId: 'other' }, { project: 'B' }])('rejects foreign references on write and read %o', scope => {
  const repo = createExecutionRepository(db)
  repo.save(original)
  const foreign = { ...derived[0], ...scope }
  expect(() => repo.save(foreign)).toThrow()
  expect(repo.list()).toEqual([original])
  const { prompt, response, ...metadata } = foreign
  db.prepare('INSERT INTO runs VALUES (?, ?)').run(metadata.id, JSON.stringify(metadata))
  expect(() => repo.list()).toThrow()
})

it('rolls back message and snapshot changes when a grant fails', () => {
  const repo = createExecutionRepository(db)
  const running: Run = { ...original, status: 'running', response: '' }
  repo.save(running)
  db.exec(`CREATE TRIGGER reject_grant BEFORE INSERT ON session_provider_grants
    BEGIN SELECT RAISE(ABORT, 'grant failure'); END`)
  expect(() => repo.saveWithGrant(original, 'openai')).toThrow('grant failure')
  expect(repo.list()).toEqual([running])
  expect(repo.allowsHistory('one', 'openai')).toBe(false)
  expect(db.isTransaction).toBe(false)
  db.exec('DROP TRIGGER reject_grant')
  repo.saveWithGrant(original, 'openai')
  expect(repo.list()).toEqual([original])
  expect(repo.allowsHistory('one', 'openai')).toBe(true)
})

it('does not leave an orphan message if writing a new snapshot fails', () => {
  const repo = createExecutionRepository(db)
  db.exec(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON runs
    BEGIN SELECT RAISE(ABORT, 'snapshot failure'); END`)
  expect(() => repo.save(original)).toThrow('snapshot failure')
  expect(messages()).toEqual([])
  expect(rows()).toEqual([])
  expect(db.isTransaction).toBe(false)
})

it('preserves migrated rows and all legacy originals when a later snapshot is incomplete', () => {
  const repo = createExecutionRepository(db)
  repo.save(original)
  const insert = db.prepare('INSERT INTO runs VALUES (?, ?)')
  insert.run('second', JSON.stringify({ ...original, id: 'second' }))
  insert.run('broken', JSON.stringify({ ...original, id: 'broken', response: undefined }))
  const before = rows()
  const existing = messages()
  expect(() => createExecutionRepository(db)).toThrow('문답 원문이 누락되었습니다.')
  expect(rows()).toEqual(before)
  expect(messages()).toEqual(existing)
  expect(db.isTransaction).toBe(false)
})
