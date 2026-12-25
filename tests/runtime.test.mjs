import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { delimiter, join } from 'node:path';
import { Runtime } from '../scripts/runtime.mjs';
import { entry, save, secret } from '../scripts/memory.mjs';
import { resolveCodexExecutable } from '../scripts/codex.mjs';

const parentId = '12345678-1234-1234-1234-123456789abc';
const memoryId = 'abcdef01-1234-1234-1234-123456789abc';
const content = 'The project uses authenticated Runtime HTTP requests.';
const payload = { title: content, content, importance: 'important', parent_id: parentId };

async function fixture(t, options = {}) {
  await mkdir('build', { recursive: true });
  const root = await mkdtemp(join(process.cwd(), 'build', 'runtime-test-'));
  const requests = [];
  const health = { status: 'ready', capabilities: ['openapi.v1'], instance_id: 'fixture-instance',
    account_id: 'fixture-account', generation: 1, data_dir: root, store_ready: true, workspace_mode: 'normal' };
  const parent = { id: parentId, title: 'Project decisions', content: 'Established project facts.' };
  let stored;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    requests.push({ method: request.method, path: request.url, auth: request.headers.authorization, body });
    const reply = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/v1/health') return reply(health, options.healthStatus ?? 200);
    if (request.headers.authorization !== 'Bearer fixture-credential') return reply({}, 401);
    switch (new URL(request.url, 'http://fixture').pathname) {
      case '/v1/prompt': return reply({ instructions: 'Review policy, candidates, and parent before writing.' });
      case '/v1/agent-config': return reply(options.config ?? {}, options.configStatus ?? 200);
      case '/v1/taxonomy': return reply({ categories: [{ id: parentId, title: parent.title }] });
      case '/v1/memories/recall': return reply({ hits: [{ memory: parent, score: 0.9 }] });
      case '/v1/memories/candidates': return reply({ merge: options.merge ?? [], parent: [], ...options.review });
      case '/v1/memories':
        if (options.writeStatus && options.writeStatus < 500) return reply({}, options.writeStatus);
        stored = body.importance === 'trivial'
          ? { ...body, id: memoryId, title: 'Daily diary', content: 'Daily diary\n' + body.content }
          : { ...payload, ...body, id: memoryId };
        if (options.writeStatus) return reply({}, options.writeStatus);
        if (options.dropWrite) return request.socket.destroy();
        if (options.stallWrite) return;
        return reply(stored, 201);
      case '/v1/memories/' + parentId: return reply({ ...parent, ...options.parent });
      case '/v1/memories/' + memoryId: return reply(stored ?? { ...payload, id: memoryId });
      default:
        if (request.url.startsWith('/v1/memories/resolve?')) return reply({ id: parentId });
        if (request.url.startsWith('/v1/memories/receipts/')) return reply({
          operation_id: stored?.operation_id, idempotency_key: stored?.idempotency_key,
          outcome: 'committed', memory_id: memoryId, committed_at: '2026-12-12T00:00:00Z',
          ...options.receipt,
        }, options.receiptStatus ?? 200);
        return reply({}, 404);
    }
  });
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  await mkdir(join(root, 'runtime'));
  await writeFile(join(root, 'runtime', 'endpoint.json'), JSON.stringify({ url, instance_id: health.instance_id }));
  await writeFile(join(root, 'runtime', 'token'), 'fixture-credential\n');
  const runtime = new Runtime({ mainDataDir: root, env: { RSRS_RPC_PORT: new URL(url).port },
    timeouts: { health: 1000, recall: 1000, write: 1000 } });
  await runtime.bind();
  return { runtime, health, requests, root };
}

