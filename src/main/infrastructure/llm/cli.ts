import { parseCli } from './usage'
import { executeCli, readOnlySandbox } from './coding'
import type { Effort } from '../../modules/agent/dto/agent'
import type { Model } from '../../modules/model/dto/model'

const shutdown = new AbortController()
const calls = new Set<Promise<string>>()

export async function stopCliCalls() {
  shutdown.abort()
  await Promise.allSettled([...calls])
}

function trackCall(start: ConstructorParameters<typeof Promise<string>>[0]) {
  const call = new Promise<string>(start)
  calls.add(call)
  return call.finally(() => calls.delete(call))
}

export class CLIConnectionError extends Error {}

// CLIs use their own login and generation defaults. Never pass stored API keys or prompts in argv.
export async function cli({ provider, model }: Model, prompt: string, signal: AbortSignal, effort: Effort) {
  signal = AbortSignal.any([shutdown.signal, signal])
  signal.throwIfAborted()
  const explicitEffort = effort !== 'default'
  const commands = {
    openai: ['codex', 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-m', model,
      ...(explicitEffort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '-'],
    anthropic: ['claude', '-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--model', model,
      ...(explicitEffort ? ['--effort', effort] : [])],
    gemini: ['gemini', '--output-format', 'json', '--approval-mode', 'plan', '-m', model, '-p', 'Answer the request supplied on stdin.']
  }
  const [command, ...args] = commands[provider]
  const launch = await prepare(command!, false)
  signal.throwIfAborted()
  const stdout = await trackCall((resolve, reject) => {
    const child = executeCli(launch.file, [...launch.args, ...args], { cwd: launch.cwd, env: launch.env, signal, maxBuffer: 4_194_304 },
      (error, stdout) => {
        if (!error) return resolve(stdout)
        reject(new CLIConnectionError(error.code === 'ENOENT'
          ? command + ' CLI 실행 파일을 찾을 수 없습니다.'
          : launch.failureHint ?? command + ' CLI 실행에 실패했습니다. 로그인 상태와 모델 이름을 확인하세요.'))
      })
    child.stdin?.end(prompt)
  })
  signal.throwIfAborted()
  try {
    const response = parseCli(provider, stdout)
    if (!response.text.trim()) throw new Error()
    return response
  } catch {
    throw new CLIConnectionError(command + ' CLI 응답 형식을 확인할 수 없습니다.')
  }
}

export async function checkCli({ provider }: Model, signal: AbortSignal): Promise<string> {
  signal = AbortSignal.any([shutdown.signal, signal])
  signal.throwIfAborted()
  const command = { openai: 'codex', anthropic: 'claude', gemini: 'gemini' }[provider]
  const launch = await prepare(command, true)
  signal.throwIfAborted()
  return trackCall((resolve, reject) => {
    const child = executeCli(launch.file, [...launch.args, '--version'], { cwd: launch.cwd, env: launch.env, signal, maxBuffer: 65_536 }, error => {
      if (!error) return resolve(command + ' CLI 버전 명령을 실행했습니다. 로그인 상태와 모델 사용 가능 여부는 확인하지 않았습니다.')
      reject(new CLIConnectionError(error.code === 'ENOENT'
        ? command + ' CLI 실행 파일을 찾을 수 없습니다.'
        : command + ' CLI 버전 명령을 실행하지 못했습니다.'))
    })
    child.stdin?.end()
  })
}

async function prepare(command: string, versionOnly: boolean) {
  try {
    return await readOnlySandbox(command, versionOnly)
  } catch (error) {
    throw new CLIConnectionError((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? command + ' CLI 실행 파일을 찾을 수 없습니다.'
      : command === 'gemini' && !versionOnly
        ? 'Gemini CLI 실행을 차단했습니다. 기존 로그인 인증 파일이 없거나 안전하게 접근할 수 없습니다.'
        : command + ' CLI 읽기 전용 환경을 준비할 수 없습니다.')
  }
}
