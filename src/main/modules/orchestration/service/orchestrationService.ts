import { createHash, randomUUID } from 'node:crypto'
import { apply, discard } from '../../../infrastructure/git/review'
import { git, reopen } from '../../../infrastructure/git/worktrees'
import type { createReviewRepository, PendingReview } from '../repository/reviewRepository'
import { realpath } from 'node:fs/promises'
import { createWorktree, isRepository } from '../../../infrastructure/git/worktrees'
import { findConflicts } from '../domain/conflicts'
import { schedule, validatePlan } from '../domain/scheduler'
import type { Assignment, MainMessage, TaskPlan, WorkerMessage } from '../dto/task'

import type { createInboxRepository, WorkerReport } from '../repository/inboxRepository'

type Inbox = ReturnType<typeof createInboxRepository>

// The Electron main process owns one inbox across all project coordinators.
let activeInbox: { repository: Inbox; notify(id: number): void } | undefined

export function registerInbox(repository: Inbox, notify: (id: number) => void) {
  if (activeInbox) throw new Error('수신함이 이미 연결되었습니다.')
  const binding = { repository, notify }
  activeInbox = binding
  return () => {
    if (activeInbox === binding) activeInbox = undefined
  }
}

type Ports = {
  execute(assignment: Assignment & { cwd?: string; base?: string; stepId: string; parentStepIds: string[] }, send: (message: WorkerMessage | WorkerReport) => Promise<void>,
    reportApproval: (decisionId: string) => void): Promise<void>
  relay(message: MainMessage): Promise<void>
  decide(message: MainMessage & { kind: 'decision' }): Promise<void>
}

