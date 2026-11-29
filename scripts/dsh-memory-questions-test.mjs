// 未闭合问题账本回归：默认空账本不改简报、开/触碰/闭合/放弃、scope 隔离、关闭开关。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';

const homeOff = await makeHome('dsh-soul-question-off-');
const off = makeCtx();
registerCoreMemory(off.ctx, { core: true, questions: false });
await waitFor(() => existsSync(join(homeOff.dir, 'memory', 'MEMORY.md')), { label: '关闭账本时的 bootstrap' });
await homeOff.cleanup();

const home = await makeHome('dsh-soul-question-');
const world = makeCtx();
registerCoreMemory(world.ctx, { core: true, questions: true });
await waitFor(() => existsSync(join(home.dir, 'memory', 'MEMORY.md')), { label: '问题账本 bootstrap' });

const agentA = { session: { id: 'sess-question-a', header: { cwd: 'C:/proj/a' } } };
const agentB = { session: { id: 'sess-question-b', header: { cwd: 'C:/proj/b' } } };
const brief = () => callTool(world.tools, 'memory_brief', {}, { agent: agentA });
const ask = (args, agent = agentA) => callTool(world.tools, 'memory_question', args, { agent });
const ids = (text) => [...text.matchAll(/\[(q-[^\]]+)\]/g)].map((m) => m[1]);
const ledgerFile = () => join(home.dir, 'memory', 'QUESTIONS.jsonl');
const fakeToken = 'sk-' + 'abcdefghijklmnopqrstuvwx';
const t = suite('问题账本');

let first = ''; let second = ''; let third = '';

await t.test('questions=false 时不注册工具、不建账本文件', async () => {
  assert.equal(off.tools.has('memory_question'), false, '关闭时不应注册 memory_question');
  assert.equal(existsSync(join(homeOff.dir, 'memory', 'QUESTIONS.jsonl')), false, '关闭时不应创建账本文件');
});

await t.test('默认空账本：简报不出现「未闭合问题」，也不建文件', async () => {
  const text = await brief();
  assert.equal(text.includes('未闭合问题'), false, text.slice(0, 400));
  assert.equal(existsSync(ledgerFile()), false, '空账本不应提前建文件');
});

await t.test('开三条问题，清单按最后触碰从新到旧', async () => {
  const a = await ask({ action: 'open', text: '等厂家回函确认资质。', owner: '厂家' });
  await new Promise((r) => setTimeout(r, 5));
  const b = await ask({ action: 'open', text: '待复核这条结论是否还成立。' });
  await new Promise((r) => setTimeout(r, 5));
  const c = await ask({ action: 'open', text: '等临床反馈再决定是否写进文档。' });
  first = ids(a)[0]; second = ids(b)[0]; third = ids(c)[0];
  assert.ok(first && second && third, '三条问题都应返回 id');
  const list = await ask({ action: 'list' });
  assert.ok(list.indexOf('等临床反馈') < list.indexOf('待复核') && list.indexOf('待复核') < list.indexOf('等厂家回函'), list);
  assert.equal(ids(list).length, 3, '默认清单只列三条未闭合');
});

await t.test('标上一处私密与凭据后，账本不落原文', async () => {
  await ask({ action: 'open', text: '联系厂家，<private>密码 hunter2-secret</private> 用 ' + fakeToken + ' 登录。' });
  const raw = await readFile(ledgerFile(), 'utf8');
  assert.equal(raw.includes('hunter2-secret'), false, '私密段不应落账本');
  assert.equal(raw.includes(fakeToken), false, '凭据不应落账本');
  assert.ok(raw.includes('联系厂家'), '非私密部分应保留');
});

await t.test('触碰旧问题后排到最前', async () => {
  await new Promise((r) => setTimeout(r, 25));
  await ask({ action: 'touch', id: first });
  const list = await ask({ action: 'list' });
  assert.equal(ids(list)[0], first, list);
  assert.ok(list.includes('未闭合'));
});

await t.test('闭合会写结论、默认写归档，之后不再出现在未闭合清单', async () => {
  const message = await ask({ action: 'close', id: second, conclusion: '已确认只在本地跑，不接外部接口。' });
  assert.ok(message.includes('已保存归档记忆'), message);
  const openList = await ask({ action: 'list' });
  assert.equal(ids(openList).includes(second), false, '闭合后不应还在未闭合清单');
  const all = await ask({ action: 'list', all: true });
  assert.ok(all.includes('已闭合') && all.includes('结论：已确认只在本地跑'), all);
  const index = JSON.parse(await readFile(join(home.dir, 'memory', 'index.json'), 'utf8'));
  const note = (index.notes || []).find((n) => String(n.title || '').startsWith('问题结论：'));
  assert.ok(note, '闭合结论应写入归档索引');
  const read = await callTool(world.tools, 'memory_read', { id: note.id }, agentA);
  assert.ok(read.includes('已确认只在本地跑，不接外部接口。'), read.slice(0, 300));
});

await t.test('放弃不写归档，但 all 可见原因；已关闭的不能再触碰', async () => {
  const indexBefore = JSON.parse(await readFile(join(home.dir, 'memory', 'index.json'), 'utf8')).notes.length;
  const message = await ask({ action: 'abandon', id: third, reason: '厂家停止维护，这件事不跟了。' });
  assert.ok(message.includes('已放弃'), message);
  const all = await ask({ action: 'list', all: true });
  assert.ok(all.includes('已放弃') && all.includes('厂家停止维护'));
  const indexAfter = JSON.parse(await readFile(join(home.dir, 'memory', 'index.json'), 'utf8')).notes.length;
  assert.equal(indexAfter, indexBefore, '放弃不应新增归档');
  const touch = await ask({ action: 'touch', id: third });
  assert.ok(touch.includes('已放弃') && touch.includes('不能再改'), touch);
});

await t.test('按项目隔离：B 项目看不到 A 项目的问题', async () => {
  await ask({ action: 'open', text: 'B 项目自己的事。' }, agentB);
  const bList = await ask({ action: 'list' }, agentB);
  assert.ok(bList.includes('B 项目自己的事'));
  assert.equal(bList.includes('等厂家回函'), false, 'B 不应看到 A 的问题');
  assert.equal((await ask({ action: 'list' })).includes('B 项目自己的事'), false, 'A 也不应看到 B 的问题');
});

await t.test('闭合缺结论时明确报参数错误', async () => {
  const message = await ask({ action: 'close', id: first, conclusion: '  ' });
  assert.ok(message.includes('E_ARG') && message.includes('conclusion'), message);
});

t.finish();
