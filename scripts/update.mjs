import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const stateDir = join(homedir(), '.gemini', 'config', 'respire-antigravity');
const stateFile = join(stateDir, 'update.json');
const releaseApi = 'https://api.github.com/repos/risense-ai/respire-antigravity/releases/latest';
const repoDownloadPrefix = 'https://github.com/risense-ai/respire-antigravity/releases/download/';
const checkIntervalMs = 12 * 60 * 60 * 1000;
const bundleFiles = ['LICENSE', 'README.md', 'plugin.json', 'hooks.json', 'mcp_config.json', 'scripts'];

export const updateCommand = '/respire-update';

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  return match ? match.slice(1).map(Number) : null;
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function parseChecksums(text, filename) {
  if (typeof text !== 'string' || !filename) return null;
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([\da-f]{64})\s+\*?(.+)$/i);
    if (match && match[2].trim() === filename) return match[1].toLowerCase();
  }
  return null;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

async function writeState(state) {
  await mkdir(stateDir, { recursive: true });
  const temp = stateFile + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify(state) + '\n', { mode: 0o600 });
  await rename(temp, stateFile);
}

async function currentVersion(root = pluginRoot) {
  const manifest = JSON.parse(await readFile(join(root, 'plugin.json'), 'utf8'));
  if (!parseVersion(manifest.version)) throw new Error('Invalid plugin.json version');
  return manifest.version;
}

export async function availableUpdate(root = pluginRoot) {
  try {
    const [state, current] = await Promise.all([readState(), currentVersion(root)]);
    if (state?.latest && compareVersions(state.latest, current) > 0) {
      return { current, latest: state.latest };
    }
  } catch {}
  return null;
}

export async function scheduleUpdateCheck() {
  const state = await readState();
  if (Number.isFinite(state?.checkedAt) && Date.now() - state.checkedAt < checkIntervalMs) return;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'check'], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  child.unref();
}

async function checkLatest({ useEtag = false, timeoutMs = 15000 } = {}) {
  const previous = useEtag ? await readState() : null;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'respire-antigravity',
    ...(useEtag && previous?.etag ? { 'If-None-Match': previous.etag } : {}),
  };
  const response = await fetch(releaseApi, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 304) return { notModified: true, etag: previous?.etag, latest: previous?.latest };
  if (!response.ok) throw new Error('GitHub API HTTP ' + response.status);
  const data = await response.json();
  const tag = data?.tag_name;
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Invalid release tag');
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const zipName = `respire-antigravity-${tag}.zip`;
  const zipUrl = assets.find(asset => asset?.name === zipName)?.browser_download_url;
  const sumsUrl = assets.find(asset => asset?.name === 'SHA256SUMS')?.browser_download_url;
  return {
    notModified: false,
    etag: response.headers.get('etag') ?? undefined,
    latest: tag.slice(1),
    tag,
    zipName,
    zipUrl: typeof zipUrl === 'string' && zipUrl.startsWith(repoDownloadPrefix) ? zipUrl : null,
    sumsUrl: typeof sumsUrl === 'string' && sumsUrl.startsWith(repoDownloadPrefix) ? sumsUrl : null,
  };
}

async function extractZip(zipPath, extractDir) {
  if (process.platform === 'win32') {
    try {
      await execFileAsync('tar', ['-xf', zipPath, '-C', extractDir], { windowsHide: true, timeout: 30000 });
      return;
    } catch {
      await execFileAsync('powershell', [
        '-NoProfile', '-Command',
        'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force',
        zipPath, extractDir,
      ], { windowsHide: true, timeout: 30000 });
      return;
    }
  }
  await execFileAsync('unzip', ['-o', '-q', zipPath, '-d', extractDir], { timeout: 30000 });
}

