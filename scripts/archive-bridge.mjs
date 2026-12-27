import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const archiveTool = {
  name: 'respire_memory',
  description: 'Review policy and memories, save a process diary, or update durable knowledge.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['policy', 'recall', 'candidates', 'show', 'chain', 'taxonomy', 'remember', 'update'] },
      query: { type: 'string' }, id: { type: 'string' },
      depth: { type: 'integer', minimum: 1, maximum: 3 },
      parent: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: { type: 'string' },
      exact_revision: { type: 'string' }, importance: { type: 'string', enum: ['important', 'trivial'] },
      review_token: { type: 'string' }, review_session: { type: 'string' },
    },
    required: ['action'], additionalProperties: false,
  },
};

export async function createArchiveBridge(handle) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const server = createServer(async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      response.end(JSON.stringify(body));
    };
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return reply(401, { error: 'unauthorized' });
    if (request.method !== 'POST' || request.url !== '/tool') return reply(404, { error: 'not_found' });
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) return reply(413, { error: 'payload_too_large' });
        chunks.push(chunk);
      }
      reply(200, await handle(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    } catch {
      reply(400, { content: [{ type: 'text', text: 'Invalid archive request' }], isError: true });
    }
  });
  server.requestTimeout = 240000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { bridgeUrl: `http://127.0.0.1:${server.address().port}/tool`, bridgeToken: token,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections();
    }) };
}

export async function forwardArchiveTool(name, args) {
  if (name !== archiveTool.name) throw new Error('Unsupported archive tool');
  const url = new URL(process.env.RESPIRE_ARCHIVE_BRIDGE_URL);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/tool' || url.href !== url.origin + '/tool') {
    throw new Error('Invalid archive bridge URL');
  }
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(230000),
    headers: { Authorization: 'Bearer ' + process.env.RESPIRE_ARCHIVE_BRIDGE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(args) });
  if (!response.ok) throw new Error('Archive bridge returned HTTP ' + response.status);
  return response.json();
}
