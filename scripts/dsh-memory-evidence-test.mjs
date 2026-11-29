// 证据位置与交付规格清单回归：写入、读取、检索、导出、敏感遮蔽、关闭开关与 scope 隔离。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';
import { redactEvidenceMeta } from '../src/evidence.js';
import { noteIsSensitive } from '../src/note-sensitivity.js';
import { checklistTemplatePath, checklistsPath } from '../src/checklists.js';
import { projectScope } from '../src/util.js';
import { Store } from '../src/store.js';
import { buildMarkdown } from './export-memory-md.mjs';

const t = suite('证据位置与交付规格清单');
const phone = '138' + '12345678';
const token = 'sk-' + 'abcdefghijklmnopqrstuvwx';

// ---------- N-1：证据位置 ----------
const home = await makeHome('dsh-soul-evidence-');
const world = makeCtx();
registerCoreMemory(world.ctx, { core: true, questions: false, checklists: false });
await waitFor(() => existsSync(join(home.dir, 'memory', 'MEMORY.md')), { label: '证据 bootstrap' });
const agent = { session: { id: 'sess-evidence', header: { cwd: 'C:/proj/evidence' } } };
const scope = projectScope(agent.session);
const call = (name, args, who = agent) => callTool(world.tools, name, args, { agent: who });

// 模拟用户直接改笔记文件：只动 front-matter，不碰索引。
async function markSensitive(id) {
  const file = join(home.dir, 'memory', 'notes', id + '.md');
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.replace(/^---\n/, '---\nsensitive: true\n'), 'utf8');
}

const writeNormal = await call('memory_write', {
  title: '功率确认',
  content: '厂家确认额定功率为 3.5 kW。',
  tags: ['投标', '参数'],
  evidence: [
    { path: 'C' + ':/Users/Administrator/Documents/确认函.pdf', locator: '第 3 页 2.1', quote: '额定功率 3.5 kW；<private>内部价 1.2 万</private>', priority: '确认函' },
    { path: '../secret/说明书.docx', locator: '§4', quote: '重量 12 kg', priority: '说明书' },
  ],
});
assert.match(writeNormal, /已保存归档记忆/);
assert.match(writeNormal, /已绑定 2 条证据/);
const normalId = /\[([^\]]+)\]/.exec(writeNormal)[1];

await t.test('证据写入后读取带位置与摘录，绝对路径只留文件名', async () => {
  const text = await call('memory_read', { id: normalId });
  assert.ok(text.includes('- 证据：确认函.pdf（第 3 页 2.1） · 厂家确认函'), text);
  assert.ok(text.includes('摘录：额定功率 3.5 kW'), text);
  assert.ok(text.includes('- 证据：说明书.docx（§4） · 说明书'), text);
  assert.equal(text.includes('C:/Users'), false, '绝对路径不应落盘');
  assert.equal(text.includes('内部价'), false, '<private> 不应出现在摘录里');
});

await t.test('列表显示证据条数，检索带位置与摘录', async () => {
  const listed = await call('memory_list', {});
  assert.ok(listed.includes('（证据 2）'), listed);
  const found = await call('memory_search', { query: '功率确认' });
  assert.ok(found.includes('证据：确认函.pdf（第 3 页 2.1） · 厂家确认函'), found);
  assert.ok(found.includes('额定功率 3.5 kW'), found);
});

await t.test('没有证据的笔记不多出证据段', async () => {
  const res = await call('memory_write', { title: '无证据笔记', content: '这条没有证据位置。' });
  const id = /\[([^\]]+)\]/.exec(res)[1];
  const text = await call('memory_read', { id });
  assert.equal(text.includes('证据：'), false, text);
});

const writeSensitive = await call('memory_write', {
  title: '剂量确认',
  content: '患者：张伟，手机号 ' + phone + '，剂量 5mg。',
  evidence: [{ path: 'C:/资料/病历摘要.pdf', locator: '第 1 页', quote: '患者自述剂量 5mg', priority: '说明书' }],
});
const sensitiveId = /\[([^\]]+)\]/.exec(writeSensitive)[1];

await t.test('敏感笔记：读取只留位置，摘录隐藏', async () => {
  const text = await call('memory_read', { id: sensitiveId });
  assert.ok(text.includes('- 证据：病历摘要.pdf（第 1 页） · 说明书'), text);
  assert.ok(text.includes('〔摘录已隐藏（敏感）〕'), text);
  assert.equal(text.includes('患者自述剂量'), false, '敏感摘录不应出现');
});

await t.test('敏感笔记：检索只露证据位置，不露摘录', async () => {
  const text = await call('memory_search', { query: '剂量确认' });
  assert.ok(text.includes('证据：病历摘要.pdf（第 1 页） · 说明书'), text);
  assert.equal(text.includes('患者自述剂量'), false, '检索不应带出敏感摘录');
  assert.equal(text.includes(phone), false, '检索不应带出号码');
});

