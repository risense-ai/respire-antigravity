import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { entry, save } from '../scripts/memory.mjs';
import { Runtime } from '../scripts/runtime.mjs';
import { fixture, parentId, memoryId, content, payload } from './runtime-fixture.mjs';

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