export function createOrchestration(ports: Ports, limit: number | (() => number) = 3) {
  if (typeof limit === 'number' && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('잘못된 병렬 한도')
  const inbox = activeInbox
  const tails = new Map<string, Promise<void>>()

  function enqueue(plan: TaskPlan) {
    const { project, sessionId, messageId, tasks } = structuredClone(plan)
    if (!project.trim() || !sessionId.trim() || !messageId.trim()) throw new Error('요청 식별자 누락')
    validatePlan(tasks)
    const context = { project, sessionId, messageId }
    // A repeated submission can reuse task names, never execution step IDs.
    const steps = new Map(tasks.map(task => [task.id, randomUUID()]))
    const previous = tails.get(project) ?? Promise.resolve()
    const result = previous.then(() => schedule(tasks, typeof limit === 'number' ? limit : limit(), task => {
      const from = task.id
      function deliver({ kind, text }: WorkerReport) {
        if (!inbox) throw new Error('수신함이 연결되지 않았습니다.')
        const id = inbox.repository.save({ ...context, from, kind, text })
        try { inbox.notify(id) } catch { /* Durable reports remain available after window teardown. */ }
      }
      return ports.execute({
        ...context, task: structuredClone(task), stepId: steps.get(from)!,
        parentStepIds: task.dependsOn.map(id => steps.get(id)!)
      }, async message => {
        if (message.kind === 'decision' || message.kind === 'completed' || message.kind === 'error') {
          if (inbox || message.kind !== 'decision') deliver(message)
          if (message.kind !== 'decision') return
        }
        if (message.kind === 'decision') return ports.decide({ kind: 'decision', text: message.text, ...context, from })
        if (!('to' in message)) throw new Error('잘못된 보고 유형')
        if (!tasks.some(target => target.id === message.to) || from === message.to)
          throw new Error('잘못된 수신 작업')
        await ports.relay({ ...message, ...context, from })
      }, decisionId => {
        // The approval already exists. Routing through decide would create a second decision.
        deliver({ kind: 'decision', text: '격리 편집 승인 대기 · ' + decisionId })
      })
    }))
    function release() {
      if (tails.get(project) === tail) tails.delete(project)
    }
    const tail = result.then(release, release)
    tails.set(project, tail)
    return result
  }

  return {
    enqueue,
    pendingReports: (project: string) => inbox?.repository.pending(project) ?? [],
    markProcessed: (project: string, id: number) => inbox?.repository.markProcessed(project, id) ?? false
  }
}

const writes = new Map<string, Promise<void>>()

// For explicitly non-Git workspaces only. A Git checkout failure must propagate.
export async function sequentialWrite<T>(directory: string, write: (path: string) => Promise<T>) {
  const path = await realpath(directory)
  const previous = writes.get(path) ?? Promise.resolve()
  const result = previous.then(() => write(path))
  const done = result.then(() => {}, () => {})
  writes.set(path, done)
  try {
    return await result
  } finally {
    if (writes.get(path) === done) writes.delete(path)
  }
}

export type ReviewStorage = {
  reworks?: ReturnType<typeof import('../repository/reworkRepository').createReworks>
  repository: ReturnType<typeof createReviewRepository>
  directory: string
  workspace(project:string): string
}

export function createLocalTasks(storage?: ReviewStorage) {
  const trees = new Map<string, PendingReview>()
  const busy = new Set<string>()
  const inspecting = new Set<string>()
  for (const row of storage?.repository.all() ?? []) trees.set(row.runId, row)

  function forget(row: PendingReview) {
    storage?.repository.remove(row.runId, row.project)
    trees.delete(row.runId)
  }

  async function execute(project: string, runId: string, directory: string, write: (cwd: string, base?:string) => Promise<void>) {
    const root = await realpath(directory)
    if (!await isRepository(root)) return sequentialWrite(root, write)
    const tree = await createWorktree(root, storage?.directory)
    const entry = { project, runId, root, path: tree.path, base: tree.base }
    try {
      storage?.repository.add(entry)
    } catch (error) {
      await tree.remove()
      throw error
    }
    trees.set(runId, entry)
    busy.add(runId)
    try {
      await write(tree.path, tree.base)
    } finally {
      try {
        await tree.remove()
        forget(entry)
      } catch { /* A dirty or unavailable tree stays registered for review. */ }
      busy.delete(runId)
    }
  }

  async function inspect(row: PendingReview) {
    const { project, root, path, base } = row
    if (storage && storage.workspace(project) !== root) throw new Error('프로젝트 작업 폴더가 변경되었습니다.')
    const tree = await reopen(root, path, base, storage?.directory)
    const changes = await tree.changes()
    const conflicts = []
    for (const other of trees.values()) {
      if (other === row || other.project !== project || other.root !== root || other.base !== base) continue
      const peer = await reopen(root, other.path, base, storage?.directory)
      for (const match of findConflicts(changes, await peer.changes()))
        conflicts.push({ runId: other.runId, ...match })
    }
    // Do not offer destructive actions for data absent from the review.
    if (await git(path, ['ls-files','--others','--ignored','--exclude-standard','-z']) ||
        await git(path, ['diff','--cached','--name-only','-z',base]) ||
        changes.some(change => /^Binary files /m.test(change.diff)))
      throw new Error('검토할 수 없는 파일이 있어 작업 트리를 보존합니다.')
    const revision = createHash('sha256').update(JSON.stringify([row,changes,conflicts])).digest('hex')
    return { revision, changes, conflicts }
  }

  async function review(project: string, runId: string) {
    const entry = trees.get(runId)
    if (!entry || entry.project !== project) return null
    if (busy.has(runId)) throw new Error('작업이 진행 중입니다.')
    return inspect(entry)
  }

  // Keep the pending tree through approval, provider accounting and any rework.
  // The inspection itself still needs read access and exclusive rework writes.
  async function withInspection(project: string, runId: string, inspectRun: () => Promise<boolean>) {
    if (trees.get(runId)?.project !== project || busy.has(runId) || inspecting.has(runId))
      throw new Error('검수할 작업을 확인하세요.')
    inspecting.add(runId)
    try {
      return await inspectRun()
    } finally {
      inspecting.delete(runId)
    }
  }

  async function finish(project: string, runId: string, revision: string, action: 'apply' | 'discard') {
    const row = trees.get(runId)
    if (!row || row.project !== project || busy.has(runId) || !['apply','discard'].includes(action))
      throw new Error('처리할 작업을 확인하세요.')
    if (inspecting.has(runId)) throw new Error('검수가 끝난 뒤 다시 요청하세요.')
    busy.add(runId)
    try {
      const current = await inspect(row)
      if (current.revision !== revision) throw new Error('변경사항을 다시 검토하세요.')
      if (action === 'apply' && current.conflicts.some(match => match.lineOverlap))
        throw new Error('같은 줄의 변경 충돌을 먼저 검토하세요.')
      if (storage && storage.workspace(project) !== row.root) throw new Error('작업 폴더를 확인하세요.')
      await (action === 'apply' ? apply : discard)(row.root, row.path, row.base, storage?.directory)
      forget(row)
    } finally {
      busy.delete(runId)
    }
  }
  async function rework(project:string,id:string,revision:string,
    write:(tree:PendingReview,storageRoot:string)=>Promise<void>) {
    const row=trees.get(id)
    if (!storage || !row || row.project!==project || busy.has(id)) throw new Error('격리 작업을 확인하세요.')
    busy.add(id)
    try {
      if ((await inspect(row)).revision!==revision) throw new Error('변경사항을 다시 확인하세요.')
      await write(row,storage.directory)
      return (await inspect(row)).revision
    } finally { busy.delete(id) }
  }
  return { execute, review, finish, rework, withInspection }
}
