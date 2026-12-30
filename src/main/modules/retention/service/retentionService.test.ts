import type { Registration, Status } from '../../execution/dto/run'
import { registerRetentionController } from '../controller/retentionController'
import { createBudget } from '../../budget/service/budgetService'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openStorage } from '../../../infrastructure/database/storage'
import { createProjectRepository } from '../../project/repository/projectRepository'
import { createProjects } from '../../project/service/projectService'
import { createConversationRepository } from '../../conversation/repository/conversationRepository'
import { createSessions } from '../../conversation/service/conversationService'
import { createAgentRepository } from '../../agent/repository/agentRepository'
import { createModelRepository } from '../../model/repository/modelRepository'
import { createBudgetRepository } from '../../budget/repository/budgetRepository'
import { createContextRepository } from '../../context/repository/contextRepository'
import { createDecisionRepository } from '../../decision/repository/decisionRepository'
import { createExecutionRepository } from '../../execution/repository/executionRepository'
import { createMetricsRepository } from '../../metrics/repository/metricsRepository'
import { createReviewRepository } from '../../orchestration/repository/reviewRepository'
import { createReworks } from '../../orchestration/repository/reworkRepository'
import { createInboxRepository } from '../../orchestration/repository/inboxRepository'
import { createRetention } from './retentionService'

let directory: string
let db: ReturnType<typeof openStorage>
function initialize() {
  db = openStorage(directory)
  const projects = createProjects(createProjectRepository(db))
  createSessions(createConversationRepository(db), projects)
  createAgentRepository(db)
  createModelRepository(db)
  createBudgetRepository(db)
  createContextRepository(db)
  createDecisionRepository(db)
  createExecutionRepository(db)
  createReviewRepository(db)
  createReworks(db)
  createInboxRepository(db)
  return createMetricsRepository(db)
}

function snapshot() {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
  return Object.fromEntries(tables.map(({ name }) => [String(name),
    db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]))
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'retention-'))
  writeFileSync(join(directory, 'source'), 'untouched')
  initialize()
  db.exec(`INSERT INTO app_state VALUES('lastProjectId','A');
    INSERT INTO budget_limits VALUES('global','{"project":null}');
    INSERT INTO budget_events VALUES('{"project":null}','[1,80]');`)
  for (const p of ['A', 'B']) {
    db.exec(`INSERT INTO projects VALUES('${p}','main${p}','queue${p}');
      INSERT INTO sessions VALUES('${p}','${p}');
      INSERT INTO project_verification VALUES('${p}','{}');
      INSERT INTO review_consent VALUES('${p}','{}');
      INSERT INTO session_context VALUES('${p}','conversation','${p}',20,1);
      INSERT INTO agents VALUES('${p}','main','m','low');
      INSERT INTO session_provider_grants VALUES('${p}','codex');
      INSERT INTO model_selections VALUES(NULL,'${p}','${p}','m','model','codex',1);
      INSERT INTO worker_inbox VALUES(NULL,'${p}','${p}','${p}','worker','completed','report',1);
      INSERT INTO decision_settings VALUES('${p}','{}');
      INSERT INTO decisions VALUES('${p}','${p}','${p}','execution','approved','title','reason',NULL,1);
      INSERT INTO decision_continuations VALUES('${p}','fp',1);
      INSERT INTO decision_ai_owners VALUES('${p}','owner${p}');
      INSERT INTO decisions VALUES('code${p}','${p}','code${p}','execution','approved','title','reason',NULL,1);
      INSERT INTO decision_continuations VALUES('code${p}','fp',1);
      INSERT INTO decision_coding_owners VALUES('code${p}','{"project":"${p}"}','digest');
      INSERT INTO budget_limits VALUES('${p}','{"project":"${p}"}');
      INSERT INTO budget_events VALUES('{"project":"${p}"}','[1,80]');
      INSERT INTO budget_events VALUES('{"project":null}','[["${p}","id"],80]');
      INSERT INTO budget_events VALUES('{"project":null}','["unknown",1,"${p}","id","cli","call"]');
      INSERT INTO messages VALUES('${p}','${p}','${p}','prompt','response');
      INSERT INTO runs VALUES('${p}','{"id":"${p}","project":"${p}","sessionId":"${p}","messageId":"${p}","status":"completed"}');
      INSERT INTO call_usage VALUES('${p}','${p}','${p}','m','codex',1,42,'cli',NULL,NULL);
      INSERT INTO call_details VALUES('${p}','${p}','${p}','original',12,'success');
      INSERT INTO trend_receipts VALUES('${p}');
      INSERT INTO trend_targets VALUES('${p}','unused');
      INSERT INTO budget_corrections VALUES('${p}','tokens',42);`)
    db.prepare('INSERT INTO project_workspaces VALUES(?,?,?)').run(p, directory, p)
  }
})

afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

it.each(['metrics', 'all'] as const)('reopens and deletes only A with scope %s', scope => {
  db.exec("INSERT INTO pending_reviews VALUES('id','B','root','path','base')")
  const before = snapshot()
  db.close()
  const metrics = initialize()
  expect(snapshot()).toEqual(before)
  const period = { project: 'A', from: 0, to: 2 }
  const calls = metrics.period(period)
  expect(calls).toMatchObject([{ tokens: 42, responseMs: 12 }])
  createRetention(db).remove({ project: 'A', sessionId: 'A', scope })
  db.close()
  const reopened = initialize()
  expect(reopened.period(period)).toEqual([])
  expect(reopened.period({...period,archiveId:'mainA'})).toEqual(scope === 'metrics' ? calls : [])
  const after = snapshot()
  for (const [table, rows] of Object.entries(before)) {
    if (table === 'metric_archives') {
      expect(after[table]).toEqual(scope === 'metrics' ? [{call_id:'A',archive_id:'mainA',legacy:0}] : [])
      continue
    }
    const keep = scope === 'metrics' && ['call_usage','call_details','trend_receipts','budget_corrections'].includes(table)
    const expected = keep ? rows : rows.filter(row => !Object.values(row).some(value =>
      value === 'A' || value === 'codeA' || (typeof value === 'string' && value.includes('"A"'))))
    expect(after[table], table).toEqual(expected)
  }
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect(readFileSync(join(directory, 'source'), 'utf8')).toBe('untouched')
})

it.each([
  "INSERT INTO pending_reviews VALUES('id','A','root','path','base')",
  "UPDATE runs SET snapshot=json_set(snapshot,'$.status','running') WHERE id='A'",
  "UPDATE runs SET snapshot=json_set(snapshot,'$.status','queued') WHERE id='A'",
  "UPDATE decisions SET status='waiting' WHERE id='A'",
  "UPDATE decision_continuations SET claimed=0 WHERE requestId='A'",
  "CREATE TRIGGER fault BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'secret-token'); END"
])('preserves all records on guard or failure %s', sql => {
  db.exec(sql)
  const before = snapshot()
  expect(() => createRetention(db).remove({ project: 'A', sessionId: 'A', scope: 'all' })).toThrow(/^((?!secret-token).)*$/)
  expect(db.isTransaction).toBe(false)
  expect(snapshot()).toEqual(before)
})

it('rejects unsafe inputs', () => {
  const before = snapshot()
  const service = createRetention(db)
  for (const project of ['내 프로젝트', ' A', '', 'missing'])
    expect(() => service.remove({ project, sessionId: 'A', scope: 'all' })).toThrow()
  // @ts-expect-error Untrusted caller supplied an unsupported scope.
  expect(() => service.remove({ project: 'A', sessionId: 'A', scope: 'other' })).toThrow()
  expect(snapshot()).toEqual(before)
})

