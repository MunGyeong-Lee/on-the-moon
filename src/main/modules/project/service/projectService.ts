import type { createProjectRepository } from '../repository/projectRepository'
import { randomUUID } from 'node:crypto'

export function createProjects(repo: ReturnType<typeof createProjectRepository>) {
  function find(name: string) {
    const row = repo.find(name)
    if (!row) throw new Error('프로젝트가 없습니다.')
    return row
  }
  function ensure(name: string) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60)
      throw new Error('프로젝트 이름을 확인하세요.')
    repo.insertIfMissing(name.trim(), randomUUID(), randomUUID())
    return find(name.trim())
  }
  return { ensure, find }
}
