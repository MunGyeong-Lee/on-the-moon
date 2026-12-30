import type { DatabaseSync } from 'node:sqlite'

const sessions = 'SELECT id FROM sessions WHERE project=?'
const decisions = `SELECT id FROM decisions WHERE sessionId IN (${sessions})`
const calls = 'SELECT call_id FROM call_usage WHERE project=? AND call_id NOT IN (SELECT call_id FROM metric_archives)'
const runProject = "json_extract(snapshot,'$.project')"

export function createRetentionRepository(db: DatabaseSync) {
  function transaction(action: () => void) {
    db.exec('BEGIN IMMEDIATE')
    try {
      action()
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function hasActiveWork(project: string) {
    // Match executionService.registrations: the last completed turn wins, even for equal timestamps.
    const resolved = new Set<string>()
    const rows = db.prepare(`SELECT id, json_extract(snapshot,'$.id') AS runId, json_extract(snapshot,'$.status') AS runStatus,
      json_extract(snapshot,'$.registration.id') AS task,
      json_extract(snapshot,'$.registration.status') AS status,
      json_extract(snapshot,'$.registration.sourceId') AS source
      FROM runs WHERE ${runProject}=? ORDER BY rowid DESC`)
    for (const { id, runId, runStatus, task, status, source } of rows.iterate(project)) {
      if (runStatus !== 'completed' && runStatus !== 'cancelled' && runStatus !== 'failed') return true
      const identified = runStatus === 'completed' && typeof task === 'string' && task.trim().length > 0 &&
        source === id && runId === id
      if (status === 'completed' || status === 'held') {
        if (identified) resolved.add(task)
      } else if (status !== null && (!identified || !resolved.has(task))) return true
    }
    return false
  }

  function blocker(project: string, sessionId: string) {
    if (!db.prepare('SELECT 1 FROM projects p JOIN sessions s ON s.project=p.name WHERE p.name=? AND s.id=?').get(project, sessionId))
      return '프로젝트가 없습니다.'
    if (db.prepare('SELECT 1 FROM pending_reviews WHERE project=?').get(project))
      return '격리 변경을 먼저 반영하거나 폐기하세요.'
    if (hasActiveWork(project)) return '진행 중인 작업을 먼저 종료하세요.'
    if (db.prepare(`SELECT 1 FROM decisions d LEFT JOIN decision_continuations c ON c.requestId=d.id
        WHERE d.sessionId IN (${sessions}) AND (d.status='waiting' OR
          (d.status IN ('approved','automatic') AND c.claimed=0))`).get(project))
      return '대기 중인 결정이나 미사용 승인을 먼저 처리하세요.'
  }

  function clearMetrics(project: string) {
    // The project checking an app-wide limit may differ from the owner of the call.
    db.prepare(`DELETE FROM budget_events
      WHERE json_extract(event,'$[0]')='unknown' AND json_array_length(event)=6
        AND json_extract(event,'$[5]') IN (${calls})`).run(project)
    for (const table of ['trend_receipts', 'call_details'])
      db.prepare(`DELETE FROM ${table} WHERE call_id IN (${calls})`).run(project)
    db.prepare(`DELETE FROM budget_corrections WHERE callId IN (${calls})`).run(project)
    db.prepare(`DELETE FROM call_usage WHERE call_id IN (${calls})`).run(project)
  }

  function clearProject(project: string) {
    // Full deletion has already removed live calls. Keep prior generations immutable.
    db.prepare(`INSERT INTO metric_archives
      SELECT call_id, mainId, 0 FROM projects JOIN call_usage ON name=project
      WHERE name=? AND call_id NOT IN (SELECT call_id FROM metric_archives)`).run(project)
    for (const table of ['decision_ai_owners', 'decision_coding_owners', 'decision_continuations'])
      db.prepare(`DELETE FROM ${table} WHERE requestId IN (${decisions})`).run(project)
    db.prepare(`DELETE FROM decisions WHERE sessionId IN (${sessions})`).run(project)
    db.prepare(`DELETE FROM session_provider_grants WHERE session_id IN (${sessions})`).run(project)
    // Only an original run proves ownership. Keep unbound or conflicting task IDs.
    const ownedTask = `json_type(setting,'$.project')='null'
      AND json_extract(setting,'$.period')='task'
      AND json_extract(setting,'$.runId') IN (
        SELECT id FROM runs WHERE ${runProject}=$project
          AND coalesce(json_extract(snapshot,'$.messageId'),id)=id
        EXCEPT SELECT json_extract(snapshot,'$.messageId') FROM runs WHERE ${runProject} IS NOT $project
        EXCEPT SELECT messageId FROM messages WHERE project IS NOT $project
        EXCEPT SELECT run_id FROM call_usage WHERE project<>$project
        EXCEPT SELECT request_id FROM call_details WHERE project<>$project
      )`
    for (const table of ['budget_limits', 'budget_events'])
      db.prepare(`DELETE FROM ${table} WHERE ${ownedTask}`).run({ $project: project })
    // Global limits can also emit task and unknown-usage events tied to a project.
    db.prepare(`DELETE FROM budget_events WHERE json_extract(setting,'$.project')=?
      OR json_extract(event,'$[0][0]')=?
      OR (json_extract(event,'$[0]')='unknown' AND json_extract(event,'$[2]')=?)`)
      .run(project, project, project)
    db.prepare("DELETE FROM budget_limits WHERE json_extract(setting,'$.project')=?").run(project)
    db.prepare(`DELETE FROM runs WHERE ${runProject}=?`).run(project)
    for (const table of ['messages', 'worker_inbox', 'model_selections', 'session_context',
      'decision_settings', 'agents', 'trend_targets', 'sessions', 'review_consent',
      'project_verification', 'project_workspaces'])
      db.prepare(`DELETE FROM ${table} WHERE project=?`).run(project)
    db.prepare("DELETE FROM app_state WHERE key='lastProjectId' AND value=?").run(project)
    if (db.prepare('DELETE FROM projects WHERE name=?').run(project).changes !== 1)
      throw new Error('프로젝트 삭제 실패')
  }

  return { transaction, blocker, clearMetrics, clearProject }
}
