import { parseCli } from './usage'
import { spawn } from 'node:child_process'
import { access, constants, lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { reopen } from '../git/worktrees'
import type { Model } from '../../modules/model/dto/model'

const profile = `(version 1)
(deny default)
(allow process-fork sysctl-read mach-lookup network-outbound)
(allow file-read-metadata (literal "/private") (literal "/private/var") (subpath "/private/var/empty") (literal "/Users") (literal (param "HOME")))
(allow file-read-metadata (literal "/opt") (literal "/opt/homebrew") (literal "/opt/homebrew/lib")
  (literal "/opt/homebrew/lib/node_modules") (literal "/opt/homebrew/lib/node_modules/@google")
  (literal "/opt/homebrew/lib/node_modules/@google/gemini-cli"))
(allow process-exec file-read* (literal (param "CLI")) (literal (param "NODE"))
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom")
  (regex #"^/(opt/homebrew|usr/local)/opt/[^/]+(/lib/[^/]+[.]dylib)?$")
  (literal "/opt/homebrew/etc/openssl@3/openssl.cnf") (literal "/usr/local/etc/openssl@3/openssl.cnf")
  (regex #"^/(opt/homebrew|usr/local)/Cellar/[^/]+/[^/]+/lib/[^/]+[.]dylib$")
  (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")
  (subpath "/usr/share/icu") (subpath "/usr/share/zoneinfo")
  (literal (param "AUTH")))`

const editing = `(allow file-read* process-exec (subpath (param "WORK")))
(allow file-write* (subpath (param "WORK")))
(deny file-write* (literal (param "WORK")) (regex #"/[.][Gg][Ii][Tt](/|$)"))`

async function executable(name: string, directories: string[]) {
  for (const directory of directories) {
    try {
      const file = await realpath(join(directory, name))
      await access(file, constants.X_OK)
      if ((await lstat(file)).isFile()) return file
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  throw Object.assign(new Error(name + ' CLI 실행 파일을 찾을 수 없습니다.'), { code: 'ENOENT' })
}

async function sandbox(command: string, work?: string, versionOnly = false) {
  const HOME = versionOnly ? '/private/var/empty' : homedir()
  const auth = new Map([['codex', '.codex/auth.json'], ['claude', '.claude/.credentials.json'],
    ['gemini', '.gemini/oauth_creds.json']]).get(command)
  if (process.platform !== 'darwin' || !auth) throw new Error('지원하지 않는 CLI입니다.')
  const directories = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const cli = await executable(command, directories)
  const node = await executable('node', directories).catch(() => '/usr/bin/false')
  const credential = versionOnly ? '/dev/null' : join(HOME, auth)
  const failureHint = command === 'gemini' && !versionOnly
    ? 'Gemini CLI 실행에 실패했습니다. 기존 로그인을 확인하세요. 추가 설정 접근은 차단됩니다.'
    : undefined
  if (failureHint) {
    // Check metadata only, without following profile or credential links.
    try {
      if (await realpath(HOME) !== HOME || !(await lstat(dirname(credential))).isDirectory()) throw new Error()
      const stat = await lstat(credential)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error()
    } catch {
      throw new Error(failureHint)
    }
  }
  const args = ['-D', 'HOME=' + HOME, '-D', 'CLI=' + cli, '-D', 'NODE=' + node, '-D', 'AUTH=' + credential]
  let rules = profile
  if (command === 'gemini' && cli.endsWith('/@google/gemini-cli/bundle/gemini.js')) {
    args.push('-D', 'BUNDLE=' + dirname(cli))
    rules += '\n(allow file-read* (subpath (param "BUNDLE")))'
  }
  if (work) {
    args.push('-D', 'WORK=' + work)
    rules += '\n' + editing
  }
  args.push('-p', rules, cli)
  const env: NodeJS.ProcessEnv = { PATH: dirname(node) + ':/usr/bin:/bin', HOME, LANG: 'en_US.UTF-8' }
  return { file: '/usr/bin/sandbox-exec', args, env, failureHint, cwd: work ?? '/' }
}

export async function readOnlySandbox(command: string, versionOnly = false) {
  return sandbox(command, undefined, versionOnly)
}

async function checkFiles(directory: string) {
  for (const name of await readdir(directory)) {
    const file = join(directory, name)
    const stat = await lstat(file)
    if (stat.isDirectory()) await checkFiles(file)
    else if (!stat.isFile() || stat.nlink !== 1) throw new Error('링크 또는 특수 파일이 있는 작업 폴더입니다.')
  }
}

async function validate(cwd: string) {
  const invalid = new Error('격리 작업 폴더를 확인할 수 없습니다.')
  const marker = join(cwd, '.git')
  if (await realpath(cwd) !== cwd || !(await lstat(marker)).isFile()) throw invalid
  const admin = /^gitdir: (\/[^\n]+)\n?$/.exec(await readFile(marker, 'utf8'))?.[1]
  if (!admin || await realpath(admin) !== admin) throw invalid
  const owner = join(admin, 'moon-owner')
  if (!(await lstat(owner)).isFile()) throw invalid
  const identity = JSON.parse(await readFile(owner, 'utf8'))
  if (!Array.isArray(identity) || identity[1] !== cwd || typeof identity[0] !== 'string' ||
      typeof identity[2] !== 'string') throw invalid
  await reopen(identity[0], cwd, identity[2], dirname(dirname(cwd)))
  await checkFiles(cwd)
}

// The caller binds the approved request to this project's worktree before invoking us.
function superviseGroup(child: ReturnType<typeof spawn>, signal: AbortSignal) {
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error('CLI 프로세스 그룹 종료 실패')
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  // Descendants may keep pipes open after their leader exits.
  child.once('exit', stop)
  child.once('close', () => signal.removeEventListener('abort', stop))
  return stop
}

export function executeCli(file: string, args: string[],
  options: { cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, maxBuffer: number },
  done: (error: NodeJS.ErrnoException | null, stdout: string) => void) {
  const { cwd, env, signal, maxBuffer } = options
  signal.throwIfAborted()
  const child = spawn(file, args, { cwd, env, detached: true })
  const stop = superviseGroup(child, signal)
  const chunks: Buffer[] = []
  let failure: NodeJS.ErrnoException | undefined
  function fail(error: Error) {
    failure ??= error
    stop()
  }
  // EMFILE/ENFILE leave stdio unset. Node still emits error followed by close.
  child.once('error', (error: NodeJS.ErrnoException) => {
    // The original error can include command arguments.
    fail(Object.assign(new Error('CLI 실행 실패'), { code: error.code }))
  })
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    let bytes = 0
    stream.on('error', fail)
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maxBuffer) fail(new Error('CLI 출력 한도 초과'))
      else if (stream === child.stdout) chunks.push(chunk)
    })
  }
  child.stdin?.on('error', fail)
  child.once('close', code => {
    const error = failure ?? (code === 0 && !signal.aborted ? null : new Error('CLI 실행 중단'))
    done(error, error ? '' : Buffer.concat(chunks).toString('utf8'))
  })
  return child
}

