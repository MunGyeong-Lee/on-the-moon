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
  execute(assignment: Assignment & { cwd?: string }, send: (message: WorkerMessage | WorkerReport) => Promise<void>): Promise<void>
  relay(message: MainMessage): Promise<void>
  decide(message: MainMessage & { kind: 'decision' }): Promise<void>
}

export function createOrchestration(ports: Ports, limit = 3) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('잘못된 병렬 한도')
  const inbox = activeInbox
  const tails = new Map<string, Promise<void>>()

  function enqueue(plan: TaskPlan) {
    const { project, sessionId, messageId, tasks } = structuredClone(plan)
    if (!project.trim() || !sessionId.trim() || !messageId.trim()) throw new Error('요청 식별자 누락')
    validatePlan(tasks)
    const context = { project, sessionId, messageId }
    const previous = tails.get(project) ?? Promise.resolve()
    const result = previous.then(() => schedule(tasks, limit, task => {
      const from = task.id
      return ports.execute({ ...context, task: structuredClone(task) }, async message => {
        if (message.kind === 'decision' || message.kind === 'completed' || message.kind === 'error') {
          if (inbox) {
            const id = inbox.repository.save({ ...context, from, kind: message.kind, text: message.text })
            try { inbox.notify(id) } catch { /* Durable reports remain available after window teardown. */ }
          } else if (message.kind !== 'decision') throw new Error('수신함이 연결되지 않았습니다.')
          if (message.kind !== 'decision') return
        }
        if (message.kind === 'decision') return ports.decide({ kind: 'decision', text: message.text, ...context, from })
        if (!('to' in message)) throw new Error('잘못된 보고 유형')
        if (!tasks.some(target => target.id === message.to) || from === message.to)
          throw new Error('잘못된 수신 작업')
        await ports.relay({ ...message, ...context, from })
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

export function createLocalTasks() {
  type Tree = Awaited<ReturnType<typeof createWorktree>>
  const trees = new Map<string, { project: string; root: string; tree: Tree }>()

  async function execute(project: string, runId: string, directory: string, write: (cwd: string) => Promise<void>) {
    const root = await realpath(directory)
    if (!await isRepository(root)) return sequentialWrite(root, write)
    const tree = await createWorktree(root)
    trees.set(runId, { project, root, tree })
    try {
      await write(tree.path)
    } finally {
      // Keep dirty, committed and uninspectable worktrees available for review.
      try {
        await tree.remove()
        trees.delete(runId)
      } catch { /* removal refused, retain the handle */ }
    }
  }

  async function review(project: string, runId: string) {
    const entry = trees.get(runId)
    if (!entry || entry.project !== project) return
    const { tree, root } = entry
    const changes = await tree.changes()
    const conflicts = []
    for (const [id, other] of trees) {
      if (id === runId || other.project !== project || other.root !== root || other.tree.base !== tree.base) continue
      for (const match of findConflicts(changes, await other.tree.changes()))
        conflicts.push({ runId: id, ...match })
    }
    return { path: tree.path, base: tree.base, changes, conflicts }
  }

  return { execute, review }
}
