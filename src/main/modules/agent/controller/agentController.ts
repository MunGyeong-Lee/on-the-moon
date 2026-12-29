import type { Handle } from '../../../common/ipc'
import type { createAgents } from '../service/agentService'
import type { Agent } from '../../../../shared'

export function registerAgentController(
  handle: Handle,
  agents: ReturnType<typeof createAgents>,
  changed: () => void
) {
  handle('agents:list', agents.list)
  handle('agents:defaults', agents.defaults)
  handle('agents:setDefault', (role: string, modelId: string) => {
    agents.setDefault(role, modelId)
    changed()
  })
  handle('agents:save', (project: string, agent: Agent) => {
    const result = agents.save(project, agent)
    changed()
    return result
  })
}
