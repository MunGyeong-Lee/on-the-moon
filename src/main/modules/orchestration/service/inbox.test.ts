import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openStorage } from '../../../infrastructure/database/storage'
import { createInboxRepository } from '../repository/inboxRepository'
import { createOrchestration, registerInbox } from './orchestrationService'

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
