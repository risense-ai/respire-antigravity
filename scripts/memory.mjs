const fullId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const shortId = /^(?:[\da-f]{8,32}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i;
export const secret = /(?:password|passwd|pwd|api[_ -]?key|token|密码|口令|密钥)\s*[:=：]\s*\S+|-----BEGIN .*PRIVATE KEY-----|\b(?:ghp_|github_pat_|sk-|AKIA|xox)[\w-]{8,}/iu;

export async function entry(runtime, id) {
  if (typeof id !== 'string' || !shortId.test(id)) throw new Error('Invalid memory ID');
  const resolved = fullId.test(id) ? id : (await runtime.resolve(id)).id;
  if (typeof resolved !== 'string' || !fullId.test(resolved) ||
      !resolved.replaceAll('-', '').toLowerCase().startsWith(id.replaceAll('-', '').toLowerCase())) {
    throw new Error('Invalid resolved memory ID');
  }
  const item = await runtime.request('GET', '/v1/memories/' + resolved);
  if (typeof item?.id !== 'string' || item.id.toLowerCase() !== resolved.toLowerCase() ||
      typeof item.title !== 'string' || typeof item.content !== 'string') throw new Error('Invalid memory response');
  return item;
}

export async function save(runtime, input, operation, { title: reviewedTitle, exactRevision, onVerified } = {}) {
  const parentOption = input.match(/^\[parent=([\da-f-]+)\]\s*/i);
  const content = (parentOption ? input.slice(parentOption[0].length) : input).trim();
  if (!content) return '未写入，记忆正文为空。';

  const health = await runtime.health();
  if (health.workspace_mode !== 'normal') return '未写入，当前工作区未允许写入。';
  await runtime.request('GET', '/v1/prompt');
  const config = await runtime.request('GET', '/v1/agent-config');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid agent configuration');
  if (config.readonly || config.memory_off) return '未写入，当前账户配置未允许写入。';

  const review = await runtime.candidates({ content });
  if (!Array.isArray(review.merge)) throw new Error('Invalid candidate response');
  for (const hit of review.merge) {
    const candidate = await entry(runtime, hit.entry?.id);
    if (!candidate.superseded_by && candidate.content.trim() === content) {
      return '已存在并核验（' + candidate.id.slice(0, 8) + '）。';
    }
  }
  if (review.merge.length) return '未写入，相似记忆需要人工选择更新或合并。';
  await runtime.request('GET', '/v1/taxonomy');
  if (!parentOption) return '未写入，请用「记：[parent=父节点ID] 正文」指定已审核的父节点。';
  const parent = await entry(runtime, parentOption[1]);
  if (parent.superseded_by) return '未写入，所选父节点已被替代。';
  const line = content.replace(/\s+/g, ' ');
  const title = reviewedTitle ?? Array.from(line.match(/^.{6,}?[。！？!?]/u)?.[0] ?? line).slice(0, 70).join('');
  let doc;
  try {
    doc = await runtime.remember({
      title, importance: 'important', parent_id: parent.id, content,
      ...(exactRevision ? { exact_revision: exactRevision } : {}),
    }, operation);
  } catch (error) {
    if (!error.writeUncertain) throw error;
    console.error('Respire write outcome unknown:', error.code ?? error.name, error.status ?? null, error.message);
    return '写入结果未知，请先查库。操作 ID ' + operation + '。';
  }
  const id = doc?.id;
  if (typeof id !== 'string' || !fullId.test(id)) {
    return '写入结果未知，请先查库。操作 ID ' + operation + '。';
  }
  try {
    const item = await entry(runtime, id);
    if (item.title === title && item.content.trim() === content &&
        item.parent_id === parent.id && item.importance === 'important') {
      onVerified?.(id);
      return '已写入并回读核验（' + id.slice(0, 8) + '）。';
    }
    return '已收到写入回执，回读内容不一致（' + id.slice(0, 8) + '）。';
  } catch (error) {
    console.error('Respire write read-back unavailable:', error.code ?? error.name, error.status ?? null, error.message);
    return '已收到写入回执，回读待确认（' + id.slice(0, 8) + '）。';
  }
}
