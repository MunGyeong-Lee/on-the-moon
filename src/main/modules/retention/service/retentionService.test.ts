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
  createRetention(db).remove({ project: 'A', scope })
  db.close()
  expect(initialize().period(period)).toEqual(scope === 'metrics' ? calls : [])
  const after = snapshot()
  for (const [table, rows] of Object.entries(before)) {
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
  expect(() => createRetention(db).remove({ project: 'A', scope: 'all' })).toThrow(/^((?!secret-token).)*$/)
  expect(db.isTransaction).toBe(false)
  expect(snapshot()).toEqual(before)
})

it('rejects unsafe inputs', () => {
  const before = snapshot()
  const service = createRetention(db)
  for (const project of ['내 프로젝트', ' A', '', 'missing'])
    expect(() => service.remove({ project, scope: 'all' })).toThrow()
  // @ts-expect-error Untrusted caller supplied an unsupported scope.
  expect(() => service.remove({ project: 'A', scope: 'other' })).toThrow()
  expect(snapshot()).toEqual(before)
})
