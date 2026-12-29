import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { measureContext } from '../domain/compression'
import { createContextService } from './contextService'

const chat = { project: 'A', sessionId: 'same', kind: 'conversation' } as const
const main = { ...chat, kind: 'main' } as const
const worker = { ...chat, kind: 'worker' } as const

it('restores independent usage and settings after reopening an existing database', () => {
  const directory = mkdtempSync(join(tmpdir(), 'moon-context-'))
  const file = join(directory, 'moon.sqlite')
  let db = new DatabaseSync(file)
  try {
    db.exec("CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO app_state VALUES ('old','kept')")
    const service = createContextService(db)
    service.recordUsage(chat, 0)
    service.recordUsage(main, null)
    service.recordUsage(worker, 20)
    service.setAutoCompress(worker, false)
    service.recordUsage({ ...chat, project: 'B' }, 35)
    service.recordUsage({ ...chat, sessionId: 'other' }, 34.9)
    db.close()
    db = new DatabaseSync(file)
    const restored = createContextService(db)
    expect(restored.get(chat)).toEqual({ ...chat, contextPercent: 0, autoCompress: true })
    expect(restored.get(main)).toEqual({ ...main, contextPercent: null, autoCompress: true })
    expect(restored.get(worker)).toEqual({ ...worker, contextPercent: 20, autoCompress: false })
    expect(restored.get({ ...chat, project: 'B' }).contextPercent).toBe(35)
    expect(restored.get({ ...chat, sessionId: 'other' }).contextPercent).toBe(34.9)
    expect(db.prepare('SELECT value FROM app_state').get()?.value).toBe('kept')
  } finally {
    if (db.isOpen) db.close()
    rmSync(directory, { recursive: true })
  }
})

it('keeps settings across updates and clears stale usage when unavailable', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createContextService(db)
    expect(service.get(chat)).toEqual({ ...chat, contextPercent: null, autoCompress: true })
    expect(service.setAutoCompress(chat, false).contextPercent).toBeNull()
    expect(service.recordUsage(chat, 100).autoCompress).toBe(false)
    expect(service.recordUsage(chat, null)).toEqual({ ...chat, contextPercent: null, autoCompress: false })
    expect(service.setAutoCompress(chat, true).autoCompress).toBe(true)
  } finally {
    db.close()
  }
})

it('rejects invalid updates without overwriting the last measurement', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createContextService(db)
    const before = service.recordUsage(chat, 20)
    for (const value of [-1, 101, NaN, Infinity, '0', undefined])
      expect(() => service.recordUsage(chat, value as number)).toThrow()
    for (const invalid of [{ project: ' ' }, { sessionId: '' }, { kind: 'unknown' }])
      expect(() => service.recordUsage({ ...chat, ...invalid } as typeof chat, 0)).toThrow()
    expect(() => service.setAutoCompress(chat, 1 as unknown as boolean)).toThrow()
    expect(service.get(chat)).toEqual(before)
  } finally {
    db.close()
  }
})


const turn = { ...chat, provider: 'openai', status: 'completed', prompt: 'A', response: 'answer' } as const
const usage = (totalTokens: number) => ({ last: { totalTokens }, modelContextWindow: 1000 })
const request = { provider: 'openai', history: [turn], usage: usage(350) } as const
const original = [{ user: 'A', assistant: 'answer' }]

it('uses only the last measurement without rounding for the threshold', () => {
  expect(measureContext(usage(349))).toEqual({ percent: 34.9, target: null })
  expect(measureContext(usage(350))).toEqual({ percent: 35, target: 150 })
  expect(measureContext(usage(0))).toEqual({ percent: 0, target: null })
  for (const missing of [null, {}, { modelContextWindow: 1000 }, { last: { totalTokens: 350 } },
    { ...usage(350), modelContextWindow: 0 }, usage(-1), usage(NaN)])
    expect(measureContext(missing)).toEqual({ percent: null, target: null })
})

it('skips missing, below threshold and disabled states and shares identical requests', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createContextService(db)
    const summarize = vi.fn(async () => 'summary')
    for (const sample of [usage(349), null]) {
      expect(await service.compress(chat, { ...request, usage: sample }, summarize)).toEqual(original)
    }
    expect(service.get(chat).contextPercent).toBeNull()
    service.setAutoCompress(chat, false)
    expect(await service.compress(chat, request, summarize)).toEqual(original)
    expect(summarize).not.toHaveBeenCalled()
    service.setAutoCompress(chat, true)
    const run = () => service.compress(chat, request, summarize)
    expect(await Promise.all([run(), run()])).toEqual([{ summary: 'summary' }, { summary: 'summary' }])
    await run()
    expect(summarize).toHaveBeenCalledExactlyOnceWith(original, 150)
    expect(service.get(chat).contextPercent).toBe(35)
  } finally {
    db.close()
  }
})

it('scopes grants, source turns and cached summaries to the recipient and session', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const service = createContextService(db)
    const summarize = vi.fn(async () => 'mixed')
    const grant = { ...chat, provider: 'anthropic' } as const
    const other = { ...chat, sessionId: 'other' }
    const history = [turn, { ...turn, ...other, prompt: 'S2' }, { ...turn, project: 'B' },
      { ...turn, ...worker }, { ...turn, status: 'running' }, { ...turn, provider: undefined }]
    const input = { ...request, provider: grant.provider, history, grant }
    expect(await service.compress(chat, input, summarize)).toEqual({ summary: 'mixed' })
    expect(await service.compress(other, input, summarize)).toEqual([])
    expect(await service.compress({ ...chat, project: 'B' }, input, summarize)).toEqual([])
    expect(await service.compress(worker, input, summarize)).toEqual([])
    expect(await service.compress(chat, { ...input, grant: undefined }, summarize)).toEqual([])
    expect(await service.compress(chat, { ...input, provider: 'gemini' }, summarize)).toEqual([])
    expect(summarize).toHaveBeenCalledExactlyOnceWith(original, 150)
    const own = { ...turn, provider: grant.provider, prompt: 'own' }
    const automatic = { ...input, history: [turn, own], grant: undefined }
    expect(await service.compress(chat, automatic, async background => {
      expect(background).toEqual([{ user: 'own', assistant: 'answer' }])
      return 'own summary'
    })).toEqual({ summary: 'own summary' })
  } finally {
    db.close()
  }
})

it('retains original turns and independent records on failure, then retries', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec("CREATE TABLE decisions(value TEXT); INSERT INTO decisions VALUES ('D'); CREATE TABLE runs(value TEXT); INSERT INTO runs VALUES ('R')")
    const service = createContextService(db)
    const retry = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(' ').mockResolvedValue('ok')
    expect(await service.compress(chat, request, retry)).toEqual(original)
    expect(await service.compress(chat, request, retry)).toEqual(original)
    expect(await service.compress(chat, request, retry)).toEqual({ summary: 'ok' })
    expect(db.prepare('SELECT * FROM decisions').all()).toEqual([{ value: 'D' }])
    expect(db.prepare('SELECT * FROM runs').all()).toEqual([{ value: 'R' }])
    expect(request.history[0].prompt).toBe('A')
  } finally {
    db.close()
  }
})