async function hook(root, event) {
  if (!event.transcriptPath) {
    const transcriptPath = join(root, 'transcript.jsonl');
    await writeFile(transcriptPath, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0,
      created_at: '2026-12-12T00:00:00Z', content: '<USER_REQUEST>\n' + event.lastUserInput + '\n</USER_REQUEST>' }) + '\n');
    event = { ...event, transcriptPath, initialNumSteps: 1 };
  }
  const endpoint = JSON.parse(await readFile(join(root, 'runtime', 'endpoint.json'), 'utf8'));
  const env = { ...process.env, RSRS_DATA_DIR: root, RSRS_RPC_PORT: new URL(endpoint.url).port,
    USERPROFILE: root, HOME: root };
  delete env.RSRS_RPC_TOKEN;
  const child = spawn(process.execPath, ['scripts/hook.mjs', 'pre'], { env, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  child.stdin.end(JSON.stringify(event));
  await done;
  return JSON.parse(stdout);
}

test('discovers endpoint metadata and authenticates native REST reads', async t => {
  const { runtime, requests } = await fixture(t);
  const recalled = await runtime.recall({ query: 'project decisions', top_k: 5 });
  assert.equal(recalled.hits[0].memory.id, parentId);
  assert.equal((await entry(runtime, parentId.slice(0, 8))).id, parentId);
  const recall = requests.find(row => row.path === '/v1/memories/recall');
  assert.deepEqual(recall.body, { query: 'project decisions', top_k: 5 });
  assert.ok(requests.every(row => row.path.startsWith('/v1/') && row.auth === 'Bearer fixture-credential'));
});

test('save checks policy over HTTP, sends guarded JSON, and verifies read-back', async t => {
  const { runtime, requests } = await fixture(t);
  const verified = [];
  assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'operation-save', {
    onVerified: id => verified.push(id),
  }), /已写入并回读核验/);
  assert.deepEqual(verified, [memoryId]);
  const write = requests.find(row => row.method === 'POST' && row.path === '/v1/memories');
  assert.deepEqual(write.body, { ...payload, operation_id: 'operation-save', idempotency_key: 'operation-save',
    expected_scope: runtime.scope });
  assert.deepEqual(requests.filter(row => ['/v1/prompt', '/v1/agent-config', '/v1/taxonomy'].includes(row.path))
    .map(row => row.path), ['/v1/prompt', '/v1/agent-config', '/v1/taxonomy']);
});

test('Codex resolution defaults to auto discovery and honors Windows config, overrides and opt-out', async t => {
  const { root } = await fixture(t);
  const executable = join(root, process.platform === 'win32' ? 'codex.exe' : 'codex');
  await writeFile(executable, 'fixture');
  const env = { CODEX_HOME: root, PATH: '' };
  await writeFile(join(root, 'config.toml'), '  CODEX_CLI_PATH = \'' + executable + '\'\n');
  assert.equal(resolveCodexExecutable(env), process.platform === 'win32' ? executable : null);
  const missing = join(root, 'missing');
  const emptyHome = join(root, 'empty');
  await mkdir(emptyHome);
  const onPath = { CODEX_HOME: emptyHome, PATH: root };
  assert.equal(resolveCodexExecutable(onPath), executable);
  for (const setting of ['', ' ', 'auto', 'AUTO', '1', 'true']) {
    assert.equal(resolveCodexExecutable({ ...onPath, RESPIRE_CODEX_PATH: setting }), executable);
  }
  assert.equal(resolveCodexExecutable({ ...onPath, PATH: '.' + delimiter + missing }), null);
  assert.equal(resolveCodexExecutable({ ...onPath, PATH: '.' + delimiter + root }), executable);
  await mkdir(join(emptyHome, process.platform === 'win32' ? 'codex.exe' : 'codex'));
  assert.equal(resolveCodexExecutable({ ...onPath, PATH: emptyHome }), null);
  assert.equal(resolveCodexExecutable({ ...onPath, PATH: ' ' + root + ' ' }), executable);
  const isolated = { CODEX_HOME: emptyHome, PATH: '' };
  assert.equal(resolveCodexExecutable({ ...isolated, CODEX_APP_RUNTIME_CLI_PATH: ' ' + executable + ' ' }), executable);
  assert.equal(resolveCodexExecutable({ ...isolated, RESPIRE_CODEX_PATH: ' ' + executable + ' ' }), executable);
  for (const disabled of ['0', 'false', ' FALSE ', ' OFF ', 'none', 'disabled']) {
    assert.equal(resolveCodexExecutable({ ...onPath, CODEX_APP_RUNTIME_CLI_PATH: executable, RESPIRE_CODEX_PATH: disabled }), null);
  }
  assert.throws(() => resolveCodexExecutable({ ...env, RESPIRE_CODEX_PATH: './codex' }),
    /RESPIRE_CODEX_PATH must be an absolute executable path or "auto"/);
  assert.equal(resolveCodexExecutable({ ...env, RESPIRE_CODEX_PATH: 'true', CODEX_APP_RUNTIME_CLI_PATH: join(root, 'missing') }),
    process.platform === 'win32' ? executable : null);
});

