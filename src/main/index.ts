import { registerRetentionController } from './modules/retention/controller/retentionController'
import { createRetention } from './modules/retention/service/retentionService'
import { registerMetricsController } from './modules/metrics/controller/metricsController'
import { stopCliCalls } from './infrastructure/llm/cli'
import { createCodingService } from './modules/orchestration/service/codingService'
import { createReviewRepository } from './modules/orchestration/repository/reviewRepository'
import { app, BrowserWindow, dialog, session, net } from 'electron'
import { join } from 'node:path'
import { createAppState, openStorage } from './infrastructure/database/storage'
import { createHandle, registerStorage } from './common/ipc'
import { createProjectRepository } from './modules/project/repository/projectRepository'
import { registerContextController } from './modules/context/controller/contextController'
import { createContextService } from './modules/context/service/contextService'
import { registerProjectController } from './modules/project/controller/projectController'
import { createProjects } from './modules/project/service/projectService'
import { createConversationRepository } from './modules/conversation/repository/conversationRepository'
import { createSessions } from './modules/conversation/service/conversationService'
import { registerConversationController } from './modules/conversation/controller/conversationController'
import { createAgentRepository } from './modules/agent/repository/agentRepository'
import { createAgents } from './modules/agent/service/agentService'
import { registerAgentController } from './modules/agent/controller/agentController'
import { createModelRepository } from './modules/model/repository/modelRepository'
import { createProviders } from './modules/model/service/modelService'
import { registerModelController } from './modules/model/controller/modelController'
import { createExecutionRepository } from './modules/execution/repository/executionRepository'
import { createInboxRepository } from './modules/orchestration/repository/inboxRepository'
import { registerInbox } from './modules/orchestration/service/orchestrationService'
import { createRuns } from './modules/execution/service/executionService'
import { createBudget } from './modules/budget/service/budgetService'
import { registerBudgetController } from './modules/budget/controller/budgetController'
import { createMetrics } from './modules/metrics/service/metricsService'
import { createMetricsRepository } from './modules/metrics/repository/metricsRepository'
import { registerExecutionController } from './modules/execution/controller/executionController'
import { createReworks } from './modules/orchestration/repository/reworkRepository'
import { createInspection } from './modules/orchestration/service/codingReview'
import { registerOrchestrationController } from './modules/orchestration/controller/orchestrationController'

import { createDecisionStore } from './modules/decision/service/decisionService'
import { registerDecisionController } from './modules/decision/controller/decisionController'

