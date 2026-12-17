import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeError } from '../scripts/respire-runtime-client.mjs';
import { cleanQuery, createClient, formatRuntimeError, formatTitleBlock, isTaxonomyRoot, recallTitles, showMemory, workspaceProjectName } from '../scripts/openapi.mjs';

const ID_ROOT = 'b4eafaed-0000-4000-8000-000000000001';
const ID_HIT1 = '11111111-2222-4333-8444-555555555551';
const ID_HIT2 = '22222222-2222-4333-8444-555555555552';
const ID_SECRET = '33333333-2222-4333-8444-555555555553';

function startMockRuntime(handler) {
  return new Promise(resolve => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      await handler(req, res, body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

test('cleanQuery strips conversational fillers and enriches short deictic turns', () => {
  const cleaned = cleanQuery('目前请问帮我分析一下 respire-antigravity 召回关键词不对怎么回事');
  assert.ok(!cleaned.includes('请问'));
  assert.ok(!cleaned.includes('帮我'));
  assert.ok(cleaned.includes('respire-antigravity'));

  const enriched = cleanQuery('继续按这个改', '把 respire-antigravity 的 PreInvocation 切到 OpenAPI');
  assert.ok(enriched.includes('respire-antigravity'));
  assert.ok(enriched.includes('PreInvocation'));

  const noLeak = cleanQuery('继续按这个改', 'token: ghp_1234567890abcdef123456 respire-antigravity');
  assert.equal(noLeak, '继续按这个改');

  const withProject = cleanQuery('从看板获取问题给我列出来', '', 'lc-NT');
  assert.ok(withProject.startsWith('lc-NT '));

  const noDupProject = cleanQuery('lc-NT 看板问题', '', 'lc-NT');
  assert.equal(noDupProject, 'lc-NT 看板问题');

  const noSubstringSkip = cleanQuery('wait for response', '', 'ai');
  assert.equal(noSubstringSkip, 'ai wait for response');

  const noSecretProject = cleanQuery('继续', '', 'token: ghp_1234567890abcdef123456');
  assert.equal(noSecretProject, '继续');

  assert.equal(cleanQuery('帮我看看'), '帮我看看');
});

test('workspaceProjectName extracts clean project names and rejects generic/unsafe paths', () => {
  assert.equal(workspaceProjectName({ cwd: 'D:\\sources\\repos\\lc-NT\\' }), 'lc-NT');
  assert.equal(workspaceProjectName({ workspaceRoot: '/home/dev/my-app' }), 'my-app');
  assert.equal(workspaceProjectName({ workspaceFolders: [{ uri: 'file:///D:/repos/awesome-tool' }] }), 'awesome-tool');
  assert.equal(workspaceProjectName({ cwd: 'C:\\Users\\tb16p\\Desktop', workspaceFolders: [{ uri: 'file:///D:/repos/real-proj' }] }), 'real-proj');
  assert.equal(workspaceProjectName({ cwd: 'C:\\Users\\tb16p\\Desktop' }), '');
  assert.equal(workspaceProjectName({ cwd: '/tmp/workspace' }), '');
  assert.equal(workspaceProjectName({ cwd: 'D:\\plugins\\respire-antigravity' }), '');
  assert.equal(workspaceProjectName({ cwd: 'C:\\' }), '');
  assert.equal(workspaceProjectName({}), '');
});

test('recallActivity uses compact single-line Memory header in titles mode', () => {
  const work = mkdtempSync(join(tmpdir(), 'respire-compact-'));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { recallActivity } from './scripts/activity.mjs';
      const res = await recallActivity(
        { id: 'compact-test', update: null },
        '已召回标题',
        [{ id: '12345678', title: 'Compact Title' }],
        'Respire recalled title candidates.\\n- [0.60] Compact Title (id: 12345678, full_id: 12345678-0000-4000-8000-000000000001)',
        '查询',
        { mode: 'titles' },
      );
      const msg = res.injectSteps[0].systemMessage.systemMessage;
      assert.ok(msg.includes('Memory: 1 条候选\\n\\nRespire recalled title candidates.'));
      assert.ok(!msg.includes('Memory: 1 条候选\\n- 12345678'));
      assert.ok(msg.includes('<!-- Respire-Used:'));
    `;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: work, USERPROFILE: work },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('isTaxonomyRoot identifies pure category roots', () => {
  assert.equal(isTaxonomyRoot({ parent_id: '', title: '编程开发', content: '编程开发：编程开发之事：代码项目、技术栈。' }), true);
  assert.equal(isTaxonomyRoot({ parent_id: ID_ROOT, title: '编程开发', content: '编程开发：具体子记忆' }), false);
  assert.equal(isTaxonomyRoot({ parent_id: '', title: 'OpenAPI 迁移', content: '【前因】需要从 CLI 迁移到 OpenAPI v1。' }), false);
});

test('recallTitles uses OpenAPI v1, filters taxonomy roots & secrets, and showMemory resolves cached/full IDs', async () => {
  let recallPayload = null;
  const mock = await startMockRuntime((req, res, body) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/health') {
      return res.end(JSON.stringify({ status: 'ready', instance_id: 'inst-1', capabilities: ['openapi.v1'] }));
    }
    if (req.url === '/v1/status/light') {
      return res.end(JSON.stringify({ workspace_mode: 'normal' }));
    }
    if (req.url === '/v1/memories/recall') {
      recallPayload = body;
      return res.end(JSON.stringify({
        hits: [
          { score: 0.91, memory: { id: ID_ROOT, parent_id: '', title: '编程开发', content: '编程开发：编程开发之事：代码项目。' } },
          { score: 0.88, memory: { id: ID_SECRET, parent_id: ID_ROOT, title: '凭据', content: 'api_key: sk-1234567890abcdef123456' } },
          { score: 0.82, memory: { id: ID_HIT1, parent_id: ID_ROOT, title: 'OpenAPI v1 召回契约', content: '使用 POST /v1/memories/recall' } },
          { score: 0.75, memory: { id: ID_HIT2, parent_id: ID_ROOT, title: '标题档注入规范', content: '只注入标题与短 ID' } },
        ],
      }));
    }
    if (req.url === `/v1/memories/${ID_HIT1}`) {
      return res.end(JSON.stringify({ id: ID_HIT1, title: 'OpenAPI v1 召回契约', content: '正文：POST /v1/memories/recall' }));
    }
    if (req.url.startsWith('/v1/memories/resolve')) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'not_found' }));
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    const client = createClient({ port: mock.port, token: 'test-token' });
    const { off, hits } = await recallTitles(client, 'OpenAPI recall', { limit: 5 });
    assert.equal(off, false);
    assert.deepEqual(recallPayload, { query: 'OpenAPI recall', top_k: 10, related: false });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].fullId, ID_HIT1);
    assert.equal(hits[1].fullId, ID_HIT2);

    const block = formatTitleBlock(hits);
    assert.ok(block.includes('[0.82] OpenAPI v1 召回契约'));
    assert.ok(block.includes(`full_id: ${ID_HIT1}`));

    const cache = new Map([[ID_HIT1.slice(0, 8), ID_HIT1], ['aaaaaaaa', 'AMBIGUOUS']]);
    const mem = await showMemory(client, ID_HIT1.slice(0, 8), cache);
    assert.equal(mem.content, '正文：POST /v1/memories/recall');

    await assert.rejects(() => showMemory(client, 'aaaaaaaa', cache), /前缀碰撞/);
  } finally {
    await mock.close();
  }
});

test('formatRuntimeError returns explicit Chinese start-Runtime reminders', () => {
  const client = createClient({ port: 15169, token: 't' });
  assert.match(formatRuntimeError(new RuntimeError('transport_error', 'down'), client), /请先启动 Respire Runtime/);
  assert.match(formatRuntimeError(new RuntimeError('timeout', 'slow'), client), /超时.*Runtime 正在运行/);
  assert.match(formatRuntimeError(new RuntimeError('http_error', 'unauth', 401), client), /鉴权失败.*Runtime 已启动/);
  assert.match(formatRuntimeError(new RuntimeError('http_error', 'unavail', 503), client), /尚未就绪.*启动并解锁 Runtime/);
});

test('recallTitles rejects non-ready health and malformed responses with explicit errors', async () => {
  let healthStatus = 'starting';
  const mock = await startMockRuntime((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/health') {
      return res.end(JSON.stringify({ status: healthStatus, instance_id: 'inst-3', capabilities: ['openapi.v1'] }));
    }
    if (req.url === '/v1/status/light') {
      return res.end(JSON.stringify({ workspace_mode: 'normal' }));
    }
    if (req.url === '/v1/memories/recall') {
      return res.end(JSON.stringify({ unexpected: true }));
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    const client = createClient({ port: mock.port, token: 'test-token' });
    await assert.rejects(
      () => recallTitles(client, 'test query'),
      err => /尚未就绪/.test(formatRuntimeError(err, client)),
    );
    healthStatus = 'ready';
    await assert.rejects(
      () => recallTitles(client, 'test query'),
      err => /invalid_response/.test(formatRuntimeError(err, client)),
    );
  } finally {
    await mock.close();
  }
});

test('mcp-server serves respire_recall, respire_show, and explicit Runtime-down errors over stdio', async () => {
  const mock = await startMockRuntime((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/health') {
      return res.end(JSON.stringify({ status: 'ready', instance_id: 'inst-2', capabilities: ['openapi.v1'] }));
    }
    if (req.url === '/v1/status/light') {
      return res.end(JSON.stringify({ workspace_mode: 'normal' }));
    }
    if (req.url === '/v1/memories/recall') {
      return res.end(JSON.stringify({
        hits: [{ score: 0.9, memory: { id: ID_HIT1, parent_id: ID_ROOT, title: 'MCP 测试标题', content: 'MCP 测试正文' } }],
      }));
    }
    if (req.url === `/v1/memories/${ID_HIT1}`) {
      return res.end(JSON.stringify({ id: ID_HIT1, title: 'MCP 测试标题', content: 'MCP 测试正文' }));
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const dataDir = mkdtempSync(join(tmpdir(), 'respire-mcp-test-'));
  mkdirSync(join(dataDir, 'runtime'), { recursive: true });
  writeFileSync(join(dataDir, 'runtime', 'token'), 'test-token');

  const child = spawn(process.execPath, ['scripts/mcp-server.mjs'], {
    env: { ...process.env, RSRS_RPC_PORT: String(mock.port), RSRS_RPC_TOKEN: 'test-token', RSRS_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const replies = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });

  const waitFor = async count => {
    for (let i = 0; i < 50; i++) {
      if (replies.length >= count) return;
      await new Promise(r => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for ${count} MCP replies, got ${replies.length}`);
  };

  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'respire_recall', arguments: { query: 'MCP 测试' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'respire_show', arguments: { id: ID_HIT1.slice(0, 8) } } }) + '\n');
    await waitFor(4);

    assert.equal(replies[0].result.serverInfo.name, 'respire-memory');
    assert.deepEqual(replies[1].result.tools.map(t => t.name), ['respire_recall', 'respire_show', 'respire_chain', 'respire_query_log_mark']);
    assert.ok(replies[2].result.content[0].text.includes('MCP 测试标题'), JSON.stringify(replies[2]));
    assert.ok(replies[3].result.content[0].text.includes('MCP 测试正文'), JSON.stringify(replies[3]));

    await mock.close();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'respire_recall', arguments: { query: 'offline' } } }) + '\n');
    await waitFor(5);
    assert.equal(replies[4].result.isError, true);
    assert.match(replies[4].result.content[0].text, /请先启动 Respire Runtime/);
  } finally {
    child.kill();
    await mock.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('chainMemory and markQueryLog route and validate M18 payloads', async () => {
  const reqId = '11111111-1111-4111-8111-111111111111';
  const memId = '22222222-2222-4222-8222-222222222222';
  const { chainMemory, markQueryLog, createClient } = await import('../scripts/openapi.mjs');
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    calls.push({ method: req.method, url: req.url, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/health') {
      return res.end(JSON.stringify({ status: 'ready', instance_id: 'i1', account_id: 'a1', generation: 1, capabilities: [] }));
    }
    if (req.url === `/v1/memories/${memId}`) {
      return res.end(JSON.stringify({ id: memId, title: 't', content: 'c' }));
    }
    if (req.url === `/v1/memories/${memId}/chain?depth=3`) {
      return res.end(JSON.stringify({ root: memId, nodes: [] }));
    }
    if (req.url === '/v1/query-log/mark') {
      return res.end(JSON.stringify({ ok: true }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const client = createClient({ url: `http://127.0.0.1:${addr.port}`, token: 't' });
    const chain = await chainMemory(client, memId, 3);
    assert.equal(chain.root, memId);
    await markQueryLog(client, { request_id: reqId, ids: [memId], good: true });
    const markCall = calls.find(c => c.url === '/v1/query-log/mark');
    assert.equal(markCall.body.request_id, reqId);
    assert.equal(markCall.body.source, 'model');
    await assert.rejects(markQueryLog(client, { request_id: 'last', ids: [memId], good: true }), e => e.code === 'invalid_arguments');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
