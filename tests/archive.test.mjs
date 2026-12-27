import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { resolveAgyExecutable, resolveAgyModel, runAgyArchive } from '../scripts/agy.mjs';
import { review, redact } from '../scripts/archive.mjs';
import { createArchiveBridge } from '../scripts/archive-bridge.mjs';
import { updateMemory } from '../scripts/memory.mjs';
import { fixture, parentId, memoryId, content } from './runtime-fixture.mjs';

async function archiveReview(runtime, afterFirst, workflow, output = {}) {
  const replies = [], saved = [];
  const result = await review({ key: 'archive-test', input: content, evidence: [] }, runtime, saved, {
    executable: process.execPath,
    async runArchive({ bridgeUrl, bridgeToken, prompt }) {
      assert.ok(prompt.length > 100);
      const call = async args => {
        const response = await fetch(bridgeUrl, { method: 'POST',
          headers: { Authorization: 'Bearer ' + bridgeToken, 'Content-Type': 'application/json' },
          body: JSON.stringify(args) });
        assert.equal(response.status, 200);
        return response.json();
      };
      if (workflow) await workflow(call, replies);
      else {
        for (const action of ['policy', 'recall', 'show', 'taxonomy', 'candidates']) {
          const result = await call({ action, query: 'project decisions', id: parentId, content });
          assert.equal(result.isError, false);
        }
        const write = { action: 'remember', title: content, content, parent: parentId };
        replies.push(await call(write));
        await afterFirst();
        replies.push(await call(write));
      }
      return { structured_output: { disposition: saved.length ? 'stored' : 'nothing-to-store' }, ...output };
    },
  });
  return { status: result.status, result, replies, saved };
}

test('native executable discovery supports auto, explicit overrides, opt-out and model selection', async t => {
  const { root } = await fixture(t);
  const executable = join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(executable, 'fixture');
  const env = { PATH: '.' + delimiter + root, HOME: root, LOCALAPPDATA: root };
  for (const setting of ['', ' ', 'auto', 'AUTO', '1', 'true']) {
    assert.equal(resolveAgyExecutable({ ...env, RESPIRE_AGY_PATH: setting }), executable);
  }
  assert.equal(resolveAgyExecutable({ ...env, RESPIRE_AGY_PATH: ' ' + executable + ' ' }), executable);
  for (const setting of ['0', 'FALSE', ' off ', 'None', 'disabled']) {
    assert.equal(resolveAgyExecutable({ ...env, RESPIRE_AGY_PATH: setting }), null);
  }
  for (const setting of ['./agy', join(root, 'missing'), root]) {
    assert.throws(() => resolveAgyExecutable({ ...env, RESPIRE_AGY_PATH: setting }), /absolute path to an existing file/);
  }
  const fallback = process.platform === 'win32' ? join(root, 'agy', 'bin') : join(root, '.local', 'bin');
  await mkdir(fallback, { recursive: true });
  const local = join(fallback, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(local, 'fixture');
  assert.equal(resolveAgyExecutable({ ...env, PATH: '.' }), local);
  assert.equal(resolveAgyModel({}), 'gemini-4-hydrogen-low');
  assert.equal(resolveAgyModel({ RESPIRE_AGY_MODEL: '  ' }), 'gemini-4-hydrogen-low');
  assert.equal(resolveAgyModel({ RESPIRE_AGY_MODEL: ' custom-model ' }), 'custom-model');
});

const library = Array.from({ length: 30 }, (_, index) => ({ score: 0.78 + index / 1000, entry: {
  id: index.toString(16).padStart(8, '0') + '-1234-1234-1234-123456789abc',
  title: 'Related topic ' + index, content: 'Established related evidence ' + index,
} }));

test('large exploratory recall does not gate a verified process diary on taxonomy or candidate bodies', async t => {
  const { runtime, requests } = await fixture(t, { hits: library.map(hit => ({ score: hit.score, memory: hit.entry })), merge: library });
  const { result, saved } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    const hits = JSON.parse((await call({ action: 'recall', query: 'related topics' })).content[0].text);
    assert.equal(hits.length, 30);
    const receipt = await call({ action: 'remember', importance: 'trivial', content });
    assert.equal(receipt.isError, false, receipt.content[0].text);
  });
  assert.equal(result.status, 'stored');
  assert.equal(saved.length, 1);
  assert.deepEqual(result.ids, [memoryId]);
  assert.equal(result.pending_important, undefined);
  assert.ok(requests.some(row => row.method === 'GET' && row.path === '/v1/memories/' + memoryId));
  assert.ok(!requests.some(row => ['/v1/taxonomy', '/v1/memories/candidates', '/v1/memories/' + parentId].includes(row.path)));
});

