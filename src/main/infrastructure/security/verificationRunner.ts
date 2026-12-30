import { spawn } from 'node:child_process'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { reopen } from '../git/worktrees'

export type VerificationCommand = Readonly<{
  root: string
  cwd: string
  base: string
  storageRoot: string
  file: string
  args: readonly string[]
}>
export type ApproveCommand = (command: VerificationCommand, signal: AbortSignal) => Promise<boolean>

// Single process, read-only. No fork, network, Mach services, inherited home or shell expansion.
const profile = `(version 1)
(deny default)
(allow sysctl-read)
(allow process-exec (literal (param "TOOL")))
(allow file-read* (literal (param "TOOL")) (literal "/") (literal "/dev/null")
  (subpath "/usr/lib") (subpath "/System/Library") (subpath (param "WORK")))
(deny file-read* (regex #"/[.][Gg][Ii][Tt](/|$)"))
(deny file-read* (subpath (param "ROOT")))`

async function inspect(directory: string, signal: AbortSignal) {
  for (const name of await readdir(directory)) {
    signal.throwIfAborted()
    const file = join(directory, name)
    const stat = await lstat(file)
    if (stat.isDirectory()) await inspect(file, signal)
    else if (!stat.isFile() || stat.nlink !== 1) throw new Error('격리 폴더에 링크 또는 특수 파일이 있습니다.')
  }
}

async function validate({ root, cwd, base, storageRoot, file }: VerificationCommand, signal: AbortSignal) {
  if (process.platform !== 'darwin' || !/^\/(?:usr\/)?bin\/[a-zA-Z0-9._+-]+$/.test(file) ||
      await realpath(file) !== file || !(await lstat(file)).isFile() ||
      root === '/' || cwd === '/' || cwd === root || cwd.startsWith(root + sep) || root.startsWith(cwd + sep) ||
      await realpath(root) !== root || await realpath(cwd) !== cwd)
    throw new Error('검증 명령 또는 격리 경로를 확인하세요.')
  const tool = await lstat(file)
  if (tool.uid !== 0 || (tool.mode & 0o6022) !== 0) throw new Error('신뢰할 수 없는 검증 실행 파일입니다.')
  await reopen(root, cwd, base, storageRoot)
  await inspect(cwd, signal)
  signal.throwIfAborted()
}

export async function runVerification(input: VerificationCommand, approve: ApproveCommand,
  signal: AbortSignal, timeoutMs = 30_000): Promise<void> {
  signal.throwIfAborted()
  if (!Array.isArray(input.args) || input.args.length > 128 || !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 || timeoutMs > 120_000) throw new Error('검증 명령 제한을 확인하세요.')
  const command = Object.freeze({ ...input, args: Object.freeze([...input.args]) })
  const { cwd, root, file, args } = command
  if ([file, cwd, root, ...args].some(value => typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value) ||
      value.length > 4096)) throw new Error('검증 명령 형식을 확인하세요.')
  await validate(command, signal)
  if (await approve(command, signal) !== true) throw new Error('검증 명령 승인이 필요합니다.')
  signal.throwIfAborted()
  await validate(command, signal)
  await new Promise<void>((resolve, reject) => {
    const child = spawn('/usr/bin/sandbox-exec', ['-D', 'WORK=' + cwd, '-D', 'ROOT=' + root,
      '-D', 'TOOL=' + file, '-p', profile, file, ...args], {
      cwd, shell: false, env: { HOME: '/var/empty', PATH: '/usr/bin:/bin', LANG: 'C' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let failure: Error | undefined
    let bytes = 0
    function stop(message: string) {
      if (failure) return
      failure = new Error(message)
      child.kill('SIGKILL')
    }
    const cancel = () => stop('검증 취소')
    const timer = setTimeout(() => stop('검증 시간 초과'), timeoutMs)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    child.once('error', () => stop('검증 실행 실패'))
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error('격리 검증 실패'))
      else resolve()
    })
    // EMFILE and ENFILE emit error then close without creating the pipes.
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      stream.on('error', () => stop('검증 출력 오류'))
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 65536) stop('검증 출력 한도 초과')
      })
    }
  })
}
