import { createReviewRepository } from '../repository/reviewRepository'
import { createLocalTasks } from './orchestrationService'
import { createProjects } from '../../project/service/projectService'
import { createProjectRepository } from '../../project/repository/projectRepository'
import { expect, it, vi } from 'vitest'
import { sequentialWrite, createOrchestration } from './orchestrationService'
import { DatabaseSync } from 'node:sqlite'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createRuns } from '../../execution/service/executionService'
import { createDecisionStore } from '../../decision/service/decisionService'
import { createRun } from '../../execution/domain/run'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, readFileSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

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
    const list = () => [{ id:'m', provider:'openai' as const, mode:'cli' as const }]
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

it('serializes writes across directory aliases even after failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'moon-sequential-'))
  const alias = dir + '-alias'
  symlinkSync(dir, alias)
  try {
    let active = 0
    let peak = 0
    const outcomes = await Promise.allSettled([dir, alias, dir].map((path, index) =>
      sequentialWrite(path, async () => {
        peak = Math.max(peak, ++active)
        await new Promise(resolve => setTimeout(resolve, 10))
        active--
        if (!index) throw new Error('write failed')
      })))
    expect(peak).toBe(1)
    expect(outcomes.map(item => item.status)).toEqual(['rejected','fulfilled','fulfilled'])
  } finally {
    unlinkSync(alias)
    rmdirSync(dir)
  }
})


it('requires approval, serializes non-Git writes and preserves isolated conflicting edits', async () => {
  const db = new DatabaseSync(':memory:')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moon-local-')))
  const paths = new Map<string, string>()
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }
  })
  try {
    db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, project TEXT); INSERT INTO sessions VALUES ('s','p')")
    const repo = createExecutionRepository(db)
    repo.save({ ...createRun('m', 'test'), id: context.messageId, sessionId: 's',
      project: 'p', response: 'answer', status: 'completed' })
    const runs = createRuns(repo, { list: () => [{ id: 'm', provider: 'openai' }], run: vi.fn() },
      () => {}, { get: () => ({ id: 's', project: 'p' }) }, { resolve: vi.fn() })
    const projects = createProjects(createProjectRepository(db))
    projects.ensure('p')
    const resolveWorkspace = vi.spyOn(projects, 'resolveWorkspace')
    const approve = vi.fn(async () => false)
    let active = 0
    let peak = 0
    const main = runs.coordinate({ ...ports(), async execute({ cwd, runId, task }) {
      paths.set(runId!, cwd!)
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
      writeFileSync(join(cwd!, 'line'), task.id + '\n')
      if (cwd !== root && task.id === 'b') throw new Error('after write')
    } }, 3, { projects, approve })
    expect((await main.enqueue(plan)).get('a')).toBe('failed')
    expect(approve).not.toHaveBeenCalled()
    await projects.chooseWorkspace('p', async () => root, async () => true)
    expect((await main.enqueue(plan)).get('a')).toBe('failed')
    expect(paths.size).toBe(0)
    expect(approve).toHaveBeenCalledTimes(2)
    expect(resolveWorkspace).toHaveBeenCalledWith('p', '.')
    approve.mockResolvedValue(true)
    expect([...(await main.enqueue(plan)).values()]).toEqual(['completed', 'completed'])
    expect(peak).toBe(1)
    expect([...paths.values()]).toEqual([root, root])
    paths.clear()
    git('init', '-q')
    expect((await main.enqueue(plan)).get('a')).toBe('failed')
    expect(paths.size).toBe(0)
    writeFileSync(join(root, 'line'), 'original\n')
    git('add', 'line')
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
    expect(Object.fromEntries(await main.enqueue(plan))).toEqual({ a: 'completed', b: 'failed' })
    expect(new Set(paths.values()).size).toBe(2)
    expect([...paths.values()]).not.toContain(root)
    expect(readFileSync(join(root, 'line'), 'utf8')).toBe('original\n')
    const [left, right] = paths.keys()
    expect(await runs.reviewChanges('other', left)).toBeNull()
    expect(await runs.reviewChanges('p', left)).toMatchObject({
      changes: [{ path: 'line', diff: expect.stringContaining('-original') }],
      conflicts: [{ runId: right, path: 'line', lineOverlap: true }]
    })
  } finally {
    db.close()
    for (const path of paths.values()) {
      if (path && path !== root && dirname(path).startsWith(join(realpathSync(tmpdir()), 'moon-task-')))
        rmSync(dirname(path), { recursive: true, force: true })
    }
    rmSync(root, { recursive: true, force: true })
  }
})

