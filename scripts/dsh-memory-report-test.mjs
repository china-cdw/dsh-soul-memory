// 离线体检报告回归：只读、计数一致、只列 id、旧库兼容与空 scope。
import { existsSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assert, makeHome, suite } from './_testkit.mjs';
import { Store } from '../src/store.js';
import { openQuestion } from '../src/questions.js';
import { projectScope } from '../src/util.js';
import { buildReport } from './memory-report.mjs';

const t = suite('离线记忆体检报告');
const home = await makeHome('dsh-memory-report-');
const dbPath = join(home.dir, 'dsh-soul', 'desktop', 'evolve.sqlite');
const scope = projectScope({ id: 's', header: { cwd: 'C:/proj/report' } });
const now = Date.UTC(2026, 10, 29);
const DAY = 86400000;

const store = new Store(dbPath, { maxNodes: 50, now: () => now });
store.recordNodes(scope, {
  nodes: [
    { id: 'n-stale', kind: 'constraint', claim: '机密正文ABC', hash: 'dup', seq: 1 },
    { id: 'n-dup', kind: 'decision', claim: '重复正文DEF', hash: 'dup', seq: 2 },
    { id: 'n-orphan', kind: 'progress', claim: '孤儿正文GHI', seq: 3 },
    { id: 'n-sensitive', kind: 'reference', claim: '敏感正文JKL', sensitive: true, sensitive_reason: '历史标记（请复核）', seq: 4 },
  ],
  edges: [{ src: 'n-stale', dst: 'n-dup', rel: 'supports' }],
});
store.db.prepare('UPDATE node SET recorded_at=?, seen=? WHERE id=?').run(now - 120 * DAY, now - 100 * DAY, 'n-stale');
store.db.prepare('UPDATE node SET seen=? WHERE id=?').run(now - 100 * DAY, 'n-orphan');
store.close();

await openQuestion({ scope, text: '等厂家回函' });
const notes = {
  version: 1,
  notes: [{
    id: 'legacy-sensitive', title: '历史敏感结论', created: '2025-01-01T00:00:00.000Z',
    sensitive: true, sensitiveReason: '历史标记（请复核）', scope,
  }, {
    id: 'front-only', title: '文件标记敏感', created: '2025-02-01T00:00:00.000Z', scope,
  }],
};
await writeFile(join(home.dir, 'memory', 'index.json'), JSON.stringify(notes, null, 2), 'utf8');
await mkdir(join(home.dir, 'memory', 'notes'), { recursive: true });
await writeFile(join(home.dir, 'memory', 'notes', 'front-only.md'),
  '---\nid: front-only\ntitle: 文件标记敏感\nsensitive: true\nsensitiveReason: 文件标记（请复核）\n---\n\n正文 FRONTSECRET\n', 'utf8');

const before = await stat(dbPath);
const md = await buildReport({ dbPath, scope, now, staleDays: 90 });
const after = await stat(dbPath);

await t.test('计数与库一致，列出孤儿、重复、过期与待复核', () => {
  assert.match(md, /节点：4（活跃 4/);
  assert.match(md, /边：1/);
  assert.ok(md.includes('`n-orphan`'), md);
  assert.ok(md.includes('2 条：'), md);
  assert.ok(md.includes('`n-stale`'), md);
  assert.ok(md.includes('`n-sensitive`'), md);
  assert.ok(md.includes('`legacy-sensitive`'), md);
  assert.ok(md.includes('`front-only`'), md);
  assert.ok(md.includes('未闭合问题'), md);
});

await t.test('报告不含正文', () => {
  for (const secret of ['机密正文ABC', '重复正文DEF', '孤儿正文GHI', '敏感正文JKL']) {
    assert.equal(md.includes(secret), false, secret);
  }
});

await t.test('只读：数据库 mtime/大小不变', () => {
  assert.equal(before.mtimeMs, after.mtimeMs);
  assert.equal(before.size, after.size);
});

await t.test('只改 front-matter 的敏感笔记也进待复核，不含正文', () => {
  assert.ok(md.includes('`front-only`'), md);
  assert.equal(md.includes('FRONTSECRET'), false, md);
});

await t.test('--reviews-file 生效：已确认条目从待复核消失', async () => {
  const reviewsFile = join(home.dir, 'custom-reviews.jsonl');
  await writeFile(reviewsFile, JSON.stringify({
    v: 1, event: 'confirmed', scope, id: 'legacy-sensitive', kind: 'note', reason: '请复核', at: new Date().toISOString(),
  }) + '\n', 'utf8');
  const filtered = await buildReport({ dbPath, scope, now, staleDays: 90, reviewsFile });
  assert.equal(filtered.includes('`legacy-sensitive`'), false, filtered);
  assert.ok(filtered.includes('`front-only`'), filtered);
});

await t.test('空 scope 出空报告，不报错', async () => {
  const empty = await buildReport({ dbPath, scope: 'project:empty', now, staleDays: 90 });
  assert.match(empty, /节点：0/);
  assert.match(empty, /\(无\)|（无）/);
});

await home.cleanup();
t.finish();
