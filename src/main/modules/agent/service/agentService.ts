import type { createAgentRepository } from '../repository/agentRepository'
import type { createProjects } from '../../project/service/projectService'
import type { Agent, Model } from '../../../../shared'

export function createAgents(repo: ReturnType<typeof createAgentRepository>, projects: ReturnType<typeof createProjects>, models: () => Model[]) {
  function list(project: string) {
    projects.find(project)
    return repo.list(project)
  }
  function validate(input: Agent): Agent {
    if (!input || typeof input.role !== 'string' || !input.role.trim() || input.role.length > 40 ||
        typeof input.modelId !== 'string' || !['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(input.effort))
      throw new Error('역할과 추론 강도를 확인하세요.')
    if (input.modelId && !models().some(m => m.id === input.modelId))
      throw new Error('사용할 수 없는 연결입니다. 연결을 다시 선택하세요.')
    return { role: input.role.trim(), modelId: input.modelId, effort: input.effort }
  }
  function setDefault(role: string, modelId: string) {
    const agent = validate({ role, modelId, effort: 'default' })
    repo.setDefault(agent.role, agent.modelId)
  }
  function save(project: string, input: Agent) {
    projects.find(project)
    const agent = validate(input)
    repo.save(project, agent)
    return agent
  }
  function resolve(project: string, input: Agent|string, sessionId: string) {
    const found = typeof input === 'string' ? list(project).find(a => a.role === input) : input
    if (!found) throw new Error('등록된 역할을 찾을 수 없습니다.')
    const agent = validate(found)
    const modelId = agent.modelId || sessionId || repo.defaultFor(agent.role)
    if (!modelId) throw new Error('등록된 모델을 선택하세요.')
    const model = models().find(m => m.id === modelId)
    if (!model) throw new Error('사용할 수 없는 연결입니다. 연결을 다시 선택하세요.')
    return { role: agent.role, effort: agent.effort, modelId: model.id, modelName: model.model }
  }
  return { list, save, resolve, defaults: repo.defaults, setDefault }
}