it('restores pending work and only applies or discards the reviewed version', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moon-review-db-')))
  const root = join(dir, 'repo')
  const git = (...args:string[]) => execFileSync('git', args, {cwd:dir, env:{
    PATH:process.env.PATH, HOME:dir, GIT_CONFIG_NOSYSTEM:'1'
  }})
  const database = join(dir, 'review.sqlite')
  let db = new DatabaseSync(database)
  const open = () => createLocalTasks({
    repository: createReviewRepository(db), directory:join(dir,'isolated'), workspace:()=>root
  })
  try {
    git('init','-q',root)
    writeFileSync(join(root,'text'),'before')
    git('-C',root,'add','text')
    git('-C',root,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','base')
    writeFileSync(join(root,'unrelated'),'keep')
    const tasks = open()
    let file = ''
    await tasks.execute('p','a',root,async cwd => {
      file = join(cwd,'text')
      writeFileSync(file,'pending')
    })
    await tasks.execute('p','b',root,async cwd => { writeFileSync(join(cwd,'text'),'other') })
    db.close()
    db = new DatabaseSync(database)
    const restored = open()
    const first = (await restored.review('p','a'))!
    expect(first.conflicts).toHaveLength(1)
    await expect(restored.finish('p','a',first.revision,'apply')).rejects.toThrow()
    expect(readFileSync(join(root,'text'),'utf8')).toBe('before')
    expect(readFileSync(file,'utf8')).toBe('pending')
    const second = (await restored.review('p','b'))!
    const hold = gate()
    const inspecting = restored.withInspection('p','a', async () => {
      await hold.wait
      throw new Error('late failure')
    })
    const unexpected = vi.fn()
    try {
      for (const action of ['discard','apply'] as const)
        await expect(restored.finish('p','a',first.revision,action)).rejects.toThrow('검수가 끝난 뒤')
      await expect(restored.withInspection('p','a',unexpected)).rejects.toThrow()
      const finishing = restored.finish('p','b',second.revision,'discard')
      await expect(restored.withInspection('p','b',unexpected)).rejects.toThrow()
      await expect(restored.finish('p','b',second.revision,'discard')).rejects.toThrow()
      await finishing
      expect(unexpected).not.toHaveBeenCalled()
      expect(createReviewRepository(db).all().map(row => row.runId)).toEqual(['a'])
    } finally {
      hold.release()
      await expect(inspecting).rejects.toThrow('late failure')
    }
    const before = (await restored.review('p','a'))!
    writeFileSync(file,'review again')
    await expect(restored.finish('p','a',before.revision,'discard')).rejects.toThrow()
    const latest = (await restored.review('p','a'))!
    await expect(restored.withInspection('p','a',async () =>
      (await restored.review('p','a'))?.revision === latest.revision)).resolves.toBe(true)
    const applying = restored.finish('p','a',latest.revision,'apply')
    await expect(restored.withInspection('p','a',unexpected)).rejects.toThrow()
    await applying
    expect(unexpected).not.toHaveBeenCalled()
    expect(readFileSync(join(root,'text'),'utf8')).toBe('review again')
    expect(readFileSync(join(root,'unrelated'),'utf8')).toBe('keep')
    expect(createReviewRepository(db).all()).toEqual([])
  } finally {
    db.close()
    rmSync(dir,{recursive:true,force:true})
  }
})

it('persists both join edges per submission without linking to a prior run', async () => {
  const db = new DatabaseSync(':memory:')
  const hold = gate()
  try {
    const repo = createExecutionRepository(db)
    repo.save({ ...createRun('m','root'), ...context, id:context.messageId, status:'completed' })
    const list = () => [{ id:'m', provider:'openai' as const, mode:'cli' as const }]
    const runs = createRuns(repo, {list, run:vi.fn()}, () => {},
      {get:vi.fn(() => ({id:'s',project:'p'}))}, {resolve:vi.fn()})
    const started: string[] = []
    const main = runs.coordinate({ ...ports(), async execute({task}) {
      started.push(task.id)
      if (task.id === 'C') await hold.wait
    }})
    const graph = {...context, tasks:[task('A'),task('B','A'),task('C','A'),task('D','B','C')]}
    const first = main.enqueue(graph)
    const next = main.enqueue(graph)
    const read = () => repo.list().reverse().filter(run=>run.id!==context.messageId).map(run=>run.steps[0])
    await vi.waitFor(()=>expect(read().map(step=>step.status)).toEqual(['completed','completed','running']))
    expect(started).toEqual(['A','B','C'])
    hold.release()
    await Promise.all([first,next])
    const steps = read()
    expect(new Set(steps.map(step=>step.id)).size).toBe(8)
    for (const offset of [0,4]) {
      const [a,b,c,d] = steps.slice(offset)
      expect([a,b,c,d].map(step=>step.name)).toEqual(['A','B','C','D'])
      expect([a,b,c,d].map(step=>step.dependsOn)).toEqual([[],[a.id],[a.id],[b.id,c.id]])
      expect(d.startedAt!).toBeGreaterThanOrEqual(Math.max(b.endedAt!,c.endedAt!))
    }
  } finally { hold.release(); db.close() }
})