test('existing topics use candidates and revision-aware show before PATCH and verified read-back', async t => {
  const { runtime, requests } = await fixture(t, { merge: [{ score: 0.9, entry: {
    id: parentId, title: 'Project decisions', content: 'Earlier evidence', evidence: { record_revision: 'revision-7' },
  } }], review: { review_session: 'update/session' }, parent: { evidence: { record_revision: 'revision-7' } } });
  const { result } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    await call({ action: 'recall', query: 'project decisions' });
    const candidates = JSON.parse((await call({ action: 'candidates', content })).content[0].text);
    const shown = JSON.parse((await call({ action: 'show', id: parentId, review_session: candidates.review_session })).content[0].text);
    assert.equal(shown.expected_revision, 'revision-7');
    const updated = await call({ action: 'update', id: parentId, title: content, content, exact_revision: shown.expected_revision });
    assert.equal(updated.isError, false);
    assert.match(JSON.parse(updated.content[0].text), /已更新并回读核验/);
  });
  assert.equal(result.status, 'stored');
  assert.deepEqual(result.ids, [parentId]);
  const writes = requests.filter(row => row.method === 'PATCH');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/v1/memories/' + parentId);
  assert.equal(writes[0].body.expected_revision, 'revision-7');
  assert.deepEqual(writes[0].body.expected_scope, runtime.scope);
  assert.equal(writes[0].body.operation_id, writes[0].body.idempotency_key);
  assert.ok(requests.some(row => row.path.endsWith('?review_session=update%2Fsession')));
  assert.ok(!requests.some(row => row.path === '/v1/taxonomy' || row.method === 'POST' && row.path === '/v1/memories'));
});

test('tool call 33 preserves a verified diary and marks durable work pending', async t => {
  const { runtime } = await fixture(t);
  const { result } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    await call({ action: 'recall', query: 'project decisions' });
    await call({ action: 'remember', importance: 'trivial', content });
    for (let i = 3; i < 32; i++) assert.equal((await call({ action: 'policy' })).isError, false);
    assert.equal((await call({ action: 'policy' })).isError, true);
  });
  assert.deepEqual({ status: result.status, ids: result.ids, pending_important: result.pending_important,
    reason: result.reason, tool_calls: result.tool_calls }, {
    status: 'stored', ids: [memoryId], pending_important: true, reason: 'budget_exceeded', tool_calls: 33,
  });
});

async function childJSON(script, input, env) {
  const child = spawn(process.execPath, script, { env: { ...process.env, ...env }, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr || 'Child failed: ' + code)));
  });
  child.stdin.end(input);
  await done;
  return stdout.trim().split('\n').map(line => JSON.parse(line));
}

test('all worker hook lifecycle events return an empty object without reading stdin or contacting Runtime', async t => {
  const { root, requests } = await fixture(t);
  requests.length = 0;
  for (const event of ['session-start', 'pre', 'post', 'stop']) {
    assert.deepEqual(await childJSON(['scripts/hook.mjs', event], 'invalid JSON', {
      RESPIRE_ARCHIVE_WORKER: '1', RSRS_DATA_DIR: root, USERPROFILE: root, HOME: root,
    }), [{}]);
  }
  assert.equal(requests.length, 0);
});

