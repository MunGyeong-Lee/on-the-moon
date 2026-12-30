import { contextBridge, ipcRenderer } from 'electron'
import type { BudgetAlert, Moon } from '../shared'

const moon: Moon = {
  trendAddress: project => ipcRenderer.invoke('metrics:address', project),
  setTrendAddress: (project, address) => ipcRenderer.invoke('metrics:configure', project, address),
  deleteProject: input => ipcRenderer.invoke('retention:delete', input),
  dashboard: period => ipcRenderer.invoke('metrics:dashboard', period),
  context: {
    get: session => ipcRenderer.invoke('context:get', session),
    setAutoCompress: (session, enabled) => ipcRenderer.invoke('context:setAutoCompress', session, enabled)
  },
  orchestration: {
    resumable: session => ipcRenderer.invoke('orchestration:resumable',session),
    resume: (session,id) => ipcRenderer.invoke('orchestration:resume',session,id),
    pendingReports: project => ipcRenderer.invoke('orchestration:pendingReports', project),
    markProcessed: (project, id) => ipcRenderer.invoke('orchestration:markProcessed', project, id),
    onReport: callback => {
      const listener = (_event: Electron.IpcRendererEvent, id: number) => callback(id)
      ipcRenderer.on('orchestration:report', listener)
      return () => { ipcRenderer.removeListener('orchestration:report', listener) }
    },
    plan: (project, rootId) => ipcRenderer.invoke('orchestration:plan', project, rootId),
    edit: (project, rootId) => ipcRenderer.invoke('orchestration:edit', project, rootId),
    limit: () => ipcRenderer.invoke('orchestration:limit'),
    setLimit: value => ipcRenderer.invoke('orchestration:setLimit', value),
    inspect: (project, runId, revision, expected) => ipcRenderer.invoke('orchestration:inspect', project, runId, revision, expected),
    review: (project, runId) => ipcRenderer.invoke('orchestration:review', project, runId),
    finish: (project, runId, revision, action) =>
      ipcRenderer.invoke('orchestration:finish', project, runId, revision, action)
  },
  workspace: {
    getReviewConsent: project => ipcRenderer.invoke('workspace:getReviewConsent', project),
    confirmReview: (project, selection) => ipcRenderer.invoke('workspace:confirmReview', project, selection),
    getVerification: project => ipcRenderer.invoke('workspace:getVerification', project),
    saveVerification: (project, value) => ipcRenderer.invoke('workspace:saveVerification', project, value),
    get: project => ipcRenderer.invoke('workspace:get', project),
    choose: project => ipcRenderer.invoke('workspace:choose', project)
  },
  budget: {
    correct: (id, unit, value) => ipcRenderer.invoke('budget:correct', id, unit, value),
    list: () => ipcRenderer.invoke('budget:list'),
    save: limit => ipcRenderer.invoke('budget:save', limit),
    summary: (project, runId) => ipcRenderer.invoke('budget:summary', project, runId),
    resume: runId => ipcRenderer.invoke('budget:resume', runId),
    onAlert: cb => {
      const listener = (_event: Electron.IpcRendererEvent, alert: BudgetAlert) => cb(alert)
      ipcRenderer.on('budget:alert', listener)
      return () => { ipcRenderer.removeListener('budget:alert', listener) }
    }
  },
  decisions: {
    settings: project => ipcRenderer.invoke('decisions:settings', project),
    saveSettings: (project, settings) => ipcRenderer.invoke('decisions:saveSettings', project, settings),
    list: sessionId => ipcRenderer.invoke('decisions:list', sessionId),
    explain: (sessionId, id) => ipcRenderer.invoke('decisions:explain', sessionId, id),
    respond: (sessionId, id, answer) => ipcRenderer.invoke('decisions:respond', sessionId, id, answer)
  },
  listModels: () => ipcRenderer.invoke('models:list'),
  saveModel: input => ipcRenderer.invoke('models:save', input),
  removeModel: id => ipcRenderer.invoke('models:remove', id),
  testModel: (id, generate = false) => ipcRenderer.invoke('models:test', id, generate),
  recordSelection: (sessionId, project, modelId) => ipcRenderer.invoke('runs:recordSelection', sessionId, project, modelId),
  listSelections: (sessionId, project) => ipcRenderer.invoke('runs:listSelections', sessionId, project),
  listRuns: (sessionId, expectedProject) => ipcRenderer.invoke('runs:list', sessionId, expectedProject),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  createSession: project => ipcRenderer.invoke('sessions:create', project),
  agentDefaults: () => ipcRenderer.invoke('agents:defaults'),
  setAgentDefault: (role, modelId) => ipcRenderer.invoke('agents:setDefault', role, modelId),
  listAgents: project => ipcRenderer.invoke('agents:list', project),
  saveAgent: (project, agent) => ipcRenderer.invoke('agents:save', project, agent),
  startRun: (id, prompt, sessionId, agent, manualProvider, expectedProject) => ipcRenderer.invoke('runs:start', id, prompt, sessionId, agent, manualProvider, expectedProject),
  inspectResume: (id, sessionId, project) => ipcRenderer.invoke('runs:inspectResume', id, sessionId, project),
  resumeRun: (id, sessionId, project) => ipcRenderer.invoke('runs:resume', id, sessionId, project),
  cancelRun: id => ipcRenderer.invoke('runs:cancel', id),
  onChanged(cb) {
    const changed = () => cb()
    ipcRenderer.on('moon:changed', changed)
    return () => { ipcRenderer.removeListener('moon:changed', changed) }
  }
}
contextBridge.exposeInMainWorld('moon', moon)