export async function runCoding(model: Model, cwd: string, prompt: string, signal: AbortSignal,
  report?: (usage: Omit<ReturnType<typeof parseCli>, 'text'>) => void): Promise<void> {
  signal.throwIfAborted()
  const name = model.model
  const commands = {
    openai: ['codex', 'exec', '--json', '--ephemeral', '--sandbox', 'workspace-write', '-m', name, '-'],
    anthropic: ['claude', '-p', '--output-format', 'json', '--no-session-persistence', '--tools', 'Read,Edit,Write', '--model', name],
    gemini: ['gemini', '--output-format', 'json', '--approval-mode', 'default', '-m', name, '-p', 'Follow the request on stdin.']
  }
  if (process.platform !== 'darwin' || model.mode !== 'cli' || !Object.hasOwn(commands, model.provider) ||
      !name.trim() || name.startsWith('-')) throw new Error('지원하지 않는 편집 요청입니다.')
  await validate(cwd)
  signal.throwIfAborted()
  const [command, ...options] = commands[model.provider]
  const launch = await sandbox(command, cwd)
  signal.throwIfAborted()
  const chunks: Buffer[] = []
  let bytes = 0
  const limit = 4 * 1024 * 1024
  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.file, [...launch.args, ...options], {
      cwd, detached: true, env: launch.env, stdio: ['pipe', 'pipe', 'ignore']
    })
    const failure = new Error(launch.failureHint ?? '격리된 CLI 편집에 실패했습니다.')
    const stop = superviseGroup(child, signal)
    child.once('error', (error: NodeJS.ErrnoException) => {
      // Only an OS spawn failure without a PID proves that no edit started.
      reject(!child.pid && error.syscall?.startsWith('spawn ') && error.code === 'EAGAIN'
        ? Object.assign(failure, { code: 'SPAWN_NOT_STARTED' }) : failure)
    })
    child.once('close', code => {
      if (signal.aborted) reject(signal.reason)
      else if (code === 0 && child.stdin) resolve()
      else reject(failure)
    })
    // Keep draining after overflow. An edit may already have changed files.
    child.stdout?.on('error', () => { bytes = limit + 1 })
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= limit) chunks.push(chunk)
    })
    child.stdin?.on('error', stop)
    child.stdin?.end(prompt)
  })
  if (report && bytes <= limit) {
    try {
      const { tokens, breakdown } = parseCli(model.provider, Buffer.concat(chunks).toString('utf8'))
      report({ tokens, breakdown })
    } catch {
      // Missing telemetry must never trigger another edit.
    }
  }
  await validate(cwd)
  signal.throwIfAborted()
}