export async function applyZipUpdate(root, info, fetchFn = fetch) {
  if (!info.zipUrl || !info.sumsUrl) throw new Error('Release assets incomplete');
  const temp = await mkdtemp(join(tmpdir(), 'respire-update-'));
  try {
    const [sumsRes, zipRes] = await Promise.all([
      fetchFn(info.sumsUrl, { headers: { 'User-Agent': 'respire-antigravity' }, signal: AbortSignal.timeout(15000) }),
      fetchFn(info.zipUrl, { headers: { 'User-Agent': 'respire-antigravity' }, signal: AbortSignal.timeout(30000) }),
    ]);
    if (!sumsRes.ok || !zipRes.ok) throw new Error('Download failed');
    const expected = parseChecksums(await sumsRes.text(), info.zipName);
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    const actual = createHash('sha256').update(zipBytes).digest('hex');
    if (!expected || actual !== expected) throw new Error('Checksum mismatch');

    const zipPath = join(temp, info.zipName);
    const extractDir = join(temp, 'out');
    await mkdir(extractDir, { recursive: true });
    await writeFile(zipPath, zipBytes);
    await extractZip(zipPath, extractDir);

    const nested = join(extractDir, 'respire-antigravity');
    const source = (await exists(join(nested, 'plugin.json'))) ? nested : extractDir;
    const manifest = JSON.parse(await readFile(join(source, 'plugin.json'), 'utf8'));
    JSON.parse(await readFile(join(source, 'hooks.json'), 'utf8'));
    JSON.parse(await readFile(join(source, 'mcp_config.json'), 'utf8'));
    if (manifest.version !== info.latest || !(await exists(join(source, 'scripts', 'hook.mjs')))) {
      throw new Error('Invalid extracted package');
    }
    for (const item of bundleFiles) {
      const from = join(source, item);
      if (await exists(from)) await cp(from, join(root, item), { recursive: true, force: true });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function runUpdate(root = pluginRoot) {
  let info;
  try {
    info = await checkLatest({ useEtag: false, timeoutMs: 15000 });
  } catch {
    return '检查更新失败，请检查网络连接。';
  }
  const current = await currentVersion(root);
  if (compareVersions(info.latest, current) <= 0) {
    await writeState({ checkedAt: Date.now(), etag: info.etag, latest: info.latest }).catch(() => {});
    return `当前已是最新版本（v${current}）。`;
  }

  if (await exists(join(root, '.git'))) {
    const git = (args, timeout = 30000) => execFileAsync('git', ['-C', root, ...args], { windowsHide: true, timeout });
    try {
      const { stdout } = await git(['status', '--porcelain'], 10000);
      if (stdout.trim()) return '插件目录存在未提交改动，已取消更新，请手动处理。';
      await git(['fetch', '--tags', 'origin']);
      await git(['pull', '--ff-only']);
    } catch {
      return 'Git 拉取更新失败，请检查插件目录状态与网络。';
    }
    const after = await currentVersion(root);
    await writeState({ checkedAt: Date.now(), etag: info.etag, latest: info.latest }).catch(() => {});
    if (compareVersions(after, current) <= 0) {
      return `远端已发布 v${info.latest}，但当前分支仍为 v${after}，请手动检查插件目录。`;
    }
    return `已从 v${current} 更新至 v${after}，下一轮消息即生效。`;
  }

  try {
    await applyZipUpdate(root, info);
  } catch (error) {
    return error.message === 'Checksum mismatch'
      ? '安装包校验失败，已取消更新。'
      : '下载或解压更新失败，请稍后重试。';
  }
  const after = await currentVersion(root);
  await writeState({ checkedAt: Date.now(), etag: info.etag, latest: info.latest }).catch(() => {});
  return `已从 v${current} 更新至 v${after}，下一轮消息即生效。`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv[2] === 'check') {
  const previous = (await readState()) ?? {};
  try {
    const info = await checkLatest({ useEtag: true, timeoutMs: 8000 });
    await writeState({
      checkedAt: Date.now(),
      etag: info.etag ?? previous.etag,
      latest: info.latest ?? previous.latest,
    });
  } catch {
    await writeState({ ...previous, checkedAt: Date.now() }).catch(() => {});
  }
}
