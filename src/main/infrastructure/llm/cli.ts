import { execFile } from 'node:child_process'
import type { Effort } from '../../modules/agent/dto/agent'
import type { Model } from '../../modules/model/dto/model'

export class CLIConnectionError extends Error {}

// CLIs use their own login and generation defaults. Never pass stored API keys or prompts in argv.
export function cli({ provider, model }: Model, prompt: string, signal: AbortSignal, effort: Effort): Promise<string> {
  const explicitEffort = effort !== 'default'
  const commands = {
    openai: ['codex', 'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-m', model,
      ...(explicitEffort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '-'],
    anthropic: ['claude', '-p', '--no-session-persistence', '--tools', '', '--model', model,
      ...(explicitEffort ? ['--effort', effort] : [])],
    gemini: ['gemini', '--approval-mode', 'plan', '-m', model, '-p', 'Answer the request supplied on stdin.']
  }
  const [command, ...args] = commands[provider]
  return new Promise((resolve, reject) => {
    const child = execFile(command!, args, { signal, encoding: 'utf8', maxBuffer: 4_194_304 },
      (error, stdout) => {
        if (!error) return resolve(stdout)
        reject(new CLIConnectionError(error.code === 'ENOENT'
          ? command + ' CLI 실행 파일을 찾을 수 없습니다.'
          : command + ' CLI 실행에 실패했습니다. 로그인 상태와 모델 이름을 확인하세요.'))
      })
    child.stdin?.on('error', reject)
    child.stdin?.end(prompt)
  })
}

export async function checkCli({ provider }: Model, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const command = { openai: 'codex', anthropic: 'claude', gemini: 'gemini' }[provider]
  return new Promise((resolve, reject) => {
    const child = execFile(command, ['--version'], { signal, maxBuffer: 65_536 }, error => {
      if (!error) return resolve(command + ' CLI 버전 명령을 실행했습니다. 로그인 상태와 모델 사용 가능 여부는 확인하지 않았습니다.')
      reject(new CLIConnectionError(error.code === 'ENOENT'
        ? command + ' CLI 실행 파일을 찾을 수 없습니다.'
        : command + ' CLI 버전 명령을 실행하지 못했습니다.'))
    })
    child.stdin?.end()
  })
}
