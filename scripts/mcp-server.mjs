import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chainMemory, createClient, formatRuntimeError, formatTitleBlock, markQueryLog, recallTitles, showMemory } from './openapi.mjs';
import { archiveTool, forwardArchiveTool } from './archive-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.resolve(__dirname, '..', 'plugin.json');

function readVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof raw?.version === 'string' && raw.version.trim()) return raw.version.trim();
  } catch {}
  return '0.4.0';
}

const SERVER_VERSION = readVersion();
const shortIdCache = new Map();
const recallHistory = { lastRequestId: null, byShort: new Map(), byFull: new Map() };

function cacheHits(hits, requestId = null) {
  recallHistory.lastRequestId = requestId;
  for (const hit of hits) {
    const prefix = hit.fullId.slice(0, 8).toLowerCase();
    recallHistory.byFull.set(hit.fullId, requestId);
    if (recallHistory.byFull.size > 500) {
      const oldest = recallHistory.byFull.keys().next().value;
      if (oldest !== undefined) recallHistory.byFull.delete(oldest);
    }
    const existing = shortIdCache.get(prefix);
    if (existing && existing !== hit.fullId) {
      shortIdCache.set(prefix, 'AMBIGUOUS');
      recallHistory.byShort.set(prefix, 'AMBIGUOUS');
      continue;
    }
    if (shortIdCache.size >= 500) {
      const oldest = shortIdCache.keys().next().value;
      if (oldest !== undefined) shortIdCache.delete(oldest);
    }
    shortIdCache.set(prefix, hit.fullId);
    recallHistory.byShort.set(prefix, { fullId: hit.fullId, requestId });
    if (recallHistory.byShort.size > 500) {
      const oldest = recallHistory.byShort.keys().next().value;
      if (oldest !== undefined) recallHistory.byShort.delete(oldest);
    }
  }
}

const TOOLS = [
  {
    name: 'respire_recall',
    description:
      'Recall Respire memories via Runtime OpenAPI v1 (title tier). ' +
      'Pass project name + 2-4 specific keywords or exact error text (never paste full conversational prose). ' +
      'Try 2-3 keyword variants if initial hits are off-topic, then call respire_show with full_id to read bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Project name and specific keywords, module names, or exact error message.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          default: 8,
          description: 'Maximum number of title candidates to return (1-20, default 8).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'respire_show',
    description:
      'Read the full body of a Respire memory by full_id (preferred) or 8-char short ID from respire_recall.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Full memory UUID or 8-char short ID prefix from respire_recall.',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'respire_chain',
    description: 'Traverse causal ancestor/descendant chain (depth 1-3) for a Respire memory.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Full memory UUID or 8-char short ID prefix.' },
        depth: { type: 'integer', minimum: 1, maximum: 3, default: 3 },
      },
      required: ['id'],
    },
  },
  {
    name: 'respire_query_log_mark',
    description: 'Submit feedback (source: model) when request_id is non-null and a recalled memory body materially helped.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Recall request_id UUID (or "last" when unambiguous).' },
        ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Full memory UUIDs or cached 8-char short IDs.' },
        good: { type: 'boolean', description: 'True if recalled memories materially helped.' },
      },
      required: ['ids', 'good'],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

