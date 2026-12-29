import { contextBridge, ipcRenderer } from 'electron'
import type { Moon } from '../shared'

const moon: Moon = {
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
  cancelRun: id => ipcRenderer.invoke('runs:cancel', id),
  onChanged(cb) {
    const changed = () => cb()
    ipcRenderer.on('moon:changed', changed)
    return () => { ipcRenderer.removeListener('moon:changed', changed) }
  }
}
contextBridge.exposeInMainWorld('moon', moon)