app.setName('On The Moon')
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('window-all-closed', () => app.quit())
  app.whenReady().then(async () => {
    const db = openStorage(app.getPath('userData'))
    const projects = createProjects(createProjectRepository(db))
    const sessions = createSessions(createConversationRepository(db), projects)
    // Resolve the queue lazily because execution also needs the model service.
    function ensureIdle(id: string): void {
      runs.ensureIdle(id)
    }
    const providers = createProviders(createModelRepository(db), ensureIdle)
    const agents = createAgents(createAgentRepository(db), projects, providers.list)
    const win = new BrowserWindow({
      width: 1440, height: 920, minWidth: 1080, minHeight: 680,
      backgroundColor: '#141522', show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true, contextIsolation: true, nodeIntegration: false
      }
    })
    app.on('second-instance', () => {
      if (win.isMinimized()) win.restore()
      win.show()
    })
    session.defaultSession.setPermissionRequestHandler((_web, _permission, cb) => cb(false))
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    const changed = () => {
      if (!win.isDestroyed()) win.webContents.send('moon:changed')
    }
    const decisions = createDecisionStore(db, providers.list, changed)
    const metrics = createMetrics(createMetricsRepository(db))
    function taskUsage(): ReturnType<typeof metrics.list> {
      const tasks = new Map(runs.list().map(run => [run.id, run]))
      return metrics.list().map(call => {
        const run = tasks.get(call.runId)
        return run?.project === call.project && run.messageId
          ? { ...call, runId: run.messageId } : call
      })
    }
    const budget = createBudget(db, { list: taskUsage }, alert => {
      if (!win.isDestroyed()) win.webContents.send('budget:alert', alert)
    })
    const unregisterInbox = registerInbox(createInboxRepository(db), id => {
      if (!win.isDestroyed()) win.webContents.send('orchestration:report', id)
    })
    const context = createContextService(db)
    const repository = createReviewRepository(db)
    const reworks = createReworks(db)
    const runs = createRuns(createExecutionRepository(db), providers, changed, sessions, agents, decisions, metrics, budget, {
      reworks, repository,
      directory: join(app.getPath('userData'), 'isolated-work'),
      workspace: project => projects.resolveWorkspace(project, '.')
    }, true, context)
    const shutdown = new AbortController()
    const edit = createCodingService(runs, projects, providers.list, budget, metrics, decisions, shutdown.signal, providers.run, undefined, undefined,
      { settings:projects.getVerification, storageRoot:join(app.getPath('userData'), 'isolated-work') }, () => net.isOnline())
    const inspection = createInspection(runs,projects,providers,decisions,budget,metrics,shutdown.signal,reworks)
    runs.connectTasks(edit.dispatch)
    let drained = false
    app.on('before-quit', event => {
      if (drained) return
      event.preventDefault()
      if (shutdown.signal.aborted) return
      shutdown.abort()
      metrics.stopTrends()
      const cliStopped = stopCliCalls()
      unregisterInbox()
      try { runs.close() } catch {
        dialog.showErrorBox('종료 중 저장 실패', '일부 실행의 중단 상태를 저장하지 못했습니다.')
      }
      void Promise.allSettled([inspection.drain(), edit.drain(), cliStopped]).then(() => {
        try { db.close() } catch {
          dialog.showErrorBox('종료 중 오류', '데이터베이스를 정상적으로 닫지 못했습니다.')
        }
        drained = true
        app.quit()
      })
    })
    const handle = createHandle(win)
    registerMetricsController(handle, metrics, async (project,url) => {
      const result = await dialog.showMessageBox(win, {
        type:'question', buttons:['취소','확인 후 저장'], cancelId:0, defaultId:0,
        message:'이 로컬 VictoriaMetrics 주소에 연결할까요?',
        detail:[url, project, '선택 기간의 호출 시각, 토큰 수와 가명 식별자만 전송합니다.'].join('\n')
      })
      return result.response===1 && !shutdown.signal.aborted
    })
    const retention = createRetention(db)
    registerRetentionController(handle, {
      remove(input) {
        if (shutdown.signal.aborted || metrics.trendBusy(input.project)) throw new Error('처리 중')
        retention.remove(input)
      }
    })
    registerProjectController(handle, projects)
    registerStorage(handle, createAppState(db))
    registerConversationController(handle, sessions, changed)
    registerAgentController(handle, agents, changed)
    registerModelController(handle, providers, changed)
    registerDecisionController(handle, decisions, changed)
    registerExecutionController(handle, runs)
    registerContextController(handle, context, sessions, runs)
    registerOrchestrationController(handle, runs, edit, inspection.request)
    function originalTask(project: string | null, id: string) {
      if (!id) return id
      const run = runs.list().find(candidate => candidate.id === id)
      if (run && project !== null && run.project !== project) throw new Error('다른 프로젝트의 작업입니다.')
      return run?.messageId ?? id
    }
    registerBudgetController(handle, {
      ...budget,
      save: limit => budget.save(limit.runId
        ? { ...limit, runId: originalTask(limit.project, limit.runId) } : limit),
      summary: (project, id, now) => budget.summary(project, originalTask(project, id), now)
    }, runs.resumeBudget, changed)
    win.once('ready-to-show', () => win.show())
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
      await win.loadURL(process.env.ELECTRON_RENDERER_URL)
    } else await win.loadFile(join(__dirname, '../renderer/index.html'))
  }).catch(() => {
    dialog.showErrorBox('On The Moon 시작 오류', '앱을 시작하지 못했습니다. 로컬 저장소와 설치 상태를 확인하세요.')
    app.exit(1)
  })
}