async function handleToolCall(name, args) {
  if (process.env.RESPIRE_ARCHIVE_WORKER === '1') return forwardArchiveTool(name, args);
  const client = createClient();
  if (name === 'respire_recall') {
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    if (!query) return toolResult('查询关键词不能为空，请提供项目名、模块名或报错关键词。', true);
    const rawLimit = Number(args?.limit ?? 8);
    const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(rawLimit, 20)) : 8;
    try {
      const { off, hits, requestId } = await recallTitles(client, query, { limit });
      if (off) return toolResult('Respire 记忆库当前处于关闭模式（workspace_mode=off）。');
      if (!hits.length) return toolResult('未命中相关记忆，可换 2–3 组具体关键词重试。');
      cacheHits(hits, requestId ?? null);
      return toolResult(formatTitleBlock(hits));
    } catch (error) {
      return toolResult(formatRuntimeError(error, client), true);
    }
  }
  if (name === 'respire_show') {
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!id) return toolResult('记忆 ID 不能为空，请传入 full_id 或 8 位短 ID。', true);
    try {
      const item = await showMemory(client, id, shortIdCache);
      const header = `[${item.id.slice(0, 8)}] ${item.title} (full_id: ${item.id})`;
      return toolResult(`${header}\n\n${item.content}`);
    } catch (error) {
      const msg = error?.name === 'RuntimeError' ? formatRuntimeError(error, client) : error.message;
      return toolResult(msg, true);
    }
  }
  if (name === 'respire_chain') {
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!id) return toolResult('记忆 ID 不能为空，请传入 full_id 或 8 位短 ID。', true);
    try {
      const chain = await chainMemory(client, id, args?.depth ?? 3, shortIdCache);
      return toolResult(JSON.stringify(chain));
    } catch (error) {
      const msg = error?.name === 'RuntimeError' ? formatRuntimeError(error, client) : error.message;
      return toolResult(msg, true);
    }
  }
  if (name === 'respire_query_log_mark') {
    try {
      const rawIds = Array.isArray(args?.ids) ? args.ids : [];
      const matchedReqs = new Set();
      let matchedNull = false;
      const fullIds = rawIds.map(raw => {
        if (typeof raw !== 'string') return raw;
        const key = raw.trim().toLowerCase();
        const entry = recallHistory.byShort.get(key);
        if (entry === 'AMBIGUOUS') throw new Error(`短 ID ${raw} 存在前缀碰撞，请改传完整 full_id。`);
        if (entry && typeof entry === 'object') {
          if (entry.requestId) matchedReqs.add(entry.requestId);
          else matchedNull = true;
          return entry.fullId;
        }
        if (recallHistory.byFull.has(raw)) {
          const req = recallHistory.byFull.get(raw);
          if (req) matchedReqs.add(req);
          else matchedNull = true;
        }
        return raw;
      });
      let reqId = typeof args?.request_id === 'string' ? args.request_id.trim() : '';
      if (!reqId || reqId === 'last' || reqId === 'current') {
        if (matchedReqs.size > 1) throw new Error('多个 recall 批次的记忆请显式提供 request_id。');
        if (matchedNull) throw new Error('该次 recall 的 request_id 为 null，禁止提交 query-log/mark。');
        reqId = matchedReqs.size === 1 ? [...matchedReqs][0] : (recallHistory.lastRequestId || '');
      }
      if (!reqId) throw new Error('缺少非空 request_id，禁止提交 query-log/mark。');
      const res = await markQueryLog(client, { request_id: reqId, ids: fullIds, good: args?.good, source: 'model' });
      return toolResult(JSON.stringify(res));
    } catch (error) {
      const msg = error?.name === 'RuntimeError' ? formatRuntimeError(error, client) : error.message;
      return toolResult(msg, true);
    }
  }
  return toolResult(`未知工具：${name}`, true);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const protocolVersion =
      typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    return sendResult(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'respire-memory', version: SERVER_VERSION },
    });
  }
  if (method === 'notifications/initialized' || method === '$/cancelRequest') return;
  if (method === 'ping') return sendResult(id, {});
  if (method === 'tools/list') return sendResult(id, {
    tools: process.env.RESPIRE_ARCHIVE_WORKER === '1' ? [archiveTool] : TOOLS,
  });
  if (method === 'tools/call') {
    const result = await handleToolCall(params?.name, params?.arguments || {});
    return sendResult(id, result);
  }
  sendError(id, -32601, `Method not found: ${method}`);
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return sendError(null, -32700, 'Parse error');
  }
  queue = queue.then(() =>
    handleMessage(parsed).catch(err => {
      sendError(parsed?.id ?? null, -32603, err?.message || 'Internal error');
    }),
  );
});
