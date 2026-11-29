// 项目交接卡回归：显式调用、只给标题与计数、scope 隔离、关闭开关零行为。
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assert, callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';
import { checklistsPath } from '../src/checklists.js';
import { questionsPath } from '../src/questions.js';

const t = suite('项目交接卡');
const home = await makeHome('dsh-soul-handoff-');
const world = makeCtx();
const DAY = 86400000;
registerCoreMemory(world.ctx, {
  core: true, questions: true, checklists: true, handoff: true,
  reviewSummary: async () => ({ count: 2, earliest: Date.now() - 120 * DAY }),
});
await waitFor(() => existsSync(join(home.dir, 'memory', 'MEMORY.md')), { label: 'bootstrap' });
const a = { session: { id: 'sess-handoff-a', header: { cwd: 'C:/proj/handoff-a' } } };
const b = { session: { id: 'sess-handoff-b', header: { cwd: 'C:/proj/handoff-b' } } };
const call = (name, args, who = a) => callTool(world.tools, name, args, { agent: who });

await t.test('新项目调用返回空卡，不建账本文件', async () => {
  const card = await call('memory_handoff', {});
  assert.ok(card.includes('项目交接卡'), card);
  assert.equal(card.includes('最近结论'), false, card);
  assert.equal(existsSync(questionsPath()), false);
  assert.equal(existsSync(checklistsPath()), false);
});

const written = await call('memory_write', {
  title: '交接测试结论标题',
  content: '这段正文不应该出现在交接卡里 XYZSECRET',
});
const noteId = /\[([^\]]+)\]/.exec(written)[1];
const olderWritten = await call('memory_write', { title: '久未更新结论标题', content: '更旧的正文 OLDSECRET' });
const olderId = /\[([^\]]+)\]/.exec(olderWritten)[1];
const indexPath = join(home.dir, 'memory', 'index.json');
const index = JSON.parse(await readFile(indexPath, 'utf8'));
for (const entry of index.notes) {
  if (entry.id === noteId) { entry.created = '2024-01-01T00:00:00.000Z'; entry.updated = '2026-01-02T00:00:00.000Z'; }
  if (entry.id === olderId) { entry.created = '2025-01-01T00:00:00.000Z'; entry.updated = '2024-01-01T00:00:00.000Z'; }
}
index.notes.sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')));
await writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8');
await call('memory_question', { action: 'open', text: '等厂家回函' });
await call('memory_checklist', { action: 'init' });
await call('memory_checklist', { action: 'check', id: 'c1' });

await t.test('交接卡汇总标题与计数，不带正文', async () => {
  const card = await call('memory_handoff', {});
  assert.ok(card.includes('交接测试结论标题'), card);
  assert.ok(card.includes('未闭合问题：1 条'), card);
  assert.ok(card.includes('待复核约束：2 条'), card);
  assert.ok(card.includes('交付规格：1/5'), card);
  assert.equal(card.includes('XYZSECRET'), false, card);
  assert.ok(card.includes(noteId), card);
});

await t.test('最近结论按时间倒序，不列未核项文本', async () => {
  const card = await call('memory_handoff', {});
  const newer = card.indexOf('交接测试结论标题');
  const older = card.indexOf('久未更新结论标题');
  assert.ok(newer >= 0 && older >= 0 && newer < older, card);
  assert.equal(card.includes('连续页码'), false, card);
  assert.ok(card.includes('用 memory_checklist list 看未核项'), card);
});

await t.test('跨项目不串数据', async () => {
  const card = await call('memory_handoff', {}, b);
  assert.equal(card.includes('交接测试结论标题'), false, card);
  assert.equal(card.includes('等厂家回函'), false, card);
  assert.equal(card.includes('交付规格'), false, card);
});

await home.cleanup();

const offHome = await makeHome('dsh-soul-handoff-off-');
const offWorld = makeCtx();
registerCoreMemory(offWorld.ctx, { core: true, questions: false, checklists: false, handoff: false });
await waitFor(() => existsSync(join(offHome.dir, 'memory', 'MEMORY.md')), { label: 'off bootstrap' });

await t.test('handoff=false 不注册工具', async () => {
  assert.equal(offWorld.tools.has('memory_handoff'), false);
});

await offHome.cleanup();
t.finish();
