// 领域别名表回归：一层扩展、别名命中标注、空表/坏表零回归、工具增删与关闭开关。
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assert, callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';
import { aliasesPath, expandAliases } from '../src/memory/aliases.js';

const t = suite('领域别名表');
const home = await makeHome('dsh-soul-aliases-');
const world = makeCtx();
const graphQueries = [];
registerCoreMemory(world.ctx, {
  core: true, questions: false, checklists: false, handoff: false, conflicts: false, aliases: true,
  graphSearch: async (agent, query, extraTerms) => {
    graphQueries.push({ query, extraTerms });
    return [{ id: 'graph-1', kind: 'constraint', claim: '监护仪功率 3.5 kW', evidence: '图谱摘要',
      ...(extraTerms && extraTerms.length ? { alias: true } : {}) }];
  },
});
await waitFor(() => existsSync(join(home.dir, 'memory', 'MEMORY.md')), { label: 'bootstrap' });
const agent = { session: { id: 'sess-aliases', header: { cwd: 'C:/proj/aliases' } } };
const call = (name, args) => callTool(world.tools, name, args, { agent });

const groups = [{ canonical: '监护仪', aliases: ['patient monitor', 'ePM10M', '病人监护仪'] }];
await writeFile(aliasesPath(), JSON.stringify({ version: 1, groups }), 'utf8');

await t.test('纯函数只做一层扩展，返回命中的别名', async () => {
  const result = await expandAliases('查 ePM10M 的功率');
  assert.deepEqual(result.terms, ['监护仪']);
  assert.ok(result.hits.some((h) => h.alias === 'ePM10M'), JSON.stringify(result));
});

await t.test('别名表工具可增删查，写入前脱敏', async () => {
  const list = await call('memory_aliases', { action: 'list' });
  assert.ok(list.includes('监护仪'), list);
  const added = await call('memory_aliases', {
    action: 'add', canonical: '培养箱', aliases: 'YP-90AC,婴儿培养箱,<private>内部价</private>',
  });
  assert.ok(added.includes('已保存'), added);
  const raw = await readFile(aliasesPath(), 'utf8');
  assert.equal(raw.includes('内部价'), false, raw);
  const removed = await call('memory_aliases', { action: 'remove', canonical: '培养箱' });
  assert.ok(removed.includes('已移除'), removed);
});

const written = await call('memory_write', {
  title: '监护仪额定功率',
  content: '额定功率 3.5 kW，型号见确认函。',
});
assert.match(written, /已保存归档记忆/);

await t.test('用别名检索能命中并标注「别名命中」', async () => {
  const text = await call('memory_search', { query: 'ePM10M' });
  assert.ok(text.includes('监护仪额定功率'), text);
  assert.ok(text.includes('别名命中'), text);
  assert.ok(graphQueries.some((q) => Array.isArray(q.extraTerms) && q.extraTerms.includes('监护仪')), JSON.stringify(graphQueries));
  assert.ok(text.includes('图谱摘要') || text.includes('会话图谱'), text);
});

await t.test('坏 JSON 回落空表，不报错也不扩展', async () => {
  await writeFile(aliasesPath(), '{ 不是 JSON', 'utf8');
  const result = await expandAliases('ePM10M');
  assert.deepEqual(result.terms, []);
  const text = await call('memory_search', { query: 'ePM10M功率' });
  assert.equal(text.includes('别名命中'), false, text);
});

await home.cleanup();

const offHome = await makeHome('dsh-soul-aliases-off-');
const offWorld = makeCtx();
const offQueries = [];
registerCoreMemory(offWorld.ctx, {
  core: true, questions: false, checklists: false, handoff: false, conflicts: false, aliases: false,
  graphSearch: async (_agent, query, extraTerms) => { offQueries.push({ query, extraTerms }); return []; },
});
await waitFor(() => existsSync(join(offHome.dir, 'memory', 'MEMORY.md')), { label: 'off bootstrap' });
await writeFile(aliasesPath(), JSON.stringify({ version: 1, groups }), 'utf8');

await t.test('aliases=false 不注册工具、不传扩展词', async () => {
  const offAgent = { session: { id: 'sess-off', header: { cwd: 'C:/proj/off' } } };
  assert.equal(offWorld.tools.has('memory_aliases'), false);
  await callTool(offWorld.tools, 'memory_search', { query: 'ePM10M' }, { agent: offAgent });
  assert.ok(offQueries.some((q) => !q.extraTerms || !q.extraTerms.length), JSON.stringify(offQueries));
});

await offHome.cleanup();
t.finish();
