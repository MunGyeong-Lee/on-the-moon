import { setTimeout as delay } from 'node:timers/promises'
import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { normalizeAddress, syncTrend } from './localTrend'

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }))

async function stub(handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Test server missing')
  return 'http://127.0.0.1:' + bound.port
}

const project = 'private workspace'
const row = { callId: 'private request', createdAt: 1234, tokens: 0, prompt: 'sensitive', secret: 'credentials' }
const signal = new AbortController().signal

it('accepts only literal loopback HTTP origins with an explicit port', () => {
  expect(normalizeAddress('http://[::1]:65535/')).toBe('http://[::1]:65535')
  expect(normalizeAddress('http://127.0.0.1:80')).toBe('http://127.0.0.1:80')
  for (const raw of ['127.1:80','localhost:80','127.0.0.2:80','[::ffff:127.0.0.1]:80',
    'user@127.0.0.1:80','127.0.0.1:80@host','127.0.0.1','127.0.0.1:0','127.0.0.1:65536',
    '127.0.0.1:80/path','127.0.0.1:80?x','127.0.0.1:80#x','2130706433:80'])
    expect(() => normalizeAddress('http://' + raw)).toThrow()
  expect(() => normalizeAddress('https://127.0.0.1:80')).toThrow()
})

it('imports only missing anonymous samples and checks exported values on every recovery', async () => {
  const stored: string[] = [], wire: string[] = []
  let exports = 0, corrupt = false
  const address = await stub(async (req,res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    wire.push(req.url + body)
    if (req.url === '/api/v1/import') {
      stored.push(...body.trim().split('\n'))
      res.writeHead(204).end()
    } else if (req.url === '/api/v1/export') {
      exports++
      res.end(corrupt ? JSON.stringify({...JSON.parse(stored[0]), values:[42]}) : stored.join('\n'))
    } else res.writeHead(404).end()
  })
  const rows = [row, row, {...row, callId:'other', tokens:3}, {...row, callId:'unknown', createdAt:3600000, tokens:null}]
  for (let i=0; i<2; i++) expect(await syncTrend(address,project,rows,signal)).toEqual([
    {hour:0,calls:2,tokens:3},{hour:3600000,calls:1,tokens:null}
  ])
  expect(exports).toBe(3)
  expect(stored).toHaveLength(3)
  expect(wire.join('')).not.toMatch(/private|sensitive|credentials|other|unknown/)
  expect(JSON.parse(stored[0])).toEqual({metric:{__name__:'moon_call_tokens',
    project:expect.stringMatching(/^[a-f0-9]{64}$/),call:expect.stringMatching(/^[a-f0-9]{64}$/)},
    timestamps:[1234],values:[0]})
  corrupt = true
  await expect(syncTrend(address,project,rows,signal)).rejects.toThrow(/mismatch/)
})

it('never follows redirects, even to the same server', async () => {
  let requests = 0
  const address = await stub((_req,res) => {
    requests++
    res.writeHead(307,{Location:'/redirected'}).end()
  })
  await expect(syncTrend(address,project,[row],signal)).rejects.toThrow()
  expect(requests).toBe(1)
})

it('rejects missing readback and cancels an outstanding request', async () => {
  const controller = new AbortController()
  let hang = false
  const address = await stub((_req,res) => {
    if (hang) controller.abort()
    else res.end()
  })
  await expect(syncTrend(address,project,[row],signal)).rejects.toThrow(/incomplete/)
  expect(delay).toHaveBeenCalled()
  hang = true
  await expect(syncTrend(address,project,[row],controller.signal)).rejects.toThrow()
})

it('blocks overlapping deliveries and releases the project after cancellation', async () => {
  const controller = new AbortController()
  const address = await stub((_req,res) => res.end())
  const first = syncTrend(address,project,[row],controller.signal)
  await expect(syncTrend(address,project,[row],signal)).rejects.toThrow(/in progress/)
  controller.abort()
  await expect(first).rejects.toThrow()
  expect(await syncTrend(address,project,[],signal)).toEqual([])
})

it('reads through delayed visibility after a cancelled import without resending', async () => {
  const controller = new AbortController()
  let imports = 0, reads = 0, sample = ''
  const address = await stub(async (req,res) => {
    if (req.url === '/api/v1/import') {
      imports++
      for await (const chunk of req) sample += chunk
      controller.abort()
      res.end()
    } else {
      reads++
      res.end(reads >= 5 ? sample : '')
    }
  })
  await expect(syncTrend(address,project,[row],controller.signal)).rejects.toThrow()
  for (let i=0;i<2;i++) expect(await syncTrend(address,project,[row],signal))
    .toEqual([{hour:0,calls:1,tokens:0}])
  expect(imports).toBe(1)
})