for (const score of [0.52, 0.75, 0.82, undefined]) {
  test('save distinguishes broad and near-duplicate candidates: ' + score, async t => {
    const { runtime, requests } = await fixture(t, { merge: [{ entry: { id: parentId }, score }] });
    const result = await save(runtime, '[parent=' + parentId + '] ' + content, 'similarity');
    assert.match(result, score < 0.75 ? /已写入并回读核验/ : /相似记忆需要人工选择/);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, score < 0.75 ? 1 : 0);
    assert.ok(requests.some(row => row.path === '/v1/memories/' + parentId));
  });
}

test('save forwards candidate review sessions and tokens', async t => {
  const { runtime, requests } = await fixture(t, { merge: [{ entry: { id: parentId }, score: 0.52 }],
    review: { review_session: ' session /+ ', review_token: 'fixture-review' } });
  assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'review'), /已写入并回读核验/);
  assert.ok(requests.some(row => row.path === '/v1/memories/' + parentId + '?review_session=session%20%2F%2B'));
  assert.equal(requests.find(row => row.path === '/v1/memories').body.review_token, 'fixture-review');
});

test('trivial save writes a daily diary without a title, parent or taxonomy', async t => {
  const { runtime, requests } = await fixture(t);
  const verified = [];
  assert.match(await save(runtime, content, 'diary', { importance: 'trivial', onVerified: id => verified.push(id) }),
    /已写入并回读核验/);
  assert.deepEqual(verified, [memoryId]);
  assert.deepEqual(requests.find(row => row.path === '/v1/memories').body, { content, importance: 'trivial',
    operation_id: 'diary', idempotency_key: 'diary', expected_scope: runtime.scope });
  assert.ok(!requests.some(row => ['/v1/taxonomy', '/v1/memories/candidates'].includes(row.path)));
});

test('trivial saves enforce account policy and preserve uncertain-write handling', async t => {
  const options = { config: { readonly: true }, dropWrite: true, receiptStatus: 404 };
  const { runtime, requests } = await fixture(t, options);
  assert.match(await save(runtime, content, 'diary-policy', { importance: 'trivial' }), /未允许写入/);
  assert.ok(!requests.some(row => row.method === 'POST'));
  options.config = {};
  const verified = [];
  assert.match(await save(runtime, content, 'diary-uncertain', { importance: 'trivial',
    onVerified: id => verified.push(id) }), /写入结果未知/);
  assert.deepEqual(verified, []);
  assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
});

for (const config of [{ readonly: true }, { memory_off: true }]) {
  test('account policy blocks saves: ' + Object.keys(config)[0], async t => {
    const { runtime, requests } = await fixture(t, { config });
    assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'blocked'), /未允许写入/);
    assert.ok(!requests.some(row => row.method === 'POST'));
  });
}

test('agent configuration errors fail closed', async t => {
  const { runtime, requests } = await fixture(t, { configStatus: 403 });
  await assert.rejects(save(runtime, content, 'blocked'), { code: 'http_error', status: 403 });
  assert.ok(!requests.some(row => row.method === 'POST'));
});

test('duplicate candidates are read and verified without a new write', async t => {
  const { runtime, requests } = await fixture(t, { merge: [{ entry: { id: memoryId }, score: 1 }] });
  assert.match(await save(runtime, content, 'duplicate'), /已存在并核验/);
  assert.ok(!requests.some(row => row.path === '/v1/memories'));
});

test('account switch rejects writes before submission', async t => {
  const { runtime, health, requests } = await fixture(t);
  health.generation++;
  await assert.rejects(runtime.remember(payload, 'scope-change'), { code: 'scope_mismatch' });
  assert.ok(!requests.some(row => row.path === '/v1/memories'));
  assert.ok(!requests.some(row => row.path.includes('/receipts/')));
});

test('background expected scope rejects a different discovered account', async t => {
  const { root, runtime } = await fixture(t);
  const other = new Runtime({ mainDataDir: root, env: runtime.env, expectedScope: { ...runtime.scope, account_id: 'other' } });
  await assert.rejects(other.bind(), { code: 'scope_mismatch' });
});

test('a lost write response is resolved by one GET receipt without resubmission', async t => {
  const { runtime, requests } = await fixture(t, { dropWrite: true });
  assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'lost-response'), /已写入并回读核验/);
  assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
  const receipts = requests.filter(row => row.path.includes('/receipts/'));
  assert.deepEqual(receipts.map(row => [row.method, row.path]), [['GET', '/v1/memories/receipts/lost-response']]);
});

