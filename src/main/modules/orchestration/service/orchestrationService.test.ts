import { expect, it, vi } from 'vitest'
import { createOrchestration } from './orchestrationService'
import { DatabaseSync } from 'node:sqlite'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRuns } from '../../execution/service/executionService'
import { createDecisionStore } from '../../decision/service/decisionService'
import { createRun } from '../../execution/domain/run'

const task = (id: string, ...dependsOn: string[]) => ({ id, dependsOn, prompt: '같은 문장' })
const context = { project: 'p', sessionId: 's', messageId: 'original' }
const plan = { ...context, tasks: [task('a'), task('b')] }
const ports = () => ({ relay: vi.fn(async () => {}), decide: vi.fn(async () => {}) })

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

it('rejects invalid plans before dispatching even independent roots', () => {
  const execute = vi.fn(async () => {})
  const service = createOrchestration({ ...ports(), execute })
  for (const tasks of [
    [task('a', 'missing')], [task('a'), task('a')], [task(' ')],
    [task('a', 'a')], [task('a'), task('b', 'a', 'a')],
    [task('root'), task('a', 'b'), task('b', 'a')]
  ]) expect(() => service.enqueue({ ...context, tasks })).toThrow()
  expect(execute).not.toHaveBeenCalled()
  expect(() => createOrchestration({ ...ports(), execute }, 0)).toThrow()
})

it('keeps FIFO per project and snapshots original IDs for equal prompts', async () => {
  const hold = gate()
  const started: string[] = []
  const service = createOrchestration({ ...ports(), async execute({ messageId }) {
    started.push(messageId)
    if (messageId === 'original') await hold.wait
  } })
  const first = service.enqueue(plan)
  const next = { ...plan, messageId: 'next' }
  const second = service.enqueue(next)
  next.messageId = 'changed'
  await service.enqueue({ ...plan, project: 'other', messageId: 'other' })
  expect(started).toEqual(['original', 'original', 'other', 'other'])
  hold.release()
  await Promise.all([first, second])
  expect(started.slice(4)).toEqual(['next', 'next'])
})

it('defaults to three slots and rechecks every join parent on completion', async () => {
  const slow = gate()
  const fast = gate()
  const fourth = gate()
  const started: string[] = []
  const service = createOrchestration({ ...ports(), async execute({ task }) {
    started.push(task.id)
    if (task.id === 'd') fourth.release()
    await (task.id === 'a' ? fast : slow).wait
  } })
  const done = service.enqueue({ ...context, tasks: [
    task('join', 'a', 'b'), task('a'), task('b'), task('c'), task('d')
  ] })
  await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'c']))
  fast.release()
  await fourth.wait
  expect(started).toEqual(['a', 'b', 'c', 'd'])
  slow.release()
  expect((await done).get('join')).toBe('completed')
})

it('honors one slot and blocks only failed descendants', async () => {
  let busy = false
  const service = createOrchestration({ ...ports(), async execute({ task }) {
    if (busy) throw new Error('overlap')
    busy = true
    await Promise.resolve()
    busy = false
    if (task.id === 'a') throw new Error('failure')
  } }, 1)
  const results = await service.enqueue({ ...context, tasks: [
    task('a'), task('b'), task('join', 'a', 'b'), task('end', 'join')
  ] })
  expect(Object.fromEntries(results)).toEqual({ a: 'failed', b: 'completed', join: 'blocked', end: 'blocked' })
})

it('relays both directions through main and routes decisions separately', async () => {
  const main = ports()
  const service = createOrchestration({ ...main, async execute({ task }, send) {
    if (task.id === 'a') {
      await send({ kind: 'request', to: 'b', text: '?' })
      await send({ kind: 'decision', text: 'choose' })
      await send({ kind: 'request', to: 'unknown', text: '?' })
    } else await send({ kind: 'response', to: 'a', text: 'ok' })
  } })
  expect((await service.enqueue(plan)).get('a')).toBe('failed')
  expect(main.relay.mock.calls).toEqual([
    [{ ...context, from: 'a', kind: 'request', to: 'b', text: '?' }],
    [{ ...context, from: 'b', kind: 'response', to: 'a', text: 'ok' }]
  ])
  expect(main.decide).toHaveBeenCalledWith({ ...context, from: 'a', kind: 'decision', text: 'choose' })
})


it('keeps independent roots and routes each decision ID through the store', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY);
      INSERT INTO projects VALUES ('p');
      CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT);
      INSERT INTO sessions VALUES ('s','p')`)
    const list = () => [{ id:'m', provider:'openai' as const, mode:'api' as const }]
    const store = createDecisionStore(db, list)
    const repo = createExecutionRepository(db)
    const roots = ['original','independent']
    for (const id of roots) repo.save({ ...createRun('m','같은 문장'), id, sessionId:'s',
      project:'p', response:'answer', status:'completed' })
    const runs = createRuns(repo, {list, run:vi.fn()}, () => {},
      {get:vi.fn(() => ({id:'s',project:'p'}))}, {resolve:vi.fn()}, store)
    const ids: string[] = []
    const main = runs.coordinate({
      async execute({task}, send) {
        if (task.id === 'a') await send({kind:'decision', text:'선택 요청'})
      },
      async decide(message) { ids.push(message.decisionId!) },
      relay:vi.fn()
    })
    for (const messageId of roots) {
      const result = await main.enqueue({...plan, messageId})
      expect([...result.values()]).toEqual(['completed','completed'])
      expect(repo.list().filter(run => run.messageId === messageId)).toHaveLength(2)
    }
    expect(store.list('s').map(row => row.id).sort()).toEqual(ids.sort())
    expect(ids).toHaveLength(2)
    expect(db.prepare('SELECT count(*) AS n FROM messages').get()?.n).toBe(2)
    expect((await main.enqueue({...plan, project:'other'})).get('a')).toBe('failed')
    expect(repo.list()).toHaveLength(6)
  } finally { db.close() }
})