test('loopback bridge rejects missing or wrong Bearer credentials and worker MCP forwards only its archive tool', async () => {
  const calls = [];
  const bridge = await createArchiveBridge(async args => {
    calls.push(args);
    return { content: [{ type: 'text', text: 'forwarded' }], isError: false };
  });
  try {
    for (const authorization of ['', 'Bearer wrong', 'Bearer ' + 'f'.repeat(64)]) {
      const response = await fetch(bridge.bridgeUrl, { method: 'POST', headers: { authorization }, body: '{}' });
      assert.equal(response.status, 401);
    }
    assert.deepEqual(calls, []);
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'respire_memory', arguments: { action: 'policy' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'respire_recall', arguments: { query: 'invalid worker tool' } } },
    ];
    const responses = await childJSON(['scripts/mcp-server.mjs'], messages.map(JSON.stringify).join('\n') + '\n', {
      RESPIRE_ARCHIVE_WORKER: '1', RESPIRE_ARCHIVE_BRIDGE_URL: bridge.bridgeUrl, RESPIRE_ARCHIVE_BRIDGE_TOKEN: bridge.bridgeToken,
    });
    assert.deepEqual(responses[0].result.tools.map(tool => tool.name), ['respire_memory']);
    assert.deepEqual(responses[0].result.tools[0].inputSchema.properties.action.enum,
      ['policy', 'recall', 'candidates', 'show', 'chain', 'taxonomy', 'remember', 'update']);
    assert.deepEqual(responses[1].result, { content: [{ type: 'text', text: 'forwarded' }], isError: false });
    assert.ok(responses[2].error);
    assert.deepEqual(calls, [{ action: 'policy' }]);
    const foreground = await childJSON(['scripts/mcp-server.mjs'], JSON.stringify(messages[0]) + '\n', { RESPIRE_ARCHIVE_WORKER: '0' });
    assert.deepEqual(foreground[0].result.tools.map(tool => tool.name),
      ['respire_recall', 'respire_show', 'respire_chain', 'respire_query_log_mark']);
  } finally { await bridge.close(); }
});

function fakeAgy(output, stderr = '', code = 0) {
  const calls = [];
  const spawnProcess = (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = () => {};
    calls.push({ executable, args, options });
    setImmediate(() => {
      if (args[0] !== 'conversations') {
        child.stdout.end(typeof output === 'string' ? output : JSON.stringify(output));
        child.stderr.end(stderr);
      }
      child.emit('close', args[0] === 'conversations' ? 0 : code);
    });
    return child;
  };
  return { calls, spawnProcess };
}

test('native archive parses structured output, caps stderr, redacts diagnostics and cleans its UUID conversation', async t => {
  const { runtime } = await fixture(t);
  const fake = fakeAgy({ status: 'SUCCESS', structured_output: { disposition: 'nothing-to-store' },
    conversation_id: memoryId, duration_seconds: 1.25 }, 'x'.repeat(5000) + '\ntoken=fixture-private\nsafe diagnostic');
  const native = await runAgyArchive({ executable: process.execPath, model: 'fixture-model', prompt: 'Review completed evidence.',
    outputSchema: { type: 'object' }, bridgeUrl: 'http://127.0.0.1:1/tool', bridgeToken: 'fixture-bridge',
    cwd: process.cwd(), spawnProcess: fake.spawnProcess });
  assert.equal(Buffer.byteLength(native.stderrTail), 4096);
  assert.equal(native.duration_seconds, 1.25);
  assert.equal(native.conversation_id, memoryId);
  assert.deepEqual(fake.calls[0].args.slice(0, 3), ['--no-server', '--sandbox', '--settings']);
  assert.deepEqual(JSON.parse(fake.calls[0].args[3]), { permissions: {
    allow: ['mcp(respire-antigravity_respire-memory/*)', 'mcp(respire-memory/*)'],
  } });
  assert.equal(fake.calls[0].options.env.RESPIRE_ARCHIVE_WORKER, '1');
  assert.equal(fake.calls[0].options.env.RESPIRE_ARCHIVE_BRIDGE_TOKEN, 'fixture-bridge');
  assert.deepEqual(fake.calls[1].args, ['conversations', 'clean', '--yes', memoryId]);
  assert.equal(fake.calls[1].options.windowsHide, true);
  assert.equal(fake.calls[1].options.detached, true);
  assert.equal(fake.calls[1].options.stdio, 'ignore');
  const { result } = await archiveReview(runtime, undefined, async () => {}, native);
  assert.ok(result.stderr_tail.endsWith('[redacted]\nsafe diagnostic'));
  assert.ok(!JSON.stringify(result).includes('fixture-private'));
  assert.equal(redact('Authorization: Bearer fixture-credential'), '[redacted]');
});

for (const response of ['{"disposition":"pending"}', '```json\n{"disposition":"pending"}\n```']) {
  test('native response fallback parses JSON and fenced JSON: ' + response.length, async () => {
    const fake = fakeAgy({ status: 'SUCCESS', response, conversation_id: 'unsafe-conversation' });
    const result = await runAgyArchive({ executable: process.execPath, model: 'fixture', prompt: 'Review evidence.',
      outputSchema: {}, spawnProcess: fake.spawnProcess });
    assert.deepEqual(result.structured_output, { disposition: 'pending' });
    assert.equal(fake.calls.length, 1);
  });
}

