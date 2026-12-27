import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Runtime } from '../scripts/runtime.mjs';

export const parentId = '12345678-1234-1234-1234-123456789abc';
export const memoryId = 'abcdef01-1234-1234-1234-123456789abc';
export const content = 'The project uses authenticated Runtime HTTP requests.';
export const payload = { title: content, content, importance: 'important', parent_id: parentId };

export async function fixture(t, options = {}) {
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
    const reply = (value, status = 200, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, connection: 'close' });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/v1/health') return reply(health, options.healthStatus ?? 200);
    if (request.headers.authorization !== 'Bearer fixture-credential') return reply({}, 401);
    const route = new URL(request.url, 'http://fixture').pathname;
    if (request.method === 'PATCH') {
      if (options.writeStatus && options.writeStatus < 500) return reply({}, options.writeStatus);
      stored = { ...parent, ...options.parent, ...body, id: route.split('/').at(-1) };
      if (options.writeStatus) return reply({}, options.writeStatus);
      if (options.dropWrite) return request.socket.destroy();
      return reply(stored);
    }
    if (options.entries?.[route.split('/').at(-1)]) return reply(options.entries[route.split('/').at(-1)]);
    switch (new URL(request.url, 'http://fixture').pathname) {
      case '/v1/prompt': return reply({ instructions: 'Review policy, candidates, and parent before writing.' });
      case '/v1/agent-config': return reply(options.config ?? {}, options.configStatus ?? 200);
      case '/v1/taxonomy': return reply({ categories: [{ id: parentId, title: parent.title }] });
      case '/v1/memories/recall': return reply({ hits: options.hits ?? [{ memory: parent, score: 0.9 }] });
      case '/v1/memories/candidates': return reply({ merge: options.merge ?? [], parent: [], ...options.review });
      case '/v1/memories':
        if (options.writeProblem) return reply(options.writeProblem, 503, 'application/problem+json');
        if (options.writeStatus && options.writeStatus < 500) return reply({}, options.writeStatus);
        stored = body.importance === 'trivial'
          ? { ...body, id: memoryId, title: 'Daily diary', content: 'Daily diary\n' + body.content }
          : { ...payload, ...body, id: memoryId };
        if (options.writeStatus) return reply({}, options.writeStatus);
        if (options.dropWrite) return request.socket.destroy();
        if (options.stallWrite) return;
        return reply(stored, 201);
      case '/v1/memories/' + parentId: return reply(stored?.id === parentId ? stored : { ...parent, ...options.parent });
      case '/v1/memories/' + memoryId: return reply(options.readBack ?? stored ?? { ...payload, id: memoryId });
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