it.each(['all', 'metrics'] as const)('cleans only owned budget references on %s deletion', scope => {
  // Replace the legacy stub settings with records emitted by the budget service.
  db.exec('DELETE FROM budget_limits; DELETE FROM budget_events')
  const metrics = createMetricsRepository(db)
  const budget = createBudget(db, metrics, () => {})
  const limit = { project: null, amount: 40, unit: 'tokens', enabled: true } as const
  for (const period of ['day', 'month', 'task'] as const) budget.save({ ...limit, period })
  db.exec(`INSERT INTO runs VALUES('shared','{"id":"shared","project":"A","messageId":"shared","status":"completed"}');
    INSERT INTO runs VALUES('foreign','{"id":"foreign","project":"B","messageId":"shared","status":"completed"}')`)
  for (const runId of ['A', 'B', 'shared', 'missing']) budget.save({ ...limit, period: 'task', runId })
  for (const project of ['A', 'B']) {
    metrics.insert({ project, runId: project, callId: 'call' + project, modelId: 'm', provider: 'openai',
      mode: 'cli', tokens: null, subscriptionUnits: null, createdAt: 2 })
  }
  budget.check('B', 'B', 'cli', 3)
  const events = () => db.prepare('SELECT setting, event FROM budget_events ORDER BY setting,event').all()
  const before = events()
  const referencesA = (row: typeof before[number]) => JSON.parse(String(row.event))[5] === 'callA'
  expect(before.filter(referencesA).map(row => JSON.parse(String(row.setting)).period).sort()).toEqual(['day', 'month'])
  metrics.insert({ project: 'A', runId: 'A', callId: 'corrected', modelId: 'm', provider: 'openai',
    mode: 'cli', tokens: null, subscriptionUnits: null, createdAt: 2 })
  budget.correct('corrected', 'tokens', 7)
  budget.check('A', 'A', 'cli', 3)
  expect(events().some(row => JSON.parse(String(row.setting)).runId === 'A')).toBe(true)
  const retainedLimits = budget.list().filter(row => row.runId !== 'A')
  expect(retainedLimits).toHaveLength(6)
  const original = snapshot()
  db.exec("CREATE TRIGGER abortDelete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'rollback'); END")
  expect(() => createRetention(db).remove({ project: 'A', sessionId: 'A', scope })).toThrow()
  expect(snapshot()).toEqual(original)
  db.exec('DROP TRIGGER abortDelete')
  createRetention(db).remove({ project: 'A', sessionId: 'A', scope })
  db.close()
  const reopened = initialize()
  const restored = createBudget(db, reopened, () => {})
  expect(restored.list()).toEqual(retainedLimits)
  expect(events()).toEqual(scope === 'all' ? before.filter(row => !referencesA(row)) : before)
  const notifications: unknown[] = []
  createBudget(db, reopened, event => notifications.push(event)).check('B', 'B', 'cli', 3)
  expect(notifications).toEqual([])
  expect(reopened.list().some(row => row.callId === 'callA')).toBe(scope === 'metrics')
  expect(db.prepare("SELECT value FROM budget_corrections WHERE callId='corrected'").get()?.value)
    .toBe(scope === 'metrics' ? 7 : undefined)
})

it.each([false, true])('rejects replay against a replacement project (reopen=%s)', reopen => {
  function bind() {
    let request!: (...args: unknown[]) => unknown
    registerRetentionController((_, handler) => { request = handler as typeof request }, createRetention(db))
    return request
  }
  const create = () => createSessions(createConversationRepository(db),
    createProjects(createProjectRepository(db))).create('C')
  const before = snapshot()
  const original = { project: 'C', sessionId: create().id, scope: 'all' }
  let request = bind()
  request(original)
  expect(snapshot()).toEqual(before)
  const replacement = create()
  expect(replacement.id).not.toBe(original.sessionId)
  if (reopen) {
    db.close()
    initialize()
    request = bind()
  }
  const intact = snapshot()
  for (const stale of [original, { ...original, sessionId: 'B' }, { project: 'C', scope: 'all' }]) {
    expect(() => request(stale)).toThrow()
    expect(snapshot()).toEqual(intact)
  }
  request({ ...original, sessionId: replacement.id })
  expect(snapshot()).toEqual(before)
})

function turn(id: string, task: string, status: Registration['status'], project = 'A', runStatus: Status = 'completed') {
  createExecutionRepository(db).save({
    id, project, sessionId: project, modelId: 'm', prompt: 'same name', response: '', createdAt: 1,
    status: runStatus, steps: [], registration: { id: task, sourceId: id, prompt: 'same name', status }
  })
}

it.each(['metrics', 'all'] as const)('uses insertion order across restart and rollback (%s)', scope => {
  turn('z', 'z', 'waiting')
  turn('y', 'z', 'running')
  turn('x', 'z', 'review')
  turn('a', 'z', scope === 'metrics' ? 'completed' : 'held')
  turn('foreign', 'z', 'waiting', 'B')
  const before = snapshot()
  db.close()
  initialize()
  const remove = () => createRetention(db).remove({ project: 'A', sessionId: 'A', scope })
  db.exec("CREATE TRIGGER fault BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'fault'); END")
  expect(remove).toThrow('프로젝트 기록을 삭제하지 못했습니다.')
  expect(snapshot()).toEqual(before)
  db.exec('DROP TRIGGER fault')
  remove()
  db.close()
  initialize()
  expect(createExecutionRepository(db).list().map(row => row.id)).toEqual(['foreign', 'B'])
  expect(db.prepare("SELECT count(*) AS n FROM call_usage WHERE project='A'").get()?.n)
    .toBe(scope === 'metrics' ? 1 : 0)
  expect(readFileSync(join(directory, 'source'), 'utf8')).toBe('untouched')
})

it.each(['waiting','queued','running','review','replanning'] as const)('protects latest %s across projects and IDs', status => {
  turn('first', 'first', 'held')
  turn('second', 'first', status)
  turn('other', 'other', 'completed')
  turn('foreign', 'first', 'completed', 'B')
  turn('failed', 'first', 'completed', 'A', 'failed')
  const before = snapshot()
  expect(() => createRetention(db).remove({ project: 'A', sessionId: 'A', scope: 'all' })).toThrow('진행 중')
  expect(snapshot()).toEqual(before)
})