for (const receipt of [{ memory_id: parentId }, { memory_id: memoryId }, { operation_id: 'different' }]) {
  test('update receipt recovery validates the target and operation: ' + JSON.stringify(receipt), async t => {
    const { runtime, requests } = await fixture(t, { dropWrite: true,
      receipt: { operation_id: 'update-receipt', idempotency_key: 'update-receipt', ...receipt } });
    if (receipt.memory_id === parentId) {
      assert.deepEqual(await runtime.update(parentId, { title: content, content }, 'update-receipt'), { id: parentId });
    } else {
      await assert.rejects(runtime.update(parentId, { title: content, content }, 'update-receipt'), error => error.writeUncertain === true);
    }
    assert.equal(requests.filter(row => row.method === 'PATCH').length, 1);
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 1);
  });
}

test('update read-back mismatch never reports a verified write', async t => {
  const { runtime } = await fixture(t, { readBack: { id: memoryId, title: 'Unexpected title', content } });
  const verified = [];
  const result = await updateMemory(runtime, memoryId, { title: content, content, onVerified: id => verified.push(id) }, 'mismatch');
  assert.match(result, /回读内容不一致/);
  assert.deepEqual(verified, []);
});

test('important creation reads only the top five high-similarity merge bodies and a live parent', async t => {
  const entries = Object.fromEntries(library.map(hit => [hit.entry.id, hit.entry]));
  const { runtime, requests } = await fixture(t, { merge: library, entries, review: { review_token: 'review-five' } });
  const { result } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    await call({ action: 'recall', query: 'related decisions' });
    await call({ action: 'taxonomy' });
    await call({ action: 'candidates', content });
    for (const hit of library.slice(-5)) assert.equal((await call({ action: 'show', id: hit.entry.id })).isError, false);
    await call({ action: 'show', id: parentId });
    const result = await call({ action: 'remember', title: content, content, parent: parentId, review_token: 'review-five' });
    assert.equal(result.isError, false, result.content[0].text);
  });
  assert.equal(result.status, 'stored');
  assert.equal(result.pending_important, undefined);
  assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
  assert.ok(!requests.some(row => row.path === '/v1/memories/' + library[0].entry.id));
});

test('a pending durable track does not skip the independently verified diary', async t => {
  const { runtime } = await fixture(t);
  const { result } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    await call({ action: 'recall', query: 'project decisions' });
    assert.equal((await call({ action: 'remember', title: content, content })).isError, true);
    assert.equal((await call({ action: 'remember', content, importance: 'trivial' })).isError, false);
  }, { structured_output: { disposition: 'pending' } });
  assert.equal(result.status, 'stored');
  assert.equal(result.pending_important, true);
  assert.equal(result.reason, 'gate_pending');
  assert.deepEqual(result.ids, [memoryId]);
});

test('uncertainty after a verified diary overrides stored status and blocks all further writes', async t => {
  const options = {};
  const { runtime, requests } = await fixture(t, options);
  const { result } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    await call({ action: 'recall', query: 'project decisions' });
    await call({ action: 'remember', content, importance: 'trivial' });
    await call({ action: 'show', id: parentId });
    options.dropWrite = true;
    options.receiptStatus = 404;
    assert.equal((await call({ action: 'update', id: parentId, title: content, content })).isError, true);
    assert.equal((await call({ action: 'update', id: parentId, title: content, content })).isError, true);
  });
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.reason, 'write_unconfirmed');
  assert.deepEqual(result.ids, [memoryId]);
  assert.equal(requests.filter(row => row.method === 'PATCH').length, 1);
});

test('a truncated show prevents later writes while preserving an earlier diary', async t => {
  const { runtime, requests } = await fixture(t, { parent: { truncated: true } });
  const { result } = await archiveReview(runtime, undefined, async call => {
    await call({ action: 'policy' });
    await call({ action: 'recall', query: 'project decisions' });
    await call({ action: 'remember', content, importance: 'trivial' });
    assert.equal((await call({ action: 'show', id: parentId })).isError, true);
    assert.equal((await call({ action: 'update', id: parentId, title: content, content })).isError, true);
  });
  assert.equal(result.status, 'stored');
  assert.equal(result.reason, 'candidate_conflict');
  assert.equal(requests.filter(row => row.method === 'PATCH').length, 0);
});

