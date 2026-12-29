import { DatabaseSync } from 'node:sqlite'
import { afterAll, expect, it } from 'vitest'
import { createProjects } from '../../project/service/projectService'
import { createProjectRepository } from '../../project/repository/projectRepository'
import type { Agent, Model } from '../../../../shared'
import { createAgentRepository } from '../repository/agentRepository'
import { createAgents } from './agentService'

const db = new DatabaseSync(':memory:')
afterAll(() => db.close())

it('isolates temporary roles and restores saved assignments without invalid replacements',()=>{
  const projects = createProjects(createProjectRepository(db))
  projects.ensure('A')
  projects.ensure('B')
  const models=()=>['a','b'].map(id=>({id,model:id,provider:'openai',mode:'cli'} as Model))
  const store=createAgents(createAgentRepository(db), projects, models)
  const temp:Agent={role:'검수',modelId:'',effort:'default'}
  expect(store.resolve('A',temp,'a').modelId).toBe('a')
  expect(store.list('A')).toEqual([])
  store.save('A',{...temp,modelId:'b',effort:'high'})
  expect(()=>store.save('A',{...temp,modelId:'x'})).toThrow()
  expect(()=>store.resolve('B','검수','a')).toThrow()
  expect(createAgents(createAgentRepository(db), projects, models).resolve('A','검수','a')).toMatchObject({modelId:'b',effort:'high'})
})

it('persists global role defaults separately from session and project assignments', () => {
  const projects = createProjects(createProjectRepository(db))
  projects.ensure('C')
  projects.ensure('D')
  const models = () => ['first', 'app', 'session', 'role'].map(id => ({ id, model: id } as Model))
  const store = createAgents(createAgentRepository(db), projects, models)
  const agent: Agent = { role: '설계', modelId: '', effort: 'default' }
  expect(() => store.resolve('C', agent, '')).toThrow()
  store.setDefault(' 설계 ', 'first')
  store.setDefault('설계', 'app')
  for (const [role, id] of [[' ', 'app'], ['x'.repeat(41), 'app'], ['설계', 'missing']])
    expect(() => store.setDefault(role, id)).toThrow()
  const restored = createAgents(createAgentRepository(db), projects, models)
  expect(restored.defaults()).toEqual({ 설계: 'app' })
  restored.save('C', { ...agent, modelId: 'role' })
  expect(restored.resolve('C', '설계', 'session').modelId).toBe('role')
  expect(restored.resolve('D', agent, 'session').modelId).toBe('session')
  expect(restored.resolve('D', agent, '').modelId).toBe('app')
  expect(() => restored.resolve('D', { ...agent, role: '다른 역할' }, '')).toThrow()
  restored.setDefault('설계', '')
  expect(store.defaults()).toEqual({})
  expect(() => store.resolve('D', agent, '')).toThrow()
})

it('rejects only requests depending on a deleted connection without substituting another', () => {
  const projects = createProjects(createProjectRepository(db))
  projects.ensure('E')
  let ids = ['a', 'b']
  const models = () => ids.map(id => ({ id, model: id } as Model))
  const store = createAgents(createAgentRepository(db), projects, models)
  const agent: Agent = { role: '작성', modelId: '', effort: 'default' }
  store.save('E', { ...agent, modelId: 'a' })
  store.setDefault('작성', 'b')
  store.setDefault('검토', 'a')
  ids = ['b']
  expect(() => store.resolve('E', '작성', 'b')).toThrow(/다시 선택/)
  expect(() => store.resolve('E', agent, 'a')).toThrow(/다시 선택/)
  const review = { ...agent, role: '검토' }
  expect(() => store.resolve('E', review, '')).toThrow(/다시 선택/)
  expect(store.resolve('E', review, 'b').modelId).toBe('b')
  expect(store.resolve('E', { ...agent, modelId: 'b' }, 'a').modelId).toBe('b')
  expect(store.resolve('E', agent, '').modelId).toBe('b')
  store.setDefault('검토', '')
})

it('preserves every supported effort token and rejects malformed input', () => {
  const projects = createProjects(createProjectRepository(db))
  projects.ensure('F')
  const store = createAgents(createAgentRepository(db), projects, () => [{ id: 'a' } as Model])
  const agent = { role: '분석', modelId: 'a' }
  for (const effort of ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const) {
    store.save('F', { ...agent, effort })
    expect(store.resolve('F', '분석', '').effort).toBe(effort)
  }
  expect(() => store.save('F', { ...agent, effort: 'invalid' } as unknown as Agent)).toThrow(/강도/)
})
