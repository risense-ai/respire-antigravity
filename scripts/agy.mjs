import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const isFile = path => {
  try { return statSync(path).isFile(); } catch { return false; }
};

export function resolveAgyExecutable(env = process.env) {
  const raw = typeof env.RESPIRE_AGY_PATH === 'string' ? env.RESPIRE_AGY_PATH.trim() : '';
  const mode = raw.toLowerCase();
  if (['0', 'false', 'off', 'none', 'disabled'].includes(mode)) return null;
  if (raw && !['auto', '1', 'true'].includes(mode)) {
    if (!isAbsolute(raw) || !isFile(raw)) throw new Error('RESPIRE_AGY_PATH must be an absolute path to an existing file');
    return raw;
  }
  const windows = process.platform === 'win32';
  const names = windows ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const candidates = (env.PATH ?? '').split(delimiter).map(dir => dir.trim()).filter(isAbsolute)
    .flatMap(dir => names.map(name => join(dir, name)));
  if (windows && env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA)) {
    candidates.push(join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
      join(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'bin', 'agy.exe'));
  }
  if (!windows) candidates.push(join(env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir(), '.local', 'bin', 'agy'));
  return candidates.find(isFile) ?? null;
}

export function resolveAgyModel(env = process.env) {
  return env.RESPIRE_AGY_MODEL?.trim() || 'gemini-4-hydrogen-low';
}

// cmd receives one quoted command line. Escape its metacharacters rather than enabling shell:true.
function launch(executable, args, options, spawnProcess) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) {
    return spawnProcess(executable, args, options);
  }
  if ([executable, ...args].some(value => /[\r\n]/.test(value))) {
    throw new Error('Windows batch arguments must use single-line JSON encoding');
  }
  const escapeMeta = value => value.replace(/([()[\]%!^"`<>&|;, *?])/g, '^$1');
  const quote = value => escapeMeta(escapeMeta('"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"'));
  const command = [escapeMeta(executable), ...args.map(quote)].join(' ');
  return spawnProcess(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + command + '"'],
    { ...options, detached: false, windowsVerbatimArguments: true });
}

function killTree(child, spawnProcess) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawnProcess('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => {});
    killer.unref();
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL');
    }
  }
}

async function cleanup(executable, id, cwd, spawnProcess) {
  try {
    const child = launch(executable, ['conversations', 'clean', '--yes', id],
      { cwd, detached: true, windowsHide: true, stdio: 'ignore' }, spawnProcess);
    await new Promise(resolve => {
      const timer = setTimeout(() => { killTree(child, spawnProcess); resolve(); }, 10000);
      const done = () => { clearTimeout(timer); resolve(); };
      child.once('error', done);
      child.once('close', done);
      child.unref();
    });
  } catch { /* Conversation cleanup is best effort and never changes the write outcome. */ }
}

export async function runAgyArchive({ executable, model, prompt, outputSchema, bridgeUrl, bridgeToken,
  cwd, signal, spawnProcess = spawn }) {
  const settings = JSON.stringify({ permissions: {
    allow: ['mcp(respire-antigravity_respire-memory/*)', 'mcp(respire-memory/*)'],
  } });
  const args = ['--no-server', '--sandbox', '--settings', settings, '-p', prompt, '--model', model,
    '--effort', 'low', '--output-format', 'json', '--json-schema', JSON.stringify(outputSchema), '--print-timeout', '220s'];
  let conversationId, stderr = Buffer.alloc(0);
  try {
    signal?.throwIfAborted();
    const child = launch(executable, args, { cwd, detached: process.platform !== 'win32', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, RESPIRE_ARCHIVE_WORKER: '1',
        RESPIRE_ARCHIVE_BRIDGE_URL: bridgeUrl, RESPIRE_ARCHIVE_BRIDGE_TOKEN: bridgeToken } }, spawnProcess);
    const chunks = [];
    let size = 0, failure;
    const abort = () => { failure = signal.reason; killTree(child, spawnProcess); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size <= 4 * 1024 * 1024) chunks.push(chunk);
      else if (!failure) { failure = new Error('Agy stdout exceeds 4 MB'); killTree(child, spawnProcess); }
    });
    child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk]).subarray(-4096); });
    try {
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (failure) throw failure;
      const output = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      conversationId = output.conversation_id;
      if (code !== 0 || output.status !== 'SUCCESS') throw new Error('Agy archive did not succeed');
      let structured = output.structured_output;
      if (!structured) {
        const response = output.response?.trim();
        structured = JSON.parse(response?.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? response);
      }
      return { structured_output: structured, conversation_id: conversationId,
        duration_seconds: output.duration_seconds, stderrTail: stderr.toString('utf8') };
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  } catch (error) {
    error.stderrTail = stderr.toString('utf8');
    throw error;
  } finally {
    if (typeof conversationId === 'string' && uuid.test(conversationId)) {
      await cleanup(executable, conversationId, cwd, spawnProcess);
    }
  }
}