for (const receipt of [{ operation_id: 'different' }, { idempotency_key: 'different' }, { outcome: 'pending' }]) {
  test('rejects a mismatched receipt: ' + Object.keys(receipt)[0], async t => {
    const { runtime, requests } = await fixture(t, { dropWrite: true, receipt });
    await assert.rejects(runtime.remember(payload, 'lost-response'), /receipt identity mismatch/);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
  });
}

test('a missing receipt leaves the write outcome explicitly unknown', async t => {
  const { runtime, requests } = await fixture(t, { dropWrite: true, receiptStatus: 404 });
  const verified = [];
  assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'missing-receipt', {
    onVerified: id => verified.push(id),
  }), /写入结果未知.*missing-receipt/);
  assert.deepEqual(verified, []);
  assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
});

for (const status of [400, 401, 403, 422]) {
  test('HTTP ' + status + ' is a definite save rejection and hook replay can retry', async t => {
    const options = { writeStatus: status };
    const { runtime, root, requests } = await fixture(t, options);
    await assert.rejects(save(runtime, '[parent=' + parentId + '] ' + content, 'denied'), {
      code: 'http_error', status,
    });
    const event = { invocationNum: 0, lastUserInput: 'remember: [parent=' + parentId + '] ' + content,
      conversationId: 'denied' };
    const response = await hook(root, event);
    assert.match(response.injectSteps[0].systemMessage.systemMessage, /未写入/);
    assert.doesNotMatch(response.injectSteps[0].systemMessage.systemMessage, /写入结果未知/);
    const claims = join(root, '.gemini', 'config', 'respire-antigravity', 'operations');
    assert.deepEqual(await readdir(claims), []);
    assert.ok(!requests.some(row => row.path.includes('/receipts/')));
    options.writeStatus = undefined;
    assert.match((await hook(root, event)).injectSteps[0].systemMessage.systemMessage, /已写入并回读核验/);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 3);
    assert.equal((await readdir(claims)).length, 1);
  });
}

for (const code of ['scope_mismatch', 'contains_secret', 'invalid_target', 'auth_required',
  'transport_error', 'timeout', 'aborted']) {
  test('pre-submission ' + code + ' propagates without uncertainty or receipt lookup', async t => {
    const { runtime, requests } = await fixture(t);
    runtime.write = async () => { throw Object.assign(new Error('Rejected before submission'), { code }); };
    await assert.rejects(save(runtime, '[parent=' + parentId + '] ' + content, 'preflight'), error => {
      assert.equal(error.code, code);
      assert.notEqual(error.writeUncertain, true);
      return true;
    });
    assert.ok(!requests.some(row => row.path === '/v1/memories' || row.path.includes('/receipts/')));
  });
}

test('HTTP 503 from the preflight health check is not an uncertain write', async t => {
  const options = {};
  const { runtime, requests } = await fixture(t, options);
  options.healthStatus = 503;
  await assert.rejects(runtime.remember(payload, 'preflight-health'), error => {
    assert.equal(error.status, 503);
    assert.equal(error.writeSubmitted, false);
    assert.notEqual(error.writeUncertain, true);
    return true;
  });
  assert.ok(!requests.some(row => row.path === '/v1/memories' || row.path.includes('/receipts/')));
});

test('an already aborted request is rejected before write submission', async t => {
  const { runtime, requests } = await fixture(t);
  runtime.signal = AbortSignal.abort();
  await assert.rejects(runtime.remember(payload, 'preflight-abort'), { code: 'aborted' });
  assert.ok(!requests.some(row => row.path === '/v1/memories' || row.path.includes('/receipts/')));
});

test('a scope change during receipt recovery preserves the submitted write uncertainty', async t => {
  const { runtime, health, requests } = await fixture(t, { dropWrite: true });
  const send = runtime._send.bind(runtime);
  runtime._send = async (...args) => {
    try { return await send(...args); }
    finally { if (args[1] === '/v1/memories' && args[2] === 'POST') health.generation++; }
  };
  assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'switched'), /写入结果未知/);
  assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
  assert.ok(!requests.some(row => row.path.includes('/receipts/')));
});

