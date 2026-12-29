import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openStorage } from '../../../infrastructure/database/storage'
import { createDecisionStore } from '../../decision/service/decisionService'
import { runReview } from './reviewService'
import type { Operation } from './executionGuard'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'moon-recovery-'))
  let db = openStorage(dir)
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true }) })
  db.exec("CREATE TABLE projects(name TEXT PRIMARY KEY); INSERT INTO projects VALUES ('p');" +
    "CREATE TABLE sessions(id TEXT PRIMARY KEY,project TEXT); INSERT INTO sessions VALUES ('s','p')")
  const open = () => createDecisionStore(db, () => [{ id: 'm', provider: 'openai' }])
  const decisions = open()
  const controller = new AbortController()
  const guard = {
    runId: 'child', sessionId: 's', modelId: 'm', signal: controller.signal, decisions,
    authorize: vi.fn(async (_operation: Operation) => true),
    withinBudget: vi.fn(() => true), isolated: vi.fn(() => true)
  }
  const reopen = () => {
    db.close()
    db = openStorage(dir)
    return open().list('s')
  }
  return { guard, controller, reopen }
}

it('rechecks every action and persists one third rejection in the decisions tab', async () => {
  const { guard, reopen } = fixture()
  const verify = vi.fn(async () => ({ exitCode: 1, output: 'test failed' }))
  const inspect = vi.fn(async () => ({ approved: false as const, reason: '누락된 테스트' }))
  const rework = vi.fn()
  const save = vi.fn()
  expect(await runReview(guard, { verify, inspect, rework, save })).toBe('stopped')
  expect(guard.authorize.mock.calls.map(([operation]) => operation)).toEqual(['verify','inspect','rework','verify','inspect','rework','verify','inspect'])
  expect(guard.withinBudget).toHaveBeenCalledTimes(8)
  expect(guard.isolated).toHaveBeenCalledTimes(8)
  expect(inspect).toHaveBeenCalledWith({ exitCode: 1, output: 'test failed' })
  expect(rework).toHaveBeenCalledTimes(2)
  expect(save.mock.calls.map(([row]) => row.action)).toEqual(['rework','rework','report'])
  expect(reopen()).toMatchObject([{ id: 'review:child', status: 'waiting', reason: '누락된 테스트' }])
})

it('skips verification and blocks rework after a budget change', async () => {
  const { guard, reopen } = fixture()
  const rework = vi.fn()
  guard.withinBudget.mockReturnValueOnce(true).mockReturnValue(false)
  await runReview(guard, { verify: null, inspect: async () => ({ approved: false, reason: '수정' }), rework, save: vi.fn() })
  expect(guard.authorize.mock.calls.map(([operation]) => operation)).toEqual(['inspect','rework'])
  expect(rework).not.toHaveBeenCalled()
  expect(reopen()[0].reason).toContain('예산')
})
