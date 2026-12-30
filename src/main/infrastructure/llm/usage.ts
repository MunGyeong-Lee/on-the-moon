type Breakdown = { input: number; output: number; cached?: number; cacheWrite?: number; reasoning?: number }
type Usage = { tokens: number | null; breakdown?: Breakdown }
type Row = Record<string, unknown>
const unknownUsage: Usage = { tokens: null }

function row(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function combine(parts: Usage[]): Usage {
  let tokens = 0
  const breakdown: Breakdown = { input: 0, output: 0 }
  if (!parts.length) return unknownUsage
  for (const part of parts) {
    if (part.tokens === null || !count(tokens += part.tokens)) return unknownUsage
  }
  for (const key of ['input', 'output', 'cached', 'cacheWrite', 'reasoning'] as const) {
    if (parts.every(part => part.breakdown?.[key] !== undefined))
      breakdown[key] = parts.reduce((sum, part) => sum + part.breakdown![key]!, 0)
  }
  return parts.every(part => part.breakdown) ? { tokens, breakdown } : { tokens }
}

function usage(value: unknown, claude: boolean): Usage {
  if (!row(value)) return unknownUsage
  const { input_tokens: input, output_tokens: output } = value
  const cached = claude ? value.cache_read_input_tokens : value.cached_input_tokens
  const cacheWrite = claude ? value.cache_creation_input_tokens : undefined
  const reasoning = value.reasoning_output_tokens
  if (!count(input) || !count(output) ||
      (cached !== undefined && (!count(cached) || (!claude && cached > input))) ||
      (cacheWrite !== undefined && !count(cacheWrite)) ||
      (reasoning !== undefined && (!count(reasoning) || reasoning > output))) return unknownUsage
  // Claude reports uncached input. Codex already includes cache hits in input.
  const totalInput = input + (claude ? (cached ?? 0) + (cacheWrite ?? 0) : 0)
  const tokens = totalInput + output
  if (!count(tokens)) return unknownUsage
  const breakdown: Breakdown = { input: totalInput, output }
  if (cached !== undefined) breakdown.cached = cached
  if (cacheWrite !== undefined) breakdown.cacheWrite = cacheWrite
  if (reasoning !== undefined) breakdown.reasoning = reasoning
  return { tokens, breakdown }
}

function gemini(model: unknown): Usage {
  if (!row(model) || !row(model.tokens)) return unknownUsage
  const { total, prompt, candidates, cached, thoughts, tool } = model.tokens
  if (!count(total) || [prompt, candidates, cached, thoughts, tool].some(
    n => n !== undefined && (!count(n) || n > total))) return unknownUsage
  if (!count(prompt) || !count(candidates)) return { tokens: total }
  if (count(cached) && cached > prompt) return unknownUsage
  const output = candidates + (count(thoughts) ? thoughts : 0)
  if (prompt + output > total) return unknownUsage
  // The reported total can include tool tokens outside the visible split.
  if (prompt + output !== total) return { tokens: total }
  const breakdown: Breakdown = { input: prompt, output }
  if (count(cached)) breakdown.cached = cached
  if (count(thoughts)) breakdown.reasoning = thoughts
  return { tokens: total, breakdown }
}

function invalid(): never {
  throw new Error('CLI 응답 형식을 확인하세요.')
}

function codex(stdout: string) {
  let text = ''
  let completed = false
  let started = false
  const turns: Usage[] = []
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    const event: unknown = JSON.parse(line)
    if (!row(event) || typeof event.type !== 'string') invalid()
    if (event.type === 'turn.started') {
      if (started && !completed) invalid()
      started = true
      completed = false
      text = ''
    } else if (event.type === 'turn.completed') {
      // A replayed terminal snapshot replaces the same turn, never adds to it.
      if (completed) turns.pop()
      turns.push(usage(event.usage, false))
      completed = true
    } else if (event.type === 'item.completed') {
      if (!row(event.item) || completed) invalid()
      if (event.item.type === 'agent_message') {
        if (typeof event.item.text !== 'string') invalid()
        text = event.item.text
      }
    } else if (!['thread.started', 'item.started', 'item.updated'].includes(event.type)) invalid()
  }
  if (!completed) invalid()
  return { text, ...combine(turns) }
}

export function parseCli(provider: 'openai' | 'anthropic' | 'gemini', stdout: string): { text: string } & Usage {
  try {
    if (provider === 'openai') return codex(stdout)
    const data: unknown = JSON.parse(stdout)
    if (!row(data) || data.error != null || (data.is_error !== undefined && data.is_error !== false)) invalid()
    if (provider === 'anthropic') {
      if (data.type !== 'result' || (data.subtype !== undefined && data.subtype !== 'success') ||
          (data.result !== undefined && typeof data.result !== 'string')) invalid()
      return { text: data.result ?? '', ...usage(data.usage, true) }
    }
    if (provider !== 'gemini' || (data.response !== undefined && typeof data.response !== 'string') ||
        (data.response === undefined && !row(data.stats))) invalid()
    const models = row(data.stats) ? data.stats.models : undefined
    return { text: data.response ?? '', ...combine(row(models) ? Object.values(models).map(gemini) : []) }
  } catch {
    // JSON.parse errors may contain fragments of the response.
    return invalid()
  }
}