for (const status of [409, 500, 502, 503, 599]) {
  test('submitted HTTP ' + status + ' resolves through one receipt without resubmission', async t => {
    const { runtime, requests } = await fixture(t, { writeStatus: status,
      receipt: { operation_id: 'server-error', idempotency_key: 'server-error' } });
    assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'server-error'), /已写入并回读核验/);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 1);
  });
}

for (const code of ['transport_error', 'timeout', 'aborted']) {
  test('submitted ' + code + ' preserves uncertainty when receipt lookup is rejected', async t => {
    const { runtime } = await fixture(t);
    runtime.write = async () => { throw Object.assign(new Error('Write response lost'), { code, writeSubmitted: true }); };
    let lookups = 0;
    runtime.receipt = async () => {
      lookups++;
      throw Object.assign(new Error('Receipt denied'), { code: 'http_error', status: 403 });
    };
    assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'uncertain'), /写入结果未知.*uncertain/);
    assert.equal(lookups, 1);
  });
}

test('a submitted HTTP timeout resolves through a receipt', async t => {
  const { runtime, requests } = await fixture(t, { stallWrite: true });
  runtime.timeouts.write = 30;
  assert.match(await save(runtime, '[parent=' + parentId + '] ' + content, 'timeout'), /已写入并回读核验/);
  assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
  assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 1);
});

for (const failure of [{ dropWrite: true, receiptStatus: 404 },
  { writeStatus: 409, receiptStatus: 404 }, { writeStatus: 409, receiptStatus: 403 },
  { writeStatus: 409, receiptStatus: 503 }, { writeStatus: 409, receipt: { outcome: 'pending' } },
  { writeStatus: 409, receipt: { operation_id: 'different' } }]) {
  test('uncertain hook replay keeps its claim and never retries: ' + JSON.stringify(failure), async t => {
    const operation = createHash('sha256').update(JSON.stringify(['uncertain', 0, '2026-12-12T00:00:00Z'])).digest('hex');
    failure.receipt = { operation_id: operation, idempotency_key: operation, ...failure.receipt };
    const { root, requests } = await fixture(t, failure);
    const event = { invocationNum: 0, lastUserInput: 'remember: [parent=' + parentId + '] ' + content,
      conversationId: 'uncertain' };
    const first = await hook(root, event);
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /写入结果未知/);
    assert.doesNotMatch(first.injectSteps[0].systemMessage.systemMessage, /未写入/);
    const claims = join(root, '.gemini', 'config', 'respire-antigravity', 'operations');
    assert.equal((await readdir(claims)).length, 1);
    failure.writeStatus = undefined;
    assert.deepEqual(await hook(root, event), first);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
    assert.equal(requests.find(row => row.path === '/v1/memories').body.operation_id, operation);
    assert.deepEqual(requests.filter(row => row.path.includes('/receipts/')).map(row => [row.method, row.path]),
      [['GET', '/v1/memories/receipts/' + operation]]);
  });
}

test('wrong Bearer credentials cannot read memory', async t => {
  const { runtime, requests } = await fixture(t);
  runtime.token = 'invalid-fixture-credential';
  await assert.rejects(entry(runtime, parentId), { status: 401 });
  assert.equal(requests.at(-1).path, '/v1/memories/' + parentId);
});

test('hook injects REST recall titles in one system step', async t => {
  const { root, requests } = await fixture(t);
  const response = await hook(root, { invocationNum: 0, lastUserInput: 'project decisions', conversationId: 'recall' });
  assert.equal(response.injectSteps.length, 1);
  assert.match(response.injectSteps[0].systemMessage.systemMessage, /Memory: 1 条候选/);
  assert.match(response.injectSteps[0].systemMessage.systemMessage, /Project decisions/);
  assert.ok(requests.some(row => row.path === '/v1/memories/recall'));
});

test('hook honors workspace off without recalling', async t => {
  const { root, health, requests } = await fixture(t);
  health.workspace_mode = 'off';
  const response = await hook(root, { invocationNum: 0, lastUserInput: 'project decisions', conversationId: 'off' });
  assert.match(response.injectSteps[0].systemMessage.systemMessage, /记忆已关闭/);
  assert.ok(!requests.some(row => row.path === '/v1/memories/recall'));
});

