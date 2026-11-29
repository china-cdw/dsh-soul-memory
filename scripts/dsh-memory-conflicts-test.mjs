// 结构化冲突预警回归：确定性规则、只列候选不带正文、取代链排除、关闭零行为。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assert, callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';
import { findConflicts } from '../src/memory/conflicts.js';

const t = suite('结构化冲突预警');
const nodes = [
  { id: 'a1', kind: 'constraint', claim: '监护仪功率 3.5 kW（内部机密AAA）', terms: ['监护仪', '功率', 'kW'], hash: 'h1' },
  { id: 'a2', kind: 'constraint', claim: '监护仪功率 5.0 kW（内部机密BBB）', terms: ['监护仪', '功率', 'kW'], hash: 'h2' },
  { id: 'b1', kind: 'decision', claim: '支持使用国产设备', terms: ['支持', '国产', '设备'], hash: 'h3' },
  { id: 'b2', kind: 'decision', claim: '不支持使用国产设备', terms: ['支持', '国产', '设备'], hash: 'h4' },
  { id: 'c1', kind: 'constraint', claim: '旧结论 1.0 kW', terms: ['监护仪', '功率', 'kW'], hash: 'h5', valid_to: 1 },
  { id: 'd1', kind: 'progress', claim: '无关事项', terms: ['其他'], hash: 'h6' },
];

await t.test('纯函数按确定性规则找候选，排除已取代节点', () => {
  const pairs = findConflicts(nodes);
  assert.equal(pairs.length, 2, JSON.stringify(pairs));
  assert.ok(pairs.some((p) => p.a === 'a1' && p.b === 'a2' && p.reason === '数值不同'), JSON.stringify(pairs));
  assert.ok(pairs.some((p) => p.a === 'b1' && p.b === 'b2' && p.reason === '结论相反'), JSON.stringify(pairs));
  assert.equal(pairs.some((p) => p.a === 'c1' || p.b === 'c1'), false, '已取代节点不能进候选');
  assert.deepEqual(findConflicts(nodes), findConflicts(nodes.slice().reverse()), '输入顺序不应影响输出');
});

const home = await makeHome('dsh-soul-conflicts-');
const world = makeCtx();
registerCoreMemory(world.ctx, {
  core: true, questions: false, checklists: false, handoff: false, conflicts: true,
  conflictProvider: async (_agent, { limit } = {}) => findConflicts(nodes, { limit }),
});
await waitFor(() => existsSync(join(home.dir, 'memory', 'MEMORY.md')), { label: 'bootstrap' });
const agent = { session: { id: 'sess-conflicts', header: { cwd: 'C:/proj/conflicts' } } };

await t.test('工具只列 id、键与规则名，不露正文', async () => {
  const text = await callTool(world.tools, 'memory_conflicts', {}, { agent });
  assert.ok(text.includes('`a1` ↔ `a2`'), text);
  assert.ok(text.includes('数值不同'), text);
  assert.ok(text.includes('结论相反'), text);
  assert.equal(text.includes('内部机密AAA'), false, text);
  assert.equal(text.includes('国产设备'), false, text);
  assert.ok(text.includes('不自动取代'), text);
});

await t.test('limit 生效', async () => {
  const text = await callTool(world.tools, 'memory_conflicts', { limit: 1 }, { agent });
  assert.equal((text.match(/^- `/gm) || []).length, 1, text);
});

await home.cleanup();

const offHome = await makeHome('dsh-soul-conflicts-off-');
const offWorld = makeCtx();
registerCoreMemory(offWorld.ctx, { core: true, questions: false, checklists: false, handoff: false, conflicts: false });
await waitFor(() => existsSync(join(offHome.dir, 'memory', 'MEMORY.md')), { label: 'off bootstrap' });

await t.test('conflicts=false 不注册工具', () => {
  assert.equal(offWorld.tools.has('memory_conflicts'), false);
});

await offHome.cleanup();
t.finish();
