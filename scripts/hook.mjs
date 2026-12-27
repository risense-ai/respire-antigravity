if (process.env.RESPIRE_ARCHIVE_WORKER === '1') {
  process.stdout.write('{}\n');
  process.exit(0);
}

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { activityContext, completeUsage, recallActivity, statusCommand, statusReceipt, systemStep } from './activity.mjs';
import { queueArchive } from './archive.mjs';
import { save, secret } from './memory.mjs';
import { cleanQuery, createClient, ensureReady, formatRuntimeError, formatTitleBlock, recallTitles, workspaceProjectName } from './openapi.mjs';
import { containsSecret } from './respire-runtime-client.mjs';
import { Runtime } from './runtime.mjs';
import { runUpdate, scheduleUpdateCheck, updateCommand } from './update.mjs';

const prefix = /^(?:记|存|记录|记住|remember)\s*[:：]\s*/i;
const receipt = (action, text) => ({
  terminationBehavior: 'terminate',
  injectSteps: [systemStep('Respire · ' + action + '\n\n' + text)],
});

async function recall(client, rawQuery, context, event) {
  const query = cleanQuery(rawQuery, context.previousUserText, workspaceProjectName(event));
  const { off, hits } = await recallTitles(client, query, { limit: 5 });
  if (off) return recallActivity(context, '记忆已关闭', [], '', rawQuery);
  if (!hits.length) return recallActivity(context, '无命中', [], '', rawQuery);
  const reference = formatTitleBlock(hits);
  return recallActivity(context, '已召回标题', hits, reference, rawQuery, { mode: 'titles' });
}

async function userStep(event, query) {
  // The App writes explicit user input before PreInvocation. Hook-injected records use SYSTEM_SDK.
  if (!event.conversationId || !event.transcriptPath || !Number.isInteger(event.initialNumSteps)) {
    throw new Error('Antigravity transcript identity unavailable');
  }
  const rows = (await readFile(event.transcriptPath, 'utf8')).trimEnd().split('\n');
  for (let i = rows.length - 1; i >= 0; --i) {
    const row = JSON.parse(rows[i]);
    if (row.type !== 'USER_INPUT' || row.source !== 'USER_EXPLICIT' || row.step_index >= event.initialNumSteps) continue;
    if (!Number.isInteger(row.step_index) || typeof row.created_at !== 'string' ||
        typeof row.content !== 'string' ||
        row.content.replaceAll('\r\n', '\n').match(/^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/)?.[1].trim() !== query.replaceAll('\r\n', '\n')) {
      throw new Error('Antigravity transcript does not match this user input');
    }
    return [event.conversationId, row.step_index, row.created_at];
  }
  throw new Error('Antigravity transcript has no explicit user input');
}

async function saveOnce(runtime, user, input) {
  // Keep claims after success, uncertainty or a crash; release definite failures for retry.
  const state = join(homedir(), '.gemini', 'config', 'respire-antigravity', 'operations');
  await mkdir(state, { recursive: true });
  const operation = createHash('sha256').update(JSON.stringify(user)).digest('hex');
  const file = join(state, operation + '.json');
  try {
    await writeFile(file, '{}', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = JSON.parse(await readFile(file, 'utf8') || '{}');
    return previous.text ?? ('本轮操作已领取，保存回执尚未确认。操作 ID ' + operation + '。');
  }
  let text;
  try {
    text = await save(runtime, input, operation);
  } catch (error) {
    console.error('Respire save review failed:', error.code ?? error.name, error.status ?? null, error.message);
    await unlink(file);
    return '未写入，保存审核或提交失败，请检查 Runtime 与钩子日志。';
  }
  await writeFile(file + '.tmp', JSON.stringify({ text }), { mode: 0o600 });
  await rename(file + '.tmp', file);
  return text;
}

async function handle(event) {
  if (event.invocationNum !== 0 || typeof event.lastUserInput !== 'string') return {};
  const input = event.lastUserInput.trim();
  const isSave = prefix.test(input);
  if (!input) return {};
  if (input.toLowerCase() === updateCommand) {
    try {
      return receipt('Update', await runUpdate());
    } catch {
      return receipt('Update', '更新失败，请检查网络或插件目录权限。');
    }
  }
  if (secret.test(input) && isSave) return receipt('Remember', '未写入，文本疑似含凭据。');
  const context = isSave ? null : await activityContext(event);
  if (input.toLowerCase() === statusCommand) return {
    terminationBehavior: 'terminate',
    injectSteps: [systemStep(statusReceipt(context))],
  };
  if (!isSave && (/^(?:\/nomem|#nomem)(?:\s|$)/i.test(input) || containsSecret(input))) {
    return recallActivity(context, '已跳过', [], '', input);
  }
  if (isSave) {
    try {
      // Share one save deadline across discovery, review, write, receipts and read-back; the hook limit is 120s.
      const runtime = new Runtime({ signal: AbortSignal.timeout(100000) });
      await runtime.bind();
      const turn = await userStep(event, input);
      return receipt('Remember', await saveOnce(runtime, turn, input.replace(prefix, '')));
    } catch (error) {
      console.error('Respire hook:', error.code ?? error.name, error.status ?? null, error.message);
      return receipt('Remember', '未能确认保存结果，请检查 Runtime 和钩子日志。');
    }
  }
  const client = createClient();
  try {
    return await recall(client, input, context, event);
  } catch (error) {
    console.error('Respire OpenAPI recall:', error.code ?? error.name, error.status ?? null, error.message);
    return recallActivity(context, formatRuntimeError(error, client), [], '', input);
  }
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const event = JSON.parse(Buffer.concat(chunks));
let response = {};
if (process.argv[2] === 'session-start') {
  await scheduleUpdateCheck().catch(() => {});
  const client = createClient();
  try {
    await ensureReady(client);
  } catch (error) {
    console.error('Respire OpenAPI session-start:', formatRuntimeError(error, client));
  }
} else if (process.argv[2] === 'stop') {
  await queueArchive(event);
} else if (process.argv[2] === 'post') {
  response = await completeUsage(event);
} else {
  response = await handle(event);
}
process.stdout.write(JSON.stringify(response) + '\n');