// Exercise the private archive worker with real save logic and an in-process Codex connection.
async function archiveReview(runtime, afterFirst, workflow) {
  const source = await readFile(new URL('../scripts/archive.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function review(');
  const end = source.indexOf('\nasync function report(', start);
  assert.ok(start >= 0 && end > start);
  const replies = [];
  let finishExit;
  const exited = new Promise(resolve => { finishExit = resolve; });
  const connect = handlers => ({
    exited, notify() {}, close() { finishExit(); },
    async request(method) {
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/start') return { thread: { id: 'archive-test' } };
      if (method !== 'turn/start') return {};
      const call = arguments_ => handlers.onRequest({ method: 'item/tool/call', params: {
        threadId: 'archive-test', tool: 'respire_memory', arguments: arguments_,
      } });
      if (workflow) {
        await workflow(call, replies);
      } else {
        for (const action of ['policy', 'recall', 'show', 'taxonomy']) {
          const result = await call({ action, query: 'project decisions', id: parentId });
          assert.equal(result.success, true);
        }
        const write = { action: 'remember', title: content, content, parent: parentId };
        replies.push(await call(write));
        await afterFirst();
        replies.push(await call(write));
      }
      handlers.onNotification({ method: 'turn/completed', params: {
        threadId: 'archive-test', turn: { status: 'completed' },
      } });
      return {};
    },
  });
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const review = new Function('connectCodex', 'entry', 'save', 'secret', 'digest', 'tools', 'instructions',
    source.slice(start, end) + '\nreturn review;')(connect, entry, save, secret, digest, [], '');
  const saved = [];
  const status = await review({ key: 'archive-test', input: content, evidence: [] }, runtime, saved);
  return { status, replies, saved };
}

test('archive writes a trivial daily diary after policy and recall without a title or parent', async t => {
  const { runtime, requests } = await fixture(t);
  const { status, replies, saved } = await archiveReview(runtime, undefined, async (call, replies) => {
    const write = { action: 'remember', importance: 'trivial', content };
    assert.equal((await call(write)).success, false);
    assert.equal((await call({ action: 'policy' })).success, true);
    assert.equal((await call(write)).success, false);
    assert.equal((await call({ action: 'recall', query: 'project decisions' })).success, true);
    assert.equal((await call({ action: 'show', id: parentId })).success, true);
    replies.push(await call(write));
    replies.push(await call(write));
  });
  assert.equal(status, 'stored');
  assert.equal(saved.length, 1);
  assert.match(JSON.parse(replies[0].contentItems[0].text), /已写入并回读核验/);
  assert.deepEqual(JSON.parse(replies[1].contentItems[0].text), { status: 'verified', id: memoryId });
  const writes = requests.filter(row => row.path === '/v1/memories');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, { content, importance: 'trivial', operation_id: saved[0].operation,
    idempotency_key: saved[0].operation, expected_scope: runtime.scope });
  assert.ok(!requests.some(row => ['/v1/taxonomy', '/v1/memories/candidates'].includes(row.path)));
});

test('archive compacts candidates, filters secrets, avoids duplicate sessions and omits exact_revision', async t => {
  const { runtime, requests } = await fixture(t, {
    merge: [
      { score: 0.82, entry: { id: parentId, title: 'Related decision', parent_id: null, content: 'x'.repeat(300), evidence: { record_revision: 'rev-1' } } },
      { score: 0.90, entry: { id: memoryId, title: 'token=private-secret', parent_id: null, content: 'hidden' } },
    ],
    parent: { evidence: { record_revision: 'rev-1' } },
    review: {
      parent: [{ score: 0.55, entry: { id: parentId, title: 'Parent candidate', parent_id: null, content: 'safe parent' } }],
      review_token: 'archive-review', review_session: 'archive/session', truncated: true, total_candidates: 12, next_cursor: 'page-2',
    },
  });
  const { status } = await archiveReview(runtime, undefined, async call => {
    for (const action of ['policy', 'recall', 'taxonomy']) {
      assert.equal((await call({ action, query: 'project decisions' })).success, true);
    }
    const candidates = JSON.parse((await call({ action: 'candidates', content, limit: 20, cursor: 'page-1' })).contentItems[0].text);
    assert.deepEqual(candidates, {
      merge: [{ id: parentId, title: 'Related decision', parent_id: null, score: 0.82, expected_revision: 'rev-1', preview: 'x'.repeat(240) }],
      parent: [{ id: parentId, title: 'Parent candidate', parent_id: null, score: 0.55, expected_revision: null, preview: 'safe parent' }],
      review_token: 'archive-review', review_session: 'archive/session', truncated: true, total_candidates: 12, next_cursor: 'page-2',
    });
    const shown = await call({ action: 'show', id: parentId, review_session: candidates.review_session });
    assert.equal(JSON.parse(shown.contentItems[0].text).expected_revision, 'rev-1');
    const result = await call({ action: 'remember', content, title: content, parent: parentId,
      exact_revision: 'legacy-rev', review_token: candidates.review_token });
    assert.equal(result.success, true, result.contentItems[0].text);
  });
  assert.equal(status, 'stored');
  const candidateCalls = requests.filter(row => row.path === '/v1/memories/candidates');
  assert.equal(candidateCalls.length, 1);
  assert.deepEqual(candidateCalls[0].body, { content, limit: 20, cursor: 'page-1' });
  assert.ok(requests.some(row => row.path === '/v1/memories/' + parentId + '?review_session=archive%2Fsession'));
  const writeBody = requests.find(row => row.path === '/v1/memories').body;
  assert.equal(writeBody.review_token, 'archive-review');
  assert.equal(Object.hasOwn(writeBody, 'exact_revision'), false);
});

