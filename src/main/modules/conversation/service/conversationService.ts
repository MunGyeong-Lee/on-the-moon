import type { createConversationRepository } from '../repository/conversationRepository'
import type { createProjects } from '../../project/service/projectService'
import { randomUUID } from 'node:crypto'

export function createSessions(repo: ReturnType<typeof createConversationRepository>, projects: ReturnType<typeof createProjects>) {
  const homeProject = '내 프로젝트'
  projects.ensure(homeProject)
  repo.ensureHome(homeProject)
  function get(id: string, expectedProject?: string) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('대화 세션이 없습니다.')
    const row = repo.find(id)
    if (!row) throw new Error('대화 세션이 없습니다.')
    if (expectedProject !== undefined && expectedProject !== row.project)
      throw new Error('대화 세션의 프로젝트가 일치하지 않습니다.')
    projects.find(row.project)
    return row
  }
  function create(project: string) {
    const id = randomUUID()
    repo.begin()
    try {
      projects.ensure(project)
      repo.insert(id, project.trim())
      repo.commit()
    } catch (error) {
      repo.rollback()
      throw error
    }
    return get(id)
  }
  return { create, get, list: repo.list }
}
