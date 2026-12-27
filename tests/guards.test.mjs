import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyZipUpdate, compareVersions, parseChecksums } from '../scripts/update.mjs';

// Keep receipts and temporary update installations inside this worktree.
mkdirSync('build', { recursive: true });
const testHome = mkdtempSync(join(process.cwd(), 'build', 'guard-home-'));
const originalEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR'].map(key => [key, process.env[key]]));
for (const key of Object.keys(originalEnv)) process.env[key] = testHome;
const { recallActivity, statusReceipt } = await import('../scripts/activity.mjs');
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testHome, { recursive: true, force: true });
});

test('repository guard', () => {
  const result = spawnSync(process.execPath, ['scripts/checks/check-all.mjs'], {
    encoding: 'utf8',
    shell: false,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('manifest and hook contract guard', () => {
  const manifest = JSON.parse(readFileSync('plugin.json', 'utf8'));
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

  const hooks = JSON.parse(readFileSync('hooks.json', 'utf8'));
  const entry = hooks['respire-memory'];
  assert.ok(entry?.SessionStart?.length);
  assert.ok(entry?.PreInvocation?.length);
  assert.ok(entry?.PostInvocation?.length);
  assert.ok(entry?.Stop?.length);

  const mcp = JSON.parse(readFileSync('mcp_config.json', 'utf8'));
  assert.ok(mcp?.mcpServers?.['respire-memory']?.command === 'node');

  for (const file of readdirSync('scripts')) {
    if (!file.endsWith('.mjs')) continue;
    const full = join('scripts', file);
    const syntax = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8', shell: false });
    assert.equal(syntax.status, 0, syntax.stderr);
    assert.ok(!readFileSync(full, 'utf8').includes('ephemeralMessage'), `${full} must not use ephemeralMessage`);
  }

  const hookSource = readFileSync(join('scripts', 'hook.mjs'), 'utf8');
  assert.ok(hookSource.includes("receipt('Remember'"));
  assert.ok(hookSource.includes("receipt('Update'"));
  assert.ok(readFileSync(join('scripts', 'activity.mjs'), 'utf8').includes('Respire · Used'));
});

test('activity and silent update notice guard', async () => {
  const silent = statusReceipt({ recall: null, save: null, update: null });
  assert.ok(silent.startsWith('Respire · Status\n\n'));
  assert.ok(!silent.includes('Update:'));

  const noticed = statusReceipt({
    recall: null,
    save: null,
    update: { current: '0.3.3', latest: '0.3.4' },
  });
  assert.ok(noticed.startsWith('Respire · Status\n\n'));
  assert.match(noticed, /Update: 发现新版本 v0\.3\.4（当前 v0\.3\.3），发送 \/respire-update 更新/);

  const tmpId = 'guard-test-' + Date.now();
  const actFile = join(homedir(), '.gemini', 'config', 'respire-antigravity', 'activity', tmpId + '.json');
  try {
    const res = await recallActivity(
      { id: tmpId, update: null },
      '已召回',
      [{ id: '12345678', title: 'Guard' }],
      'Respire recalled reference material.\n\n[12345678] Guard\nBody',
      '普通查询',
    );
    assert.equal(res.injectSteps.length, 1);
    const msg = res.injectSteps[0].systemMessage?.systemMessage;
    assert.ok(!('ephemeralMessage' in res.injectSteps[0]) && typeof msg === 'string');
    assert.ok(msg.startsWith('Respire · Recall\n\n'));
    assert.ok(msg.includes('Memory: 1 条正文'));
    assert.ok(msg.includes('Respire recalled reference material.'));
    assert.ok(msg.includes('<!-- Respire-Used:'));
    assert.ok(!msg.includes('Update:'));

    const empty = await recallActivity({ id: tmpId, update: null }, '无命中', [], '', '普通查询');
    assert.equal(empty.injectSteps.length, 1);
    assert.ok(empty.injectSteps[0].systemMessage?.systemMessage.startsWith('Respire · Recall\n\n'));
  } finally {
    rmSync(actFile, { force: true });
  }
});

test('update version and checksum guard', async () => {
  assert.equal(compareVersions('0.3.4', '0.3.3'), 1);
  assert.equal(compareVersions('0.10.0', '0.3.9'), 1);
  assert.equal(compareVersions('v0.3.3', '0.3.3'), 0);
  assert.equal(compareVersions('0.3.2', '0.3.3'), -1);
  assert.equal(compareVersions('0.3.3-beta.1', '0.3.3'), null);

  const digest = 'a'.repeat(64);
  assert.equal(parseChecksums(`${digest}  respire-antigravity-v0.3.3.zip\n`, 'respire-antigravity-v0.3.3.zip'), digest);
  assert.equal(parseChecksums(`${digest}  other.zip\n`, 'respire-antigravity-v0.3.3.zip'), null);

  const work = mkdtempSync(join(tmpdir(), 'respire-guard-'));
  try {
    const target = join(work, 'installed');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'plugin.json'), JSON.stringify({ name: 'respire-antigravity', version: '0.3.2' }));

    await assert.rejects(
      applyZipUpdate(
        target,
        {
          latest: '0.3.3',
          zipName: 'respire-antigravity-v0.3.3.zip',
          zipUrl: 'https://github.com/risense-ai/respire-antigravity/releases/download/v0.3.3/respire-antigravity-v0.3.3.zip',
          sumsUrl: 'https://github.com/risense-ai/respire-antigravity/releases/download/v0.3.3/SHA256SUMS',
        },
        async url => new Response(
          url.endsWith('SHA256SUMS') ? `${'0'.repeat(64)}  respire-antigravity-v0.3.3.zip\n` : Buffer.from('corrupt'),
          { status: 200 },
        ),
      ),
      /Checksum mismatch/,
    );
    assert.equal(JSON.parse(readFileSync(join(target, 'plugin.json'), 'utf8')).version, '0.3.2');
    assert.ok(!existsSync(join(target, 'scripts', 'hook.mjs')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