it('does not coalesce legacy registrations without an identity', () => {
  turn('legacy', '', 'waiting')
  turn('new', '', 'completed')
  expect(() => createRetention(db).remove({ project: 'A', sessionId: 'A', scope: 'all' })).toThrow('진행 중')
})

it.each(['sourceId', 'id'])('keeps active work when a later turn lacks registration.%s', field => {
  turn('original', 'original', 'running')
  turn('later', 'original', 'held')
  db.prepare("UPDATE runs SET snapshot=json_remove(snapshot, ?) WHERE id='later'").run('$.registration.' + field)
  expect(() => createRetention(db).remove({ project: 'A', sessionId: 'A', scope: 'metrics' })).toThrow('진행 중')
})

it('keeps two retained generations out of a replacement and its full deletion', () => {
  db.exec('DELETE FROM budget_limits')
  const query = {project:'A',from:0,to:10}
  for (const [sessionId,scope] of [['A','metrics'],['second','metrics'],['third','all']] as const) {
    const metrics = createMetricsRepository(db)
    if (sessionId !== 'A') {
      db.prepare("INSERT INTO projects VALUES('A',?,?)").run(sessionId,sessionId+'queue')
      db.prepare("INSERT INTO sessions VALUES(?,'A')").run(sessionId)
      expect(metrics.period(query)).toEqual([])
      const budget = createBudget(db,metrics)
      for (const project of [null,'A']) budget.save({project,period:'day',unit:'tokens',amount:1,enabled:true})
      expect(budget.summary('A','next',3).find(x=>x.limit.project==='A')?.used).toBe(0)
      metrics.insert({callId:sessionId,project:'A',runId:'A',modelId:'m',provider:'openai',
        createdAt:2,tokens:7,mode:'cli',subscriptionUnits:null})
      expect(metrics.missing(query)).toEqual([sessionId])
    }
    createRetention(db).remove({project:'A',sessionId,scope})
    db.close()
    initialize()
  }
  const metrics = createMetricsRepository(db)
  expect(metrics.archives().map(x=>x.id)).toEqual(['mainA','second'])
  expect(metrics.period({...query,archiveId:'mainA'})).toMatchObject([{tokens:42}])
  expect(metrics.period({...query,archiveId:'second'})).toMatchObject([{tokens:7}])
  expect(createBudget(db,metrics).summary('B','next',3)[0].used).toBe(91)
  expect(metrics.missing(query)).toEqual([])
})

it('preserves untraceable legacy calls individually without adopting or deleting them', () => {
  db.exec(`DROP TABLE metric_archives;
    INSERT INTO call_usage SELECT 'lost1',project,'unknown',model_id,provider,created_at,tokens,mode,NULL,NULL FROM call_usage WHERE project='A';
    INSERT INTO call_usage SELECT 'lost2','deleted','unknown',model_id,provider,created_at,tokens,mode,NULL,NULL FROM call_usage WHERE call_id='A'`)
  db.close()
  const metrics = initialize()
  const archives = metrics.archives()
  expect(archives).toHaveLength(2)
  expect(archives.every(x=>x.legacy)).toBe(true)
  expect(metrics.period({project:'A',from:0,to:2})).toMatchObject([{callId:'A'}])
  createRetention(db).remove({project:'A',sessionId:'A',scope:'all'})
  db.close()
  expect(initialize().archives()).toEqual(archives)
})

it.each(['metrics','all'] as const)('requires the original home session to delete its project (%s)',scope=>{
  const project='내 프로젝트'
  const projects=createProjects(createProjectRepository(db))
  const original=projects.ensure(project)
  createConversationRepository(db).insert('home',project)
  db.prepare("INSERT INTO project_verification VALUES(?, '{}')").run(project)
  db.close()
  initialize()
  const remove=()=>createRetention(db).remove({project,sessionId:'home',scope})
  expect(createProjectRepository(db).find(project)).toEqual(original)
  expect(createProjectRepository(db).verification(project)).toBe('{}')
  remove()
  db.close()
  initialize()
  expect(createConversationRepository(db).find('home')).toBeUndefined()
  const next=createSessions(createConversationRepository(db),createProjects(createProjectRepository(db))).create(project)
  expect(next.id).not.toBe('home')
  expect(()=>remove()).toThrow()
  expect(createConversationRepository(db).find(next.id)).toEqual(next)
  expect(createProjectRepository(db).verification(project)).toBeUndefined()
})