for (const rejection of ['scope_mismatch', 'contains_secret', 'invalid_target', 'auth_required', 400, 401, 403, 422]) {
  test('archive allows a corrected write after ' + rejection, async t => {
    const options = typeof rejection === 'number' ? { writeStatus: rejection } : {};
    const { runtime, requests } = await fixture(t, options);
    const write = runtime.write.bind(runtime);
    if (typeof rejection === 'string') {
      runtime.write = async () => { throw Object.assign(new Error('Submission rejected'), { code: rejection }); };
    }
    const { status, replies, saved } = await archiveReview(runtime, async () => {
      options.writeStatus = undefined;
      runtime.write = write;
    });
    assert.equal(replies[0].success, false);
    assert.deepEqual(JSON.parse(replies[0].contentItems[0].text), {
      error: typeof rejection === 'number' ? 'http_error' : rejection,
      status: typeof rejection === 'number' ? rejection : null,
      message: typeof rejection === 'number' ? 'Runtime returned HTTP ' + rejection : 'Submission rejected',
    });
    assert.equal(replies[1].success, true);
    assert.match(JSON.parse(replies[1].contentItems[0].text), /已写入并回读核验/);
    assert.equal(status, 'stored');
    assert.equal(saved.length, 1);
    assert.ok(!requests.some(row => row.path.includes('/receipts/')));
  });
}

for (const failure of [{ dropWrite: true }, { writeStatus: 409 }, { writeStatus: 503 }]) {
  test('archive blocks further writes after uncertainty: ' + JSON.stringify(failure), async t => {
    const { runtime, requests } = await fixture(t, { ...failure, receiptStatus: 404 });
    const { status, replies, saved } = await archiveReview(runtime, async () => {});
    assert.equal(status, 'unconfirmed');
    assert.equal(replies[0].success, false);
    assert.match(JSON.parse(replies[0].contentItems[0].text), /写入结果未知/);
    assert.equal(replies[1].success, false);
    assert.match(JSON.parse(replies[1].contentItems[0].text), /An earlier write is unconfirmed/);
    assert.deepEqual(saved, []);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 1);
  });
}

for (const writeStatus of [201, 409]) {
  test('hook replay retains its claim after HTTP ' + writeStatus + ' and never submits another write', async t => {
    const operation = createHash('sha256').update(JSON.stringify(['save', 0, '2026-12-12T00:00:00Z'])).digest('hex');
    const { root, requests } = await fixture(t, { writeStatus: writeStatus === 409 ? 409 : undefined,
      receipt: { operation_id: operation, idempotency_key: operation } });
    const input = 'remember: [parent=' + parentId + '] ' + content;
    const transcript = join(root, 'transcript.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0,
      created_at: '2026-12-12T00:00:00Z', content: '<USER_REQUEST>\n' + input + '\n</USER_REQUEST>' }) + '\n');
    const event = { invocationNum: 0, lastUserInput: input, conversationId: 'save', initialNumSteps: 1,
      transcriptPath: transcript };
    const response = await hook(root, event);
    assert.match(response.injectSteps[0].systemMessage.systemMessage, /已写入并回读核验/);
    const claims = join(root, '.gemini', 'config', 'respire-antigravity', 'operations');
    assert.equal((await readdir(claims)).length, 1);
    assert.deepEqual(await hook(root, event), response);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, writeStatus === 409 ? 1 : 0);
  });
}