test('Windows command launchers preserve inline settings, encoded evidence and schema arguments', { skip: process.platform !== 'win32' }, async t => {
  const { root } = await fixture(t);
  const executable = join(root, 'agy fixture.cmd');
  const script = join(root, 'agy-fixture.cjs');
  await writeFile(script, `const args = process.argv.slice(2);\n` +
    `if (args[0] === 'conversations') { require('node:fs').writeFileSync('cleaned.json', JSON.stringify(args)); process.exit(0); }\n` +
    `process.stdout.write(JSON.stringify({ status: 'SUCCESS', conversation_id: '${memoryId}', structured_output: { args } }));\n`);
  await writeFile(executable, '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n');
  const prompt = JSON.stringify({ evidence: 'Review a "quoted" value & a percent %RESPIRE_ARCHIVE_WORKER%\nSecond line: [evidence]' });
  const schema = { type: 'object', properties: { disposition: { type: 'string' } } };
  const result = await runAgyArchive({ executable, model: 'fixture-model', prompt, outputSchema: schema,
    bridgeUrl: 'http://127.0.0.1:1/tool', bridgeToken: 'fixture', cwd: root, signal: AbortSignal.timeout(5000) });
  const args = result.structured_output.args;
  assert.equal(args[args.indexOf('-p') + 1], prompt);
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]), schema);
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).permissions.allow,
    ['mcp(respire-antigravity_respire-memory/*)', 'mcp(respire-memory/*)']);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'cleaned.json'), 'utf8')), ['conversations', 'clean', '--yes', memoryId]);
});

test('native archive rejects unsuccessful status and oversized stdout while cleaning known conversations', async () => {
  const failed = fakeAgy({ status: 'ERROR', conversation_id: memoryId });
  await assert.rejects(runAgyArchive({ executable: process.execPath, model: 'fixture', prompt: 'Review.', outputSchema: {},
    spawnProcess: failed.spawnProcess }), /did not succeed/);
  assert.deepEqual(failed.calls[1].args, ['conversations', 'clean', '--yes', memoryId]);
  const oversized = fakeAgy('x'.repeat(4 * 1024 * 1024 + 1));
  await assert.rejects(runAgyArchive({ executable: process.execPath, model: 'fixture', prompt: 'Review.', outputSchema: {},
    spawnProcess: oversized.spawnProcess }), /stdout exceeds 4 MB/);
});

test('native archive abort terminates the worker process tree', async () => {
  const controller = new AbortController();
  const calls = [];
  let worker;
  const spawnProcess = (executable, args, options) => {
    calls.push({ executable, args });
    if (process.platform !== 'win32') {
      worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
      setTimeout(() => controller.abort(new Error('Fixture cancellation')), 50);
      return worker;
    }
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = () => {};
    if (executable === 'taskkill.exe') setImmediate(() => worker.emit('close', 1));
    else {
      worker = child;
      child.pid = 123456;
      setImmediate(() => controller.abort(new Error('Fixture cancellation')));
    }
    return child;
  };
  await assert.rejects(runAgyArchive({ executable: process.execPath, model: 'fixture', prompt: 'Review.',
    outputSchema: {}, signal: controller.signal, spawnProcess }), /Fixture cancellation/);
  if (process.platform === 'win32') assert.deepEqual(calls[1], {
    executable: 'taskkill.exe', args: ['/PID', '123456', '/T', '/F'],
  });
  else assert.equal(worker.signalCode, 'SIGKILL');
});

