import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() === true

export function resolveCodexExecutable(env = process.env) {
  const raw = typeof env.RESPIRE_CODEX_PATH === 'string' ? env.RESPIRE_CODEX_PATH.trim() : ''
  const lower = raw.toLowerCase()
  if (['0', 'false', 'off', 'none', 'disabled'].includes(lower)) return null
  if (raw && !['auto', '1', 'true'].includes(lower)) {
    if (!isAbsolute(raw)) throw new Error('RESPIRE_CODEX_PATH must be an absolute executable path or "auto" (or "off" to disable)')
    return raw
  }
  const runtimePath = typeof env.CODEX_APP_RUNTIME_CLI_PATH === 'string' ? env.CODEX_APP_RUNTIME_CLI_PATH.trim() : ''
  if (isAbsolute(runtimePath) && isFile(runtimePath)) return runtimePath
  const windows = process.platform === 'win32'
  for (const entry of (env.PATH || '').split(delimiter)) {
    const directory = entry.trim()
    if (!directory || !isAbsolute(directory)) continue
    for (const name of windows ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex']) {
      const candidate = join(directory, name)
      if (isFile(candidate)) return candidate
    }
  }
  if (windows) {
    let config
    try { config = readFileSync(join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), 'utf8') }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error
    }
    const configuredPath = config?.match(/^\s*CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/m)?.[1]
    if (configuredPath && isAbsolute(configuredPath) && isFile(configuredPath)) return configuredPath
  }
  return null
}

export function connectCodex({ cwd, signal, onRequest, onNotification, spawnProcess = spawn } = {}) {
  const executable = resolveCodexExecutable() || 'codex'
  const args = ['app-server', '--stdio', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps', '--disable', 'shell_tool', '--disable', 'unified_exec', '-c', 'mcp_servers={}', '-c', 'web_search="disabled"']
  const windows = process.platform === 'win32'
  // Only constant startup arguments go through cmd; conversation data uses JSON stdin.
  const wrapper = windows && (executable === 'codex' || /\.(?:cmd|bat)$/i.test(executable))
  const child = spawnProcess(wrapper ? (process.env.ComSpec || 'cmd.exe') : executable,
    wrapper ? ['/d', '/s', '/c', executable, ...args] : args,
    { cwd, windowsHide: true, detached: !windows, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  let sequence = 0
  let failure
  let closing = false
  let finishExit
  const exited = new Promise(resolve => { finishExit = resolve })
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  const fail = code => {
    failure ||= code
    for (const request of pending.values()) request.reject(Object.assign(new Error(failure), { method: request.method }))
    pending.clear()
  }
  const close = () => {
    fail('codex-closed')
    if (closing || child.exitCode !== null || child.signalCode !== null || !child.pid) return
    closing = true
    if (windows) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
    else {
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL') }
    }
  }
  const abort = () => { fail('cancelled'); close() }
  signal?.addEventListener('abort', abort, { once: true })
  child.stderr.resume()
  child.stdin.on('error', () => fail('codex-transport'))
  child.once('error', () => { fail('codex-unavailable'); finishExit() })
  child.once('close', () => {
    fail('codex-closed')
    signal?.removeEventListener('abort', abort)
    finishExit()
  })
  const input = createInterface({ input: child.stdout })
  input.on('line', line => {
    if (line.length > 32 * 1024 * 1024) { fail('codex-output-limit'); close(); return }
    let message
    try { message = JSON.parse(line) } catch { fail('codex-invalid-output'); close(); return }
    if (!message.method && message.id !== undefined && pending.has(message.id)) {
      const request = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) request.reject(Object.assign(new Error('codex-request-failed'), { method: request.method, rpcCode: message.error.code, cause: message.error }))
      else request.resolve(message.result)
    } else if (message.id !== undefined) {
      Promise.resolve().then(() => onRequest(message)).then(result => send({ id: message.id, result }), () => {
        send({ id: message.id, error: { code: -32601, message: 'Unsupported request' } })
      }).catch(() => fail('codex-transport'))
    } else {
      try { onNotification?.(message) } catch { fail('codex-invalid-event'); close() }
    }
  })
  if (signal?.aborted) abort()
  return {
    request(method, params) {
      if (failure) return Promise.reject(Object.assign(new Error(failure), { method }))
      return new Promise((resolve, reject) => {
        const id = ++sequence
        pending.set(id, { resolve, reject, method })
        send({ id, method, params })
      })
    },
    notify: (method, params = {}) => send({ method, params }),
    close,
    exited,
  }
}
