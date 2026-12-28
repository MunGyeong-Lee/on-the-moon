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
  expect(store.list()).toHaveLength(3)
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
