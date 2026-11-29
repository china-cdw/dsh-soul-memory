// 敏感复核队列：只记「谁在什么时候确认保留这条敏感」，不改笔记正文、不改图谱标记。
//
// 为什么单独一个 JSONL：0.4.21 给历史标记写了「请复核」，但没有复核入口；
// 在 front-matter 或 node.sensitive_reason 上加状态会改动已闭环的标记语义，
// 这里用追加账本做派生记录，删除账本只会让条目重新回到待复核队列，不会丢数据。
import { appendFile, readFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { memoryPath, withFileLock } from './memory/util.js';
import { stripPrivate } from './memory/private.js';
import { redact } from './util.js';

export function reviewsPath() {
  return memoryPath('SENSITIVE_REVIEWS.jsonl');
}

async function readEvents(file = reviewsPath()) {
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && (event.event === 'confirmed' || event.event === 'unconfirmed') &&
        typeof event.scope === 'string' && typeof event.id === 'string') out.push(event);
    } catch { /* 单行损坏不拖垮整本账 */ }
  }
  return out;
}

/** 当前 scope 已确认过的 id；delete 记录会覆盖 confirm，便于撤销复核。 */
export async function reviewedIds(scope, file = reviewsPath()) {
  const ids = new Set();
  for (const event of await readEvents(file)) {
    if (event.scope !== scope) continue;
    if (event.event === 'confirmed') ids.add(event.id);
    else if (event.event === 'unconfirmed') ids.delete(event.id);
  }
  return ids;
}

export async function confirmReview(scope, { id, kind = 'note', reason = '' }) {
  const cleanId = String(id ?? '').trim();
  if (!cleanId || /[\r\n]/.test(cleanId)) throw new Error('id 不合法');
  await mkdir(dirname(reviewsPath()), { recursive: true });
  const event = {
    v: 1,
    event: 'confirmed',
    scope,
    id: cleanId,
    kind: kind === 'node' ? 'node' : 'note',
    reason: redact(stripPrivate(String(reason ?? '')).text).replace(/\s+/g, ' ').trim().slice(0, 200),
    at: new Date().toISOString(),
  };
  await withFileLock(reviewsPath(), async () => {
    await appendFile(reviewsPath(), JSON.stringify(event) + '\n', 'utf8');
  });
  return event;
}
