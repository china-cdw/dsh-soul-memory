// 记忆导出与复核清单回归：无 span 原文、稳定排序、敏感遮蔽、只读导出、brief 只多一行。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory } from '../src/core-memory.js';
import { closeQuestion, openQuestion } from '../src/questions.js';
import { Store } from '../src/store.js';
import { buildMarkdown, writeExport } from './export-memory-md.mjs';

const scriptPath = resolve(fileURLToPath(new URL('./export-memory-md.mjs', import.meta.url)));
const t = suite('记忆导出与复核清单');

const home = await makeHome('dsh-soul-export-');
const dbPath = join(home.dir, 'dsh-soul', 'desktop', 'evolve.sqlite');
const scope = 'project:export-test';
const fixedNow = Date.UTC(2026, 0, 15);
const phone = '138' + '12345678';
const spanOnly = 'SPAN_ONLY_TEXT';
const store = new Store(dbPath, { maxNodes: 200 });
store.recordNodes(scope, {
  nodes: [
    { id: 'n-old', kind: 'constraint', claim: '旧约束：试用期到 2025-01-01。', source: 'seed', seq: 1 },
    { id: 'n-new', kind: 'decision', claim: '新决策：采用本地导出。', source: 'seed', seq: 2 },
    { id: 'n-pii', kind: 'artifact', claim: '患者：张伟，手机号 ' + phone + '。', source: 'seed', seq: 3 },
  ],
  edges: [{ src: 'n-old', dst: 'n-new', rel: 'derived_from', w: 2 }],
});
store.db.prepare('UPDATE node SET recorded_at=? WHERE id=?').run(Date.UTC(2024, 0, 1), 'n-old');
store.putSpans(scope, 'sess-export', [{ seq: 1, kind: 'user', hash: 'h-export-1', text: '这段原文只应留在 span：' + spanOnly }]);
const question = await openQuestion({ scope, text: '导出时问题也要带上。' });
await closeQuestion(scope, question.id, '已确认导出格式。');
store.close();

let markdown = '';

await t.test('导出稳定、按 kind 与 id 排序，不依赖 SQLite 返回顺序', async () => {
  markdown = await buildMarkdown({ dbPath, scope, now: fixedNow, label: '演示项目' });
  const again = await buildMarkdown({ dbPath, scope, now: fixedNow, label: '演示项目' });
  assert.equal(markdown, again, '同样的数据与 now 应得到逐字一致的 Markdown');
  assert.ok(markdown.includes('# 记忆导出'), markdown.slice(0, 200));
  assert.ok(markdown.indexOf('### constraint') < markdown.indexOf('### decision'), 'constraint 应排在 decision 前');
  assert.ok(markdown.indexOf('`n-new`') < markdown.indexOf('`n-pii`'), '同 kind 内按 id 排序');
});

await t.test('节点、边、问题都在；项目名与计数正确', async () => {
  assert.ok(markdown.includes('- 项目：演示项目（' + scope + '）'), markdown);
  assert.ok(markdown.includes('- 节点：3（活跃 3，被取代 0，已退役 0）'), markdown);
  assert.ok(markdown.includes('- 边：1；归档笔记：0（其中历史未归属 0）；问题：1'), markdown);
  assert.ok(markdown.includes('- `n-old` —derived_from（2）→ `n-new`'), markdown);
  assert.ok(markdown.includes('[' + question.id + '] 导出时问题也要带上。'), markdown);
  assert.ok(markdown.includes('已闭合') && markdown.includes('结论：已确认导出格式。'), markdown);
});

await t.test('敏感节点只显示遮蔽与原因，不出现号码或姓名', async () => {
  assert.ok(markdown.includes('〔敏感内容已隐藏〕'), markdown);
  assert.equal(markdown.includes(phone), false, '导出不应出现手机号');
  assert.equal(markdown.includes('张伟'), false, '导出不应出现姓名');
  assert.ok(markdown.includes('敏感原因：'), markdown);
});

await t.test('导出不包含 span 原文', async () => {
  assert.equal(markdown.includes(spanOnly), false, '导出不应包含 span 原文');
  const out = join(home.dir, 'memory-export.md');
  await writeExport({ dbPath, scope, out, now: fixedNow, label: '演示项目' });
  assert.ok(existsSync(out));
  assert.equal((await readFile(out, 'utf8')).includes(spanOnly), false);
});

await t.test('命令行默认参数可用，输出文件与统计正确', async () => {
  const out = join(home.dir, 'cli-export.md');
  const stdout = execFileSync(process.execPath, [scriptPath, '--db', dbPath, '--scope', scope, '--out', out, '--label', '演示项目'], {
    env: { ...process.env, DSH_HOME: home.dir }, encoding: 'utf8',
  });
  assert.ok(stdout.includes('已导出 3 个节点、1 条边、0 条归档笔记、1 个问题'), stdout);
  assert.ok(existsSync(out), '命令行应写出文件');
  assert.ok((await readFile(out, 'utf8')).includes('# 记忆导出'));
});

const reviewHome = await makeHome('dsh-soul-review-');
const reviewWorld = makeCtx();
registerCoreMemory(reviewWorld.ctx, {
  core: true,
  questions: true,
  reviewSummary: async () => ({ count: 2, earliest: Date.UTC(2025, 0, 2) }),
});
await waitFor(() => existsSync(join(reviewHome.dir, 'memory', 'MEMORY.md')), { label: '复核摘要 bootstrap' });
const reviewAgent = { session: { id: 'sess-review', header: { cwd: 'C:/proj/review' } } };
const reviewBrief = () => callTool(reviewWorld.tools, 'memory_brief', {}, { agent: reviewAgent });

await t.test('brief 只多一行复核摘要，不返回正文', async () => {
  const text = await reviewBrief();
  assert.ok(text.includes('- 待复核：2 条约束可能已过期（最早记录于 2025-01-02）'), text);
  assert.equal(text.includes('旧约束：试用期到'), false, 'brief 不应回显正文');
});

const emptyWorld = makeCtx();
registerCoreMemory(emptyWorld.ctx, { core: true, questions: true, reviewSummary: async () => null });
await waitFor(() => existsSync(join(reviewHome.dir, 'memory', 'MEMORY.md')), { label: '空复核摘要 bootstrap' });

await t.test('没有到期约束时不出现待复核行', async () => {
  const text = await callTool(emptyWorld.tools, 'memory_brief', {}, { agent: reviewAgent });
  assert.equal(text.includes('待复核'), false, text);
});

await reviewHome.cleanup();
await home.cleanup();
t.finish();
