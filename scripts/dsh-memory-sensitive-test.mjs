// 敏感复核队列回归：pending 只给标题原因、confirm 只记账不改标记、scope 隔离与审计。
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assert, callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';
import { confirmReview, reviewsPath } from '../src/sensitive-review.js';
import { projectScope } from '../src/util.js';

const t = suite('敏感复核队列');
const home = await makeHome('dsh-sensitive-review-');
const world = makeCtx();
const audits = [];
registerCoreMemory(world.ctx, {
  core: true, questions: false, checklists: false, handoff: false,
  sensitiveNodes: async () => [{ id: 'node-legacy', kind: 'constraint', reason: '历史标记（0.4.20 自动标记，请复核）' }],
  auditReview: async (_agent, detail) => { audits.push(detail); },
});
await waitFor(() => existsSync(join(home.dir, 'memory', 'MEMORY.md')), { label: 'bootstrap' });
const agent = { session: { id: 'sess-sensitive', header: { cwd: 'C:/proj/sensitive' } } };
const other = { session: { id: 'sess-sensitive-b', header: { cwd: 'C:/proj/sensitive-b' } } };
const call = (name, args, who = agent) => callTool(world.tools, name, args, { agent: who });
const scope = projectScope(agent.session);

const written = await call('memory_write', {
  title: '待复核患者信息',
  content: '患者张伟，剂量 5mg 正文不应出现 SECRETBODY',
});
const noteId = /\[([^\]]+)\]/.exec(written)[1];
// 模拟 0.4.20 的历史敏感标记：两处都写「请复核」。
const noteFile = join(home.dir, 'memory', 'notes', noteId + '.md');
const raw = await readFile(noteFile, 'utf8');
const marked = raw.includes('sensitive: true')
  ? raw.replace('sensitive: true', 'sensitive: true\nsensitiveReason: 历史标记（请复核）')
  : raw.replace('---\n', '---\nsensitive: true\nsensitiveReason: 历史标记（请复核）\n');
await writeFile(noteFile, marked, 'utf8');
const indexPath = join(home.dir, 'memory', 'index.json');
const index = JSON.parse(await readFile(indexPath, 'utf8'));
const entry = index.notes.find((n) => n.id === noteId);
entry.sensitive = true;
entry.sensitiveReason = '历史标记（请复核）';
await writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8');

await t.test('pending 只列标题与原因，不露正文', async () => {
  const text = await call('memory_sensitive', { action: 'pending' });
  assert.ok(text.includes(noteId), text);
  assert.ok(text.includes('历史标记（请复核）'), text);
  assert.ok(text.includes('node-legacy'), text);
  assert.equal(text.includes('SECRETBODY'), false, text);
  assert.equal(text.includes('5mg'), false, text);
});

await t.test('confirm 后该条从 pending 消失，但标记仍在', async () => {
  const res = await call('memory_sensitive', { action: 'confirm', id: noteId });
  assert.ok(res.includes('已确认保留'), res);
  const text = await call('memory_sensitive', { action: 'pending' });
  assert.equal(text.includes(noteId), false, text);
  assert.ok(text.includes('node-legacy'), text);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].id, noteId);
  const read = await call('memory_read', { id: noteId });
  assert.ok(read.includes('敏感内容'), read);
});

await t.test('confirm 不存在的条目报 E_NOT_FOUND，不建多余记录', async () => {
  const res = await call('memory_sensitive', { action: 'confirm', id: 'no-such-id' });
  assert.match(res, /E_NOT_FOUND/);
  assert.equal(audits.length, 1);
});

await t.test('只改 front-matter 的敏感笔记也进 pending', async () => {
  const w = await call('memory_write', { title: '只改文件的敏感条目', content: '正文 FRONTSECRET 不应出现' });
  const id = /\[([^\]]+)\]/.exec(w)[1];
  const file = join(home.dir, 'memory', 'notes', id + '.md');
  const text = await readFile(file, 'utf8');
  const marked = text.includes('sensitive: true')
    ? text.replace('sensitive: true', 'sensitive: true\nsensitiveReason: 文件标记（请复核）')
    : text.replace('---\n', '---\nsensitive: true\nsensitiveReason: 文件标记（请复核）\n');
  await writeFile(file, marked, 'utf8');
  const pending = await call('memory_sensitive', { action: 'pending' });
  assert.ok(pending.includes(id), pending);
  assert.ok(pending.includes('文件标记（请复核）'), pending);
  assert.equal(pending.includes('FRONTSECRET'), false, pending);
});

await t.test('复核按 scope 隔离：B 项目仍看到自己的待复核项', async () => {
  const text = await call('memory_sensitive', { action: 'pending' }, other);
  assert.ok(text.includes('node-legacy'), text);
  assert.equal(text.includes(noteId), false, text);
});

await t.test('确认账本文件存在且不含正文', async () => {
  assert.ok(existsSync(reviewsPath()));
  await confirmReview(scope, { id: 'review-private', kind: 'note', reason: '请复核 <private>内部备注不应落盘</private>' });
  const rawReview = await readFile(reviewsPath(), 'utf8');
  assert.equal(rawReview.includes('SECRETBODY'), false);
  assert.equal(rawReview.includes('请复核'), true);
  assert.equal(rawReview.includes('内部备注'), false);
});

await home.cleanup();
t.finish();