await t.test('导出带本项目的笔记与证据，但不带正文、敏感摘录隐藏', async () => {
  const dbPath = join(home.dir, 'dsh-soul', 'desktop', 'evolve.sqlite');
  const store = new Store(dbPath, { maxNodes: 20 });
  store.close();
  const markdown = await buildMarkdown({ dbPath, scope, now: Date.UTC(2026, 0, 15), label: '证据项目' });
  assert.ok(markdown.includes('## 归档笔记'), markdown);
  assert.ok(markdown.includes('功率确认') && markdown.includes('确认函.pdf'), markdown);
  assert.ok(markdown.includes('剂量确认') && markdown.includes('病历摘要.pdf'), markdown);
  assert.equal(markdown.includes('患者自述剂量'), false, '敏感摘录不应导出');
  assert.equal(markdown.includes(phone), false, '号码不应导出');
  assert.equal(markdown.includes('厂家确认额定功率为'), false, '导出不应带笔记正文');
  assert.match(markdown, /归档笔记：3（其中历史未归属 0）/);
});

await t.test('敏感 front-matter 的 evidence 摘录被路由遮蔽', async () => {
  const raw = 'title: x\nsensitive: true\nevidence: ' + JSON.stringify([{ path: 'a.pdf', quote: '秘密摘录' }]);
  const redacted = redactEvidenceMeta(raw);
  assert.equal(redacted.includes('秘密摘录'), false, redacted);
  assert.ok(redacted.includes('a.pdf'), redacted);
});

await t.test('写入后手工标敏感：读取、检索、导出与路由都不出摘录', async () => {
  const res = await call('memory_write', {
    title: '手工标敏感',
    content: '这条正文本身不敏感。',
    evidence: [{ path: '手工确认.pdf', locator: '第 1 页', quote: '内部摘录 ABCXYZ', priority: '确认函' }],
  });
  const id = /\[([^\]]+)\]/.exec(res)[1];
  await markSensitive(id);
  const read = await call('memory_read', { id });
  assert.equal(read.includes('内部摘录 ABCXYZ'), false, read);
  const search = await call('memory_search', { query: '手工标敏感' });
  assert.equal(search.includes('内部摘录 ABCXYZ'), false, search);
  const dbPath = join(home.dir, 'dsh-soul', 'desktop', 'evolve.sqlite');
  const markdown = await buildMarkdown({ dbPath, scope, now: Date.UTC(2026, 0, 15), label: '证据项目' });
  assert.equal(markdown.includes('内部摘录 ABCXYZ'), false, markdown);
  assert.ok(markdown.includes('手工确认.pdf'), markdown);
  assert.equal(noteIsSensitive(null, 'sensitive: true\nevidence: []'), true);
});

await t.test('没有 scope 的历史笔记也导出，并标注历史未归属', async () => {
  const indexFile = join(home.dir, 'memory', 'index.json');
  const index = JSON.parse(await readFile(indexFile, 'utf8'));
  index.notes.push({
    id: 'legacy-note', title: '历史结论', tags: ['旧项目'],
    created: '2025-01-02T00:00:00.000Z', updated: '2025-01-02T00:00:00.000Z', size: 1,
    evidence: [{ path: '旧确认函.pdf', locator: '第 2 页', quote: '历史摘录 LEGACY', priority: '确认函' }],
  });
  index.notes.push({
    id: 'session-note', title: '会话级结论', tags: ['旧会话'], scope: 'session:legacy',
    created: '2025-01-03T00:00:00.000Z', updated: '2025-01-03T00:00:00.000Z', size: 1,
    evidence: [{ path: '会话记录.pdf', locator: '第 4 页', quote: '会话摘录 SESSION', priority: '其他' }],
  });
  await writeFile(indexFile, JSON.stringify(index, null, 2), 'utf8');
  await writeFile(join(home.dir, 'memory', 'notes', 'legacy-note.md'),
    '---\nid: legacy-note\ntitle: 历史结论\ntags: 旧项目\ncreated: 2025-01-02T00:00:00.000Z\nupdated: 2025-01-02T00:00:00.000Z\n---\n\n历史正文\n', 'utf8');
  await writeFile(join(home.dir, 'memory', 'notes', 'session-note.md'),
    '---\nid: session-note\ntitle: 会话级结论\ntags: 旧会话\nscope: session:legacy\ncreated: 2025-01-03T00:00:00.000Z\nupdated: 2025-01-03T00:00:00.000Z\n---\n\n会话正文\n', 'utf8');
  const dbPath = join(home.dir, 'dsh-soul', 'desktop', 'evolve.sqlite');
  const before = await buildMarkdown({ dbPath, scope, now: Date.UTC(2026, 0, 15), label: '证据项目' });
  assert.ok(before.includes('历史结论'), before);
  assert.equal((before.match(/- 归属：未归属项目（历史笔记）/g) || []).length, 2, before);
  assert.ok(before.includes('历史摘录 LEGACY'), before);
  assert.ok(before.includes('会话摘录 SESSION'), before);
  assert.match(before, /归档笔记：6（其中历史未归属 2）/);
  await markSensitive('legacy-note');
  const after = await buildMarkdown({ dbPath, scope, now: Date.UTC(2026, 0, 15), label: '证据项目' });
  assert.equal(after.includes('历史摘录 LEGACY'), false, after);
  assert.ok(after.includes('旧确认函.pdf'), after);
});

