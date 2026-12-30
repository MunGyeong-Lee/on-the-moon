import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMessageService } from './messageService'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, expect, it } from 'vitest'
import { createProjects } from '../../project/service/projectService'
import { createProjectRepository } from '../../project/repository/projectRepository'
import { createConversationRepository } from '../repository/conversationRepository'
import { createSessions } from './conversationService'

const db = new DatabaseSync(':memory:')
afterAll(() => db.close())

it('keeps sessions distinct and rolls back invalid creation',()=>{
  const projects = createProjects(createProjectRepository(db))
  const store=createSessions(createConversationRepository(db), projects)
  const a=store.create('A')
  const b=store.create('A')
  expect(store.get(a.id, 'A')).toEqual(a)
  expect(() => store.get(a.id, 'B')).toThrow('프로젝트가 일치하지 않습니다.')
  expect(() => store.get(a.id, '')).toThrow('프로젝트가 일치하지 않습니다.')
  expect(store.get(a.id)).toEqual(a)
  expect(a.id).not.toBe(b.id)
  expect(createSessions(createConversationRepository(db), projects).get(b.id)).toEqual(b)
  expect(()=>store.get('missing')).toThrow()
  expect(()=>store.create('')).toThrow()
  expect(store.list()).toHaveLength(2)
})

it('rolls back a new project when session storage fails', () => {
  const projects = createProjects(createProjectRepository(db))
  const sessions = createSessions({
    ...createConversationRepository(db),
    insert() { throw new Error('storage failed') }
  }, projects)
  expect(() => sessions.create('rollback')).toThrow('storage failed')
  expect(() => projects.find('rollback')).toThrow('프로젝트가 없습니다.')
})

it('keeps a single scoped original and rolls back interrupted writes', () => {
  const messages = createMessageService(db)
  const item = { messageId: 'a', sessionId: 'one', project: 'A', prompt: 'hello', response: '' }
  messages.save(item)
  const complete = { ...item, response: 'world' }
  messages.save(complete)
  messages.save(complete)
  for (const changed of [{sessionId:'two'}, {project:'B'}, {prompt:'new'}, {response:'new'}]) {
    expect(() => messages.save({...complete, ...changed})).toThrow()
  }
  expect(() => messages.get('a','two','A')).toThrow()
  expect(() => messages.get('a','one','B')).toThrow()
  expect(messages.get('a','one','A')).toEqual({prompt:'hello',response:'world'})
  db.exec('BEGIN')
  try { messages.save({...complete, messageId:'b'}) } finally { db.exec('ROLLBACK') }
  expect(() => messages.get('b','one','A')).toThrow()
  messages.save({...complete, messageId:'b'})
  expect(db.prepare('SELECT count(*) AS n FROM messages').get()?.n).toBe(2)
})

it('starts empty, preserves legacy home and allows fresh IDs after deletion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'moon-sessions-'))
  const path = join(dir, 'sessions.sqlite')
  const name = '내 프로젝트'
  function open() {
    const connection = new DatabaseSync(path)
    const projects = createProjects(createProjectRepository(connection))
    const repo = createConversationRepository(connection)
    const sessions = createSessions(repo, projects)
    return { connection, projects, repo, sessions, messages: createMessageService(connection) }
  }
  let state = open()
  try {
    expect(state.sessions.list()).toEqual([])
    expect(state.connection.prepare('SELECT * FROM projects').all()).toEqual([])
    const project = state.projects.ensure(name)
    state.repo.insert('home', name)
    const content = { prompt: 'previous', response: 'saved' }
    state.messages.save({ messageId: 'old', sessionId: 'home', project: name, ...content })
    state.connection.close()
    state = open()
    expect(state.sessions.get('home')).toEqual({ id: 'home', project: name })
    expect(state.projects.find(name)).toEqual(project)
    expect(state.messages.get('old', 'home', name)).toEqual(content)
    expect(state.connection.prepare('SELECT total_changes() AS n').get()?.n).toBe(0)
    state.connection.exec('DELETE FROM messages; DELETE FROM sessions; DELETE FROM projects')
    state.connection.close()
    state = open()
    expect(state.sessions.list()).toEqual([])
    expect(() => state.projects.find(name)).toThrow('프로젝트가 없습니다.')
    const fresh = state.sessions.create(name)
    expect(fresh.id).not.toBe('home')
    expect(state.projects.find(name).mainId).not.toBe(project.mainId)
    state.connection.close()
    state = open()
    expect(state.sessions.list()).toEqual([fresh])
  } finally {
    if (state.connection.isOpen) state.connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
