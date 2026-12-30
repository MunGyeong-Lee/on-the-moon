import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { openStorage } from '../../../infrastructure/database/storage'
import { createDecisionStore } from '../../decision/service/decisionService'
import { createRun } from '../../execution/domain/run'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRuns } from '../../execution/service/executionService'
import { createInboxRepository } from '../repository/inboxRepository'
import { createReviewRepository } from '../repository/reviewRepository'
import { createCodingService } from './codingService'
import { registerInbox } from './orchestrationService'

// Count launches without replacing the macOS sandbox or the executable it starts.
vi.mock('node:child_process', async original => {
  const child = await original<typeof import('node:child_process')>()
  return { ...child, spawn: vi.fn(child.spawn) }
})

const prepareTree = vi.hoisted(() => vi.fn<() => void>())
vi.mock('../../../infrastructure/git/worktrees', () => ({
  git: async () => 'base',
  isRepository: async () => true,
  reopen: async () => ({}),
  async createWorktree(root: string, storage: string) {
    prepareTree()
    const path = join(storage, 'tree')
    const admin = join(storage, 'admin')
    mkdirSync(path, { recursive: true })
    mkdirSync(admin)
    writeFileSync(join(path, '.git'), 'gitdir: ' + admin)
    writeFileSync(join(admin, 'moon-owner'), JSON.stringify([root, path, 'base']))
    return {
      path, base: 'base',
      async remove() {
        if (existsSync(join(path, 'started'))) throw new Error('Pending changes')
      }
    }
  }
}))

function fixture(preset: 'ask' | 'fullAccess') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moon-guards-')))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  })
  const root = join(dir, 'root')
  const storage = join(dir, 'storage')
  const bin = join(dir, 'bin')
  mkdirSync(root)
  mkdirSync(bin)
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "$$" >> started\n/bin/cat > payload\n', { mode: 0o700 })
  vi.stubEnv('HOME', dir)
  vi.stubEnv('PATH', bin)
  vi.mocked(spawn).mockClear()
  prepareTree.mockReset()

  const db = openStorage(dir)
  onTestFinished(() => db.close())
  const detach = registerInbox(createInboxRepository(db), () => {})
  onTestFinished(detach)
  db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
    INSERT INTO projects VALUES ('p');
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
    INSERT INTO sessions VALUES ('s','p')`)
  const list = () => [{ id: 'm', provider: 'openai' as const, mode: 'cli' as const,
    model: 'test', temperature: 0, maxTokens: 10 }]
  const decisions = createDecisionStore(db, list)
  function permission(value: typeof preset) {
    const policy = decisions.settings('p')
    policy.presets.openai = value
    decisions.saveSettings('p', policy)
  }
  permission(preset)
  const repo = createExecutionRepository(db)
  repo.save({ ...createRun('m', 'original'), id: 'root', sessionId: 's', project: 'p',
    provider: 'openai', modelName: 'test', response: 'answer', status: 'completed' })
  const repository = createReviewRepository(db)
  let workspace = root
  const resolveWorkspace = () => workspace
  const runs = createRuns(repo, { list, run: vi.fn() }, () => {},
    { get: () => ({ id: 's', project: 'p' }) }, { resolve: vi.fn() }, decisions, undefined, undefined,
    { repository, directory: storage, workspace: resolveWorkspace })
  const shutdown = new AbortController()
  const record = vi.fn()
  const coding = createCodingService(runs, { resolveWorkspace }, list, { check: () => null }, { record },
    decisions, shutdown.signal, undefined, undefined, undefined, { settings: () => null, storageRoot: storage })
  onTestFinished(async () => {
    shutdown.abort()
    await coding.drain()
    runs.close()
  })
  function checkStarts(expected: number) {
    const marker = join(storage, 'tree', 'started')
    const pids = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : []
    expect(spawn).toHaveBeenCalledTimes(expected)
    expect(pids).toHaveLength(expected)
    for (const pid of pids) expect(pid).toMatch(/^[1-9]\d*$/)
    expect(existsSync(join(root, 'started'))).toBe(false)
  }
  return { db, decisions, coding, runs, record, repository, checkStarts, permission,
    move: () => { workspace = join(dir, 'other') } }
}

describe.runIf(process.platform === 'darwin')('isolated edit guards', () => {
  it('does not launch work for an ownerless approval', async () => {
    const { decisions, coding, runs, checkStarts } = fixture('ask')
    decisions.receive('s', 'orphan', 'ownerless', { kind: 'execution', action: 'edit' }, 'm')
    decisions.respond('s', 'orphan', 'approve')
    await coding.drain()
    expect(runs.list()).toHaveLength(1)
    checkStarts(0)
  })

  for (const preset of ['ask', 'fullAccess'] as const) {
    it.each(['D042', 'D044', 'D051', 'D052', 'ok'])(preset + ' %s', async fault => {
      const { db, decisions, coding, runs, record, repository, checkStarts, permission, move } = fixture(preset)
      if (fault === 'D042') prepareTree.mockImplementationOnce(() => permission(preset === 'ask' ? 'fullAccess' : 'ask'))
      if (fault === 'D051') prepareTree.mockImplementationOnce(move)
      if (fault === 'D052') db.exec(`CREATE TRIGGER failReview BEFORE INSERT ON pending_reviews
        BEGIN SELECT RAISE(ABORT,'review unavailable'); END`)
      // Full access records an automatic decision instead of waiting for an approval.
      if (fault === 'D044' && preset === 'fullAccess') db.exec(`CREATE TRIGGER failDecision BEFORE INSERT ON decisions
        BEGIN SELECT RAISE(ABORT,'decision unavailable'); END`)

      const waiting = new Promise<string>(resolve => {
        const wait = decisions.waitForApproval
        vi.spyOn(decisions, 'waitForApproval').mockImplementationOnce((session, id, signal) => {
          const result = wait(session, id, signal)
          resolve(id)
          return result
        })
      })
      const result = coding.request('p', 'root').then(() => true, () => false)
      if (preset === 'ask') {
        const id = await Promise.race([waiting, result.then(() => { throw new Error('Missing approval') })])
        checkStarts(0)
        decisions.respond('s', id, 'approve')
        checkStarts(0)
        expect(() => decisions.respond('s', id, 'approve')).toThrow()
        if (fault === 'D044') {
          const claim = db.prepare('UPDATE decision_continuations SET claimed=1 WHERE requestId=? AND claimed=0')
          expect(claim.run(id).changes).toBe(1)
        }
      }
      expect(await result).toBe(fault === 'ok')
      expect(prepareTree).toHaveBeenCalledTimes(fault === 'D044' ? 0 : 1)
      if (fault !== 'ok') {
        expect(repository.all()).toHaveLength(0)
        expect(record).not.toHaveBeenCalled()
        checkStarts(0)
        return
      }
      const [decision] = decisions.list('s')
      expect(decision.status).toBe(preset === 'ask' ? 'approved' : 'automatic')
      expect(repository.all().map(row => row.runId)).toEqual([decision.id])
      expect(runs.list().find(row => row.id === decision.id)?.status).toBe('completed')
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: decision.id }))
      await expect(coding.resume('s', decision.id)).rejects.toThrow()
      checkStarts(1)
    })
  }
})