await home.cleanup();

// ---------- N-2：交付规格清单 ----------
const listHome = await makeHome('dsh-soul-checklist-');
const listWorld = makeCtx();
registerCoreMemory(listWorld.ctx, { core: true, questions: false, checklists: true });
await waitFor(() => existsSync(join(listHome.dir, 'memory', 'MEMORY.md')), { label: '清单 bootstrap' });
const aAgent = { session: { id: 'sess-list-a', header: { cwd: 'C:/proj/a' } } };
const bAgent = { session: { id: 'sess-list-b', header: { cwd: 'C:/proj/b' } } };
const listCall = (name, args, who = aAgent) => callTool(listWorld.tools, name, args, { agent: who });

await t.test('没初始化时简报不多行，也不建清单文件', async () => {
  const brief = await listCall('memory_brief', {});
  assert.equal(brief.includes('交付规格'), false, brief);
  assert.equal(existsSync(checklistsPath()), false, '空清单不应建文件');
});

await t.test('初始化默认 5 项；勾两项后 list 只剩未核项', async () => {
  const init = await listCall('memory_checklist', { action: 'init' });
  assert.match(init, /共 5 项/);
  assert.ok(existsSync(checklistsPath()));
  const all = await listCall('memory_checklist', { action: 'list', all: true });
  assert.ok(all.includes('[c1]') && all.includes('[c5]'), all);
  const check1 = await listCall('memory_checklist', { action: 'check', id: 'c1' });
  assert.match(check1, /已核 \[c1\]（1\/5）/);
  await listCall('memory_checklist', { action: 'check', id: 'c3' });
  const left = await listCall('memory_checklist', { action: 'list' });
  assert.equal(left.includes('[c1]'), false, left);
  assert.equal(left.includes('[c3]'), false, left);
  assert.ok(left.includes('[c2]') && left.includes('[c4]') && left.includes('[c5]'), left);
  const brief = await listCall('memory_brief', {});
  assert.ok(brief.includes('- 交付规格：2/5 已核'), brief);
});

await t.test('按项目隔离：B 项目看不到 A 的清单', async () => {
  const bList = await listCall('memory_checklist', { action: 'list' }, bAgent);
  assert.match(bList, /还没有清单/);
  const brief = await listCall('memory_brief', {}, bAgent);
  assert.equal(brief.includes('交付规格'), false, brief);
});

await t.test('模板里的 <private> 与凭据不落盘', async () => {
  await writeFile(checklistTemplatePath(), JSON.stringify({
    items: ['连续页码；<private>不写内部约定</private>', '凭据 ' + token, '胶装成册'],
  }), 'utf8');
  const init = await listCall('memory_checklist', { action: 'init', reset: true }, bAgent);
  assert.match(init, /共 3 项/);
  const all = await listCall('memory_checklist', { action: 'list', all: true }, bAgent);
  assert.ok(all.includes('连续页码'), all);
  assert.equal(all.includes('内部约定'), false, all);
  assert.equal(all.includes(token), false, all);
});

await t.test('勾选不存在的清单项会报错，不会静默成功', async () => {
  const res = await listCall('memory_checklist', { action: 'check', id: 'c99' });
  assert.match(res, /E_ARG/);
  assert.match(res, /清单里没有这一项/);
});

await t.test('模板坏 JSON 的提示不含本机绝对路径', async () => {
  await writeFile(checklistTemplatePath(), '{ 不是 JSON', 'utf8');
  const res = await listCall('memory_checklist', { action: 'init', reset: true }, bAgent);
  assert.equal(/[A-Za-z]:[\\/]/.test(res), false, res);
  assert.ok(res.includes('CHECKLISTS.template.json'), res);
  assert.ok(res.includes('$DSH_HOME/memory/'), res);
});

const offHome = await makeHome('dsh-soul-checklist-off-');
const offWorld = makeCtx();
registerCoreMemory(offWorld.ctx, { core: true, questions: false, checklists: false });
await waitFor(() => existsSync(join(offHome.dir, 'memory', 'MEMORY.md')), { label: '关闭清单 bootstrap' });

await t.test('checklists=false 不注册工具、不建文件', async () => {
  assert.equal(offWorld.tools.has('memory_checklist'), false, '关闭时不应注册 memory_checklist');
  const offAgent = { session: { id: 'sess-list-off', header: { cwd: 'C:/proj/off' } } };
  const brief = await callTool(offWorld.tools, 'memory_brief', {}, { agent: offAgent });
  assert.equal(brief.includes('交付规格'), false, brief);
  assert.equal(existsSync(checklistsPath()), false, '关闭时不应建清单文件');
});

await listHome.cleanup();
await offHome.cleanup();
t.finish();