import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { request } from 'node:http'

type Row = { callId: string; createdAt: number; tokens: number | null }
type Hour = { hour: number; calls: number; tokens: number | null }
const metric = 'moon_call_tokens'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function normalizeAddress(raw: string): string {
  const match = typeof raw === 'string' && /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/.exec(raw)
  if (!match || Number(match[2]) > 65535) throw new Error('루프백 주소와 포트를 확인하세요.')
  return `http://${match[1]}:${match[2]}`
}

// Single-node JSON lines API: https://docs.victoriametrics.com/victoriametrics/url-examples/
function post(url: string, body: string, type: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // Direct numeric host, no shared proxy agent or redirect handling.
    const req = request(url, { method: 'POST', agent: false, signal,
      headers: { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) }
    }, response => {
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy()
        reject(new Error('Trend request failed'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('error', reject)
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 16 * 1024 * 1024) response.destroy(new Error('Trend response too large'))
        else chunks.push(chunk)
      })
      response.on('end', () => resolve(Buffer.concat(chunks).toString()))
    })
    req.on('error', reject)
    req.end(body)
  })
}

// An accepted import can remain invisible to export for several seconds.
// Keep only opaque sample keys across cancelled dashboard refreshes.
const pending = new Map<string, number>()
const syncing = new Set<string>()

export async function syncTrend(address: string, project: string, rows: Row[], signal: AbortSignal): Promise<Hour[]> {
  const origin = normalizeAddress(address)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  deadline.throwIfAborted()
  if (!project.trim()) throw new Error('Invalid project')
  const scope = digest(project)
  const key = origin + '/' + scope
  if (syncing.has(key)) throw new Error('Trend sync in progress')
  syncing.add(key)
  try {
    return await synchronize(origin, scope, rows, deadline)
  } finally {
    syncing.delete(key)
  }
}

async function synchronize(origin: string, scope: string, rows: Row[], deadline: AbortSignal): Promise<Hour[]> {
  const expected = new Map<string, { time: number; value: number }>()
  let start = Infinity, end = -Infinity
  for (const {callId, createdAt, tokens} of rows) {
    if (!callId.trim() || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
        (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0))) throw new Error('Invalid sample')
    const id = digest(scope + callId)
    const prior = expected.get(id)
    // Negative token counts are invalid, so -1 preserves unknown separately from zero.
    const value = tokens ?? -1
    if (prior && (prior.time !== createdAt || prior.value !== value)) throw new Error('Conflicting call')
    expected.set(id, { time: createdAt, value })
    start = Math.min(start, createdAt)
    end = Math.max(end, createdAt)
  }
  if (!expected.size) return []
  const filter = new URLSearchParams({
    'match[]': `${metric}{project="${scope}"}`, start: String(start / 1000), end: String(end / 1000)
  })
  async function read() {
    const body = await post(origin + '/api/v1/export', filter.toString(), 'application/x-www-form-urlencoded', deadline)
    const found = new Map<string, { time: number; value: number }>()
    for (const line of body.split('\n')) {
      if (!line.trim()) continue
      const {metric: labels, timestamps, values} = JSON.parse(line)
      if (labels?.__name__ !== metric || labels.project !== scope || typeof labels.call !== 'string' ||
          !Array.isArray(timestamps) || !Array.isArray(values) || timestamps.length !== values.length)
        throw new Error('Invalid trend response')
      const row = expected.get(labels.call)
      if (!row) continue
      for (const [index, time] of timestamps.entries()) {
        if (time !== row.time || values[index] !== row.value) throw new Error('Trend mismatch')
        found.set(labels.call, { time, value: values[index] })
      }
    }
    return found
  }
  let actual = await read()
  const now = Date.now()
  for (const [key, until] of pending) if (until <= now) pending.delete(key)
  const keyFor = (id: string) => origin + '/' + id
  const sending: string[] = []
  const missing = []
  for (const [call, row] of expected) {
    if (actual.has(call) || pending.has(keyFor(call))) continue
    sending.push(keyFor(call))
    missing.push(JSON.stringify({
      metric: { __name__: metric, project: scope, call }, timestamps: [row.time], values: [row.value]
    }))
  }
  if (missing.length) {
    deadline.throwIfAborted()
    for (const key of sending) pending.set(key, now + 60_000)
    await post(origin + '/api/v1/import', missing.join('\n') + '\n', 'application/json', deadline)
  }
  for (const ms of [0, 100, 250, 500, 1000, 2000, 3000, 4000]) {
    if (actual.size === expected.size) break
    if (ms) await delay(ms, undefined, { signal: deadline })
    actual = await read()
  }
  for (const id of actual.keys()) pending.delete(keyFor(id))
  if (actual.size !== expected.size) throw new Error('Trend incomplete')
  const hours = new Map<number, Hour>()
  for (const {time, value} of actual.values()) {
    const hour = Math.floor(time / 3600000) * 3600000
    const bucket = hours.get(hour) ?? { hour, calls: 0, tokens: 0 }
    bucket.calls++
    bucket.tokens = value < 0 || bucket.tokens === null ? null : bucket.tokens + value
    hours.set(hour, bucket)
  }
  return [...hours.values()].sort((a,b) => a.hour - b.hour)
}
