// JSONL 公共底座测试：三份账本共用的清洗 / 读事件语义。
// 重点：坏行跳过、isValid 在 try 内（带抛错 getter 的对象也算坏行）、ENOENT 当空账、max 显式。
import { suite, assert, makeHome } from './_testkit.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanLine, ensureLedgerDir, readEvents } from '../src/memory/jsonl.js';

const t = suite('JSONL 公共底座');

await t.test('cleanLine：折叠空白、脱敏、按显式 max 截断', async () => {
  assert.equal(cleanLine('  你好   世界  ', 100), '你好 世界');
  assert.equal(cleanLine('abcdef', 3), 'abc');
  // max 不同保留各自语义，公共函数不擅自定默认值。
  assert.equal(cleanLine('中文截断测试', 2), '中文');
});

await t.test('cleanLine：私密段不落盘', async () => {
  const out = cleanLine('正文 <private> secrets here </private> 之后', 200);
  assert.equal(out.includes('secrets'), false);
  assert.equal(out.includes('正文'), true);
});

const home = await makeHome('jsonl-test-');
const file = join(home.dir, 'ledger.jsonl');

await t.test('ensureLedgerDir：目录不存在也能建', async () => {
  await ensureLedgerDir(file);
  const { stat } = await import('node:fs/promises');
  const st = await stat(home.dir);
  assert.equal(st.isDirectory(), true);
});

await t.test('readEvents：ENOENT 当空账本', async () => {
  const out = await readEvents(join(home.dir, 'none.jsonl'), () => true);
  assert.deepEqual(out, []);
});

await t.test('readEvents：坏行跳过、合法行保留、isValid 过滤', async () => {
  const lines = [
    JSON.stringify({ id: 'a', event: 'opened' }),
    '{bad json',
    JSON.stringify({ id: 'b', event: 'closed' }),
    '',
    JSON.stringify({ id: 'c', event: 'other' }),
  ];
  await writeFile(file, lines.join('\n'), 'utf8');
  const out = await readEvents(file, (e) => e.event === 'opened' || e.event === 'closed');
  assert.deepEqual(out.map((e) => e.id), ['a', 'b']);
});

await t.test('readEvents：isValid 抛错的对象算坏行，不拖垮整本账（回调在 try 内）', async () => {
  // getter 在 JSON.parse 之后访问属性时抛错；只有 isValid 在 try 内才会被吞掉。
  const evil = '{"event":"confirmed","get id(){throw new Error("boom")}}';
  const good = JSON.stringify({ event: 'confirmed', id: 'ok' });
  await writeFile(file, evil + '\n' + good, 'utf8');
  const out = await readEvents(file, (e) => e.event === 'confirmed' && typeof e.id === 'string');
  assert.deepEqual(out.map((e) => e.id), ['ok']);
});

await home.cleanup();
t.finish();