test('archive writes a trivial daily diary after policy and recall without a title or parent', async t => {
  const { runtime, requests } = await fixture(t);
  const { status, replies, saved } = await archiveReview(runtime, undefined, async (call, replies) => {
    const write = { action: 'remember', importance: 'trivial', content };
    assert.equal((await call(write)).isError, true);
    assert.equal((await call({ action: 'policy' })).isError, false);
    assert.equal((await call(write)).isError, true);
    assert.equal((await call({ action: 'recall', query: 'project decisions' })).isError, false);
    assert.equal((await call({ action: 'show', id: parentId })).isError, false);
    replies.push(await call(write));
    replies.push(await call(write));
  });
  assert.equal(status, 'stored');
  assert.equal(saved.length, 1);
  assert.match(JSON.parse(replies[0].content[0].text), /已写入并回读核验/);
  assert.deepEqual(JSON.parse(replies[1].content[0].text), { status: 'verified', id: memoryId });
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
      assert.equal((await call({ action, query: 'project decisions' })).isError, false);
    }
    const candidates = JSON.parse((await call({ action: 'candidates', content, limit: 20, cursor: 'page-1' })).content[0].text);
    assert.deepEqual(candidates, {
      merge: [{ id: parentId, title: 'Related decision', parent_id: null, score: 0.82, expected_revision: 'rev-1', preview: 'x'.repeat(240) }],
      parent: [{ id: parentId, title: 'Parent candidate', parent_id: null, score: 0.55, expected_revision: null, preview: 'safe parent' }],
      review_token: 'archive-review', review_session: 'archive/session', truncated: true, total_candidates: 12, next_cursor: 'page-2',
    });
    const shown = await call({ action: 'show', id: parentId, review_session: candidates.review_session });
    assert.equal(JSON.parse(shown.content[0].text).expected_revision, 'rev-1');
    const result = await call({ action: 'remember', content, title: content, parent: parentId,
      exact_revision: 'legacy-rev', review_token: candidates.review_token });
    assert.equal(result.isError, false, result.content[0].text);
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
    assert.equal(replies[0].isError, true);
    assert.deepEqual(JSON.parse(replies[0].content[0].text), {
      error: typeof rejection === 'number' ? 'http_error' : rejection,
      status: typeof rejection === 'number' ? rejection : null,
      message: typeof rejection === 'number' ? 'Runtime returned HTTP ' + rejection : 'Submission rejected',
    });
    assert.equal(replies[1].isError, false);
    assert.match(JSON.parse(replies[1].content[0].text), /已写入并回读核验/);
    assert.equal(status, 'stored');
    assert.equal(saved.length, 1);
    assert.ok(!requests.some(row => row.path.includes('/receipts/')));
  });
}

const unavailable = { code: 'runtime_unavailable', detail: 'Runtime unavailable', retryable: true,
  status: 503, title: 'Runtime unavailable', type: 'about:blank' };

for (const phase of ['queue_timeout', 'queue_full', 'store_not_ready', 'check_timeout', 'index_pending']) {
  test('pre-commit 503 leaves archive pending without receipt lookup: ' + phase, async t => {
    const writeProblem = phase === 'index_pending' ? { ...unavailable, code: phase } : { ...unavailable, phase };
    const { runtime, requests } = await fixture(t, { writeProblem });
    await assert.rejects(runtime.remember({ content, importance: 'trivial' }, 'precommit'),
      { writeUncertain: false, serverPhase: phase });
    assert.equal(requests.at(-1).path, '/v1/memories');
    const { result } = await archiveReview(runtime, undefined, async call => {
      await call({ action: 'policy' });
      await call({ action: 'recall', query: 'related topics' });
      await call({ action: 'remember', importance: 'trivial', content });
    });
    assert.equal(result.status, 'pending');
    assert.equal(result.reason, phase === 'index_pending' ? phase : 'runtime_' + phase);
    assert.equal(result.http_status, 503);
    assert.equal(result.server_phase, phase);
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 0);
  });
}

for (const phase of [undefined, 'commit_unknown', 'unsafe phase text']) {
  test('ambiguous 503 with missing receipt remains unconfirmed: ' + phase, async t => {
    const { runtime, requests } = await fixture(t, { writeProblem: { ...unavailable, phase }, receiptStatus: 404 });
    const { result } = await archiveReview(runtime, async () => {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.reason, 'write_unconfirmed');
    assert.equal(result.http_status, 503);
    assert.equal(result.server_phase, phase === 'commit_unknown' ? phase : undefined);
    const post = requests.findIndex(row => row.path === '/v1/memories');
    assert.equal(requests[post + 1].path, '/v1/health');
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 1);
  });
}

for (const failure of [{ dropWrite: true }, { writeStatus: 409 }, { writeStatus: 503 }]) {
  test('archive blocks further writes after uncertainty: ' + JSON.stringify(failure), async t => {
    const { runtime, requests } = await fixture(t, { ...failure, receiptStatus: 404 });
    const { status, replies, saved } = await archiveReview(runtime, async () => {});
    assert.equal(status, 'unconfirmed');
    assert.equal(replies[0].isError, true);
    assert.match(JSON.parse(replies[0].content[0].text), /写入结果未知/);
    assert.equal(replies[1].isError, true);
    assert.match(JSON.parse(replies[1].content[0].text), /An earlier write is unconfirmed/);
    assert.deepEqual(saved, []);
    assert.equal(requests.filter(row => row.path === '/v1/memories').length, 1);
    assert.equal(requests.filter(row => row.path.includes('/receipts/')).length, 1);
  });
}

