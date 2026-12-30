import type { ReviewConsent, VerificationSettings } from '../../../../shared'
import { lstatSync, realpathSync } from 'node:fs'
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
    const project = typeof name === 'string' ? name.trim() : ''
    if (!project || project.length > 60 || /[\x00-\x1f]/.test(project))
      throw new Error('프로젝트 이름을 확인하세요.')
    repo.insertIfMissing(project, randomUUID(), randomUUID())
    return find(project)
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
    const { mainId } = find(project)
    const previous = repo.workspace(project)
    const stale = '프로젝트가 삭제되거나 변경되었습니다. 작업 폴더를 다시 선택하세요.'
    if (choosing.has(project)) throw new Error('이미 폴더를 선택하고 있습니다.')
    choosing.add(project)
    try {
      const path = await pick()
      if (repo.find(project)?.mainId !== mainId) throw new Error(stale)
      if (path === null) return getWorkspace(project)
      const identity = directoryIdentity(path)
      if (previous && (previous.path !== path || previous.identity !== identity)) {
        const accepted = await confirm(previous.path, path)
        if (repo.find(project)?.mainId !== mainId) throw new Error(stale)
        if (!accepted) return getWorkspace(project)
      }
      if (directoryIdentity(path) !== identity) throw new Error('선택한 폴더가 교체되었습니다.')
      if (!repo.saveWorkspace(project, mainId, path, identity)) throw new Error(stale)
      return path
    } finally {
      choosing.delete(project)
    }
  }
  function getVerification(project: string): VerificationSettings | null {
    getWorkspace(project)
    const stored = repo.verification(project)
    if (stored === undefined) return null
    try {
      return verificationSettings(JSON.parse(stored))
    } catch {
      throw new Error('저장된 검증 명령을 확인하세요.')
    }
  }

  function saveVerification(project: string, value: unknown): VerificationSettings | null {
    getWorkspace(project)
    const settings = value === null ? null : verificationSettings(value)
    repo.saveVerification(project, settings && JSON.stringify(settings))
    return settings
  }

  function getReviewConsent(project: string): ReviewConsent | null {
    if (!getWorkspace(project)) return null
    const stored = repo.reviewConsent(project)
    return stored === undefined ? null : reviewConsent(JSON.parse(stored))
  }

  function confirmReview(project: string, value: unknown): ReviewConsent {
    if (!getWorkspace(project)) throw new Error('작업 폴더를 선택하세요.')
    const selection = reviewConsent(value)
    repo.confirmReview(project, JSON.stringify(selection))
    return selection
  }

  return { getReviewConsent, confirmReview, ensure, find, getWorkspace, chooseWorkspace, resolveWorkspace, getVerification, saveVerification }
}

function verificationSettings(value: unknown): VerificationSettings {
  const invalid = new Error('검증 명령과 인자를 확인하세요.')
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3)
    throw invalid
  const { enabled, file, args } = value as Partial<VerificationSettings>
  if (typeof enabled !== 'boolean' || typeof file !== 'string' || file.length > 4096 ||
      !/^\/(?:usr\/)?bin\/[a-zA-Z0-9._+-]+$/.test(file) || !Array.isArray(args) || args.length > 128 ||
      [...args].some(arg => typeof arg !== 'string' || arg.length > 4096 || /[\x00-\x1f\x7f]/.test(arg)))
    throw invalid
  try {
    const tool = lstatSync(file)
    if (!tool.isFile() || realpathSync(file) !== file || tool.uid !== 0 ||
        (tool.mode & 0o6022) !== 0 || (tool.mode & 0o111) === 0) throw invalid
  } catch {
    throw invalid
  }
  return { enabled, file, args: [...args] }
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

function reviewConsent(value: unknown): ReviewConsent {
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).sort().join() === 'model,modelId,provider,scope') {
    const { modelId, model, provider, scope } = value as ReviewConsent
    if ([modelId, model].every(field => typeof field === 'string' && field.length > 0 &&
        field.length <= 256 && field.trim() === field && !field.includes('\0')) &&
        (provider === 'openai' || provider === 'anthropic' || provider === 'gemini') &&
        (scope === 'paths' || scope === 'diff')) return { modelId, model, provider, scope }
  }
  throw new Error('검수 모델과 범위를 확인하세요.')
}
