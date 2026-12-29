import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openStorage } from '../../../infrastructure/database/storage'
import { createInboxRepository } from '../repository/inboxRepository'
import { createOrchestration, registerInbox } from './orchestrationService'

import { createCodingService } from './codingService'
import { createDecisionStore } from '../../decision/service/decisionService'
import { createRuns } from '../../execution/service/executionService'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRun } from '../../execution/domain/run'
import { runCoding } from '../../../infrastructure/llm/coding'

vi.mock('../../../infrastructure/git/worktrees', () => ({ isRepository: async () => true }))
vi.mock('../../../infrastructure/llm/coding', () => ({ runCoding: vi.fn() }))

it('commits reports before notification and keeps deferred handling separate from FIFO and joins', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'moon-inbox-'))
  let db = openStorage(directory)
  const reader = openStorage(directory, true)
  const visible: unknown[] = []
  let detach = registerInbox(createInboxRepository(db), id => {
    visible.push(reader.prepare('SELECT kind, processed FROM worker_inbox WHERE id = ?').get(id))
  })
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const started: string[] = []
  const reports = (['completed', 'decision', 'error'] as const).map(kind => ({ kind, text: kind + ' 내용' }))
  const decide = vi.fn()
  try {
    const main = createOrchestration({
      decide, relay: vi.fn(),
      async execute({ messageId, task }, send) {
        started.push(messageId + task.id)
        if (messageId === 'A' && task.id === 'work') {
          for (const report of reports) await send(report)
          await gate
          throw new Error('작업 실패')
        }
      }
    })
    const tasks = [{ id: 'work', dependsOn: [], prompt: '' }]
    const results = ['A', 'B', 'C'].map(messageId => main.enqueue({
      project: 'p', sessionId: 's', messageId,
      tasks: messageId === 'A' ? [...tasks, { id: 'join', dependsOn: ['work'], prompt: '' }] : tasks
    }))
    await vi.waitFor(() => expect(visible).toEqual(reports.map(({ kind }) => ({ kind, processed: 0 }))))
    expect(started).toEqual(['Awork'])
    expect(decide).toHaveBeenCalledTimes(1)
    resume()
    expect((await Promise.all(results))[0].get('join')).toBe('blocked')
    expect(started).toEqual(['Awork', 'Bwork', 'Cwork'])
    detach()
    db.close()
    db = openStorage(directory)
    detach = registerInbox(createInboxRepository(db), vi.fn())
    const restored = createOrchestration({ execute: vi.fn(), decide, relay: vi.fn() })
    const pending = restored.pendingReports('p')
    expect(pending).toEqual(reports.map((report, i) => ({
      ...report, id: i + 1, project: 'p', sessionId: 's', messageId: 'A', from: 'work', processed: 0
    })))
    expect(restored.markProcessed('other', 1)).toBe(false)
    expect(restored.markProcessed('p', 1)).toBe(true)
    expect(restored.markProcessed('p', 1)).toBe(false)
    expect(restored.pendingReports('p')).toEqual(pending.slice(1))
  } finally {
    resume()
    detach()
    reader.close()
    db.close()
    rmSync(directory, { recursive: true })
  }
})

it('reports the existing edit decision immediately while the next edit waits in FIFO', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'moon-approval-'))
  const db = openStorage(directory)
  const inbox = createInboxRepository(db)
  const events: unknown[] = []
  const detach = registerInbox(inbox, id => events.push(inbox.pending('p').find(row => row.id === id)))
  const shutdown = new AbortController()
  try {
    db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
      INSERT INTO projects VALUES ('p');
      CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
      INSERT INTO sessions VALUES ('s','p')`)
    const list = () => [{ id:'m', provider:'openai' as const, mode:'cli' as const,
      model:'test', temperature:0, maxTokens:10 }]
    const store = createDecisionStore(db, list)
    const repo = createExecutionRepository(db)
    const roots = ['first', 'second']
    for (const id of roots) repo.save({ ...createRun('m','private prompt'), id, sessionId:'s',
      project:'p', provider:'openai', modelName:'test', response:'answer', status:'completed' })
    const runs = createRuns(repo, {list, run:vi.fn()}, () => {},
      {get:vi.fn(() => ({id:'s',project:'p'}))}, {resolve:vi.fn()}, store)
    const coding = createCodingService(runs, {resolveWorkspace: () => directory}, list,
      {check:vi.fn()}, {record:vi.fn()}, store, shutdown.signal)
    const jobs = roots.map(id => expect(coding.request('p', id)).rejects.toThrow('취소'))
    try {
      for (const [index, messageId] of roots.entries()) {
        await vi.waitFor(() => expect(events).toHaveLength(index + 1))
        expect(store.list('s')).toHaveLength(index + 1)
        const [waiting] = store.list('s').filter(row => row.status === 'waiting')
        expect(waiting.kind).toBe('execution')
        expect(events[index]).toMatchObject({ project:'p', sessionId:'s', messageId, processed:0,
          kind:'decision', text:'격리 편집 승인 대기 · ' + waiting.id })
        expect(repo.list().filter(run => run.status === 'running').map(run => run.id)).toEqual([waiting.id])
        store.respond('s', waiting.id, 'reject')
      }
    } finally {
      shutdown.abort()
      await Promise.all(jobs)
    }
    expect(events).toEqual(inbox.pending('p'))
    expect(runCoding).not.toHaveBeenCalled()
  } finally {
    detach()
    db.close()
    rmSync(directory, { recursive:true })
  }
})
