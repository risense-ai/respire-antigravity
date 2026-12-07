#!/usr/bin/env node
async function checkAll() {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js >=22 is required');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const root = path.resolve(process.argv[2] || '.');
  const config = JSON.parse(await fs.readFile(path.join(root, 'repo-kit.json'), 'utf8'));
  if (config.maxLines !== 600) throw new Error('repo-kit.json: maxLines must be 600');
  const baselinePath = '.repo-kit-baseline.json';
  let baseline = {};
  if (config.ratchet) {
    baseline = JSON.parse(await fs.readFile(path.join(root, baselinePath), 'utf8'));
    for (const [name, count] of Object.entries(baseline)) {
      if (!Number.isInteger(count) || count <= 600 || name.includes('\\') ||
          path.isAbsolute(name) || name.split('/').includes('..')) {
        throw new Error(`Invalid baseline entry: ${name}`);
      }
    }
  }
  const ignored = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', '__pycache__', '.zig-cache', 'zig-out']);
  const failures = [];
  const seen = new Set();
  async function walk(directory, prefix = '') {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
      const relative = prefix + entry.name;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(file, relative + '/'); continue; }
      if (!entry.isFile() || relative === baselinePath) continue;
      const bytes = await fs.readFile(file);
      if (bytes.includes(0)) continue;
      const text = bytes.toString('utf8');
      const count = text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
      seen.add(relative);
      const limit = Object.hasOwn(baseline, relative) ? baseline[relative] : 600;
      if (count > limit) failures.push(`${relative}: ${count} lines exceeds ${limit}`);
      if (Object.hasOwn(baseline, relative) && count < baseline[relative]) {
        failures.push(`${relative}: lower or remove its baseline entry to ${count}`);
      }
      const allowCjk = relative === 'README.md' || /^(?:scripts|tests)\/[^/]+\.mjs$/.test(relative);
      if (!allowCjk && /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u.test(text)) {
        failures.push(`${relative}: non-English CJK text`);
      }
      if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(text)) failures.push(`${relative}: merge conflict marker`);
      if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(relative)) {
        for (const match of text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+).*$/gm)) {
          if (!/^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/.test(match[1])) {
            failures.push(`${relative}: action must use a 40-hex SHA: ${match[1]}`);
          }
        }
      }
    }
  }
  await walk(root);
  for (const name of Object.keys(baseline)) {
    if (!seen.has(name)) failures.push(`${name}: remove stale baseline entry`);
  }
  if (failures.length) throw new Error(failures.join('\n'));
  console.log('Repository checks passed.');
}
await checkAll();
