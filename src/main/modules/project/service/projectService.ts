import { lstatSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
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
  function savedWorkspace(project: string) {
    find(project)
    return repo.workspace(project)
  }

  function getWorkspace(project: string) {
    const saved = savedWorkspace(project)
    if (!saved) return null
    if (directoryIdentity(saved.path) !== saved.identity)
      throw new Error('작업 폴더가 교체되었습니다. 다시 선택하세요.')
    return saved.path
  }

  function resolveWorkspace(project: string, relative: string) {
    const root = getWorkspace(project)
    if (!root) throw new Error('작업 폴더를 선택하세요.')
    if (isAbsolute(relative) || relative.split(sep).includes('..') || relative.includes('\0'))
      throw new Error('작업 폴더 밖으로 이동할 수 없습니다.')
    const target = join(root, relative)
    directoryIdentity(target)
    return target
  }

  const choosing = new Set<string>()
  async function chooseWorkspace(project: string, pick: () => Promise<string | null>,
    confirm: (previous: string, next: string) => Promise<boolean>) {
    const previous = savedWorkspace(project)
    if (choosing.has(project)) throw new Error('이미 폴더를 선택하고 있습니다.')
    choosing.add(project)
    try {
      const path = await pick()
      if (path === null) return getWorkspace(project)
      const identity = directoryIdentity(path)
      if (previous && (previous.path !== path || previous.identity !== identity) &&
          !await confirm(previous.path, path)) return getWorkspace(project)
      if (directoryIdentity(path) !== identity) throw new Error('선택한 폴더가 교체되었습니다.')
      repo.saveWorkspace(project, path, identity)
      return path
    } finally {
      choosing.delete(project)
    }
  }
  return { ensure, find, getWorkspace, chooseWorkspace, resolveWorkspace }
}

function directoryIdentity(path: string) {
  if (!isAbsolute(path) || path.split(sep).includes('..') || path.includes('\0'))
    throw new Error('작업 폴더 경로를 확인하세요.')
  let current = sep as string
  try {
    for (const segment of path.split(sep).filter(Boolean)) {
      current = join(current, segment)
      if (!lstatSync(current).isDirectory()) throw new Error()
    }
    const stat = lstatSync(current, { bigint: true })
    if (!stat.isDirectory()) throw new Error()
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
  } catch {
    throw new Error('작업 폴더를 찾을 수 없거나 심볼릭 링크가 포함되어 있습니다.')
  }
}
