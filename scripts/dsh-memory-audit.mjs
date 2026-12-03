// 核心记忆层自检：注册、写入/查重/检索/删除、注入节、索引对账、锁、persona 路由。
//
// 运行：node scripts/dsh-memory-audit.mjs
// 环境：临时 DSH_HOME（不会碰真实记忆）。
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { assert, callTool, makeCtx, makeHome, suite, waitFor } from './_testkit.mjs';
import { registerCoreMemory, setDreamGenerator, setDreamNodeProvider, setDreamRestoreProvider, setDreamRetiredListProvider, setDreamRetireProvider, setSessionSeqProvider } from '../src/core-memory.js';
import { latestSnapshot, snapshotGraph, snapshotMemory } from '../src/memory/util.js';
import { redactSecrets } from '../src/memory/util.js';
import { redact } from '../src/util.js';
import { PRIVATE_KEY_BLOCK_RE } from '../src/memory/secrets.js';
import { readPersona } from '../src/persona.js';
import { normalize, extract, project } from '../src/skeleton.js'
import { MemoryBuffer, projectionText, recall, neighbourhood, recordCorrection } from '../src/memory.js';
import { Store } from '../src/store.js';
import { sessionModeIntent } from '../src/memory/mode-intent.js';
import { createPrivateStripper, stripPrivate } from '../src/memory/private.js';
import { checkGuard, _resetGuardCache } from '../src/memory/guard.js';
import { TOKEN_HEADER, WRITE_TOKEN } from '../src/memory/web-guard.js';
import { apply, settings } from '../index.js';
import { expandRange, MAX_SEQ, validateExpandArgs } from '../src/session-search.js';
import { listLedgerSessions, readSessionLedger, projectFolder } from '../src/ledger.js';
import { reindexFromLedger, readReindexReport } from '../src/reindex.js';
import { chunkItems, parseCleanupVerdicts } from '../src/dreaming.js';
import { setMode } from '../src/session-modes.js';
import { detectPii, piiKinds } from '../src/memory/pii.js';
import { staleSuffix } from '../src/memory/staleness.js';
import { grepSpans, ingest, searchIndex } from '../src/span-index.js';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

// 锁测试要快：默认等待 35s，这里压到 300ms（withIndexLock 每次调用时读取）。
process.env.DSH_X_MEMORY_LOCK_WAIT_MS = '300';
process.env.DSH_X_MEMORY_LOCK_STALE_MS = '500';

const home = await makeHome('dsh-mem-core-');
const memoryDir = join(home.dir, 'memory');
const notesDir = join(memoryDir, 'notes');
const indexPath = join(memoryDir, 'index.json');
const t = suite('核心记忆自检');

const ctx1 = makeCtx();
registerCoreMemory(ctx1.ctx, {});
const tools1 = ctx1.tools;

async function readIndex() {
  return JSON.parse(await readFile(indexPath, 'utf8'));
}

async function noteFiles() {
  return (await readdir(notesDir)).filter((n) => n.endsWith('.md'));
}

function fakeReq({ method = 'GET', headers = {}, body = null } = {}) {
  const req = Readable.from(body === null ? [] : [Buffer.from(body)]);
  req.method = method;
  req.headers = headers;
  return req;
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(key, value) { this.headers[String(key).toLowerCase()] = value; },
    end(chunk) { this.body = String(chunk ?? ''); },
  };
}

await t.test('启动 bootstrap 建好 MEMORY.md / index.json / notes/', async () => {
  await waitFor(async () => {
    await stat(indexPath);
    return true;
  }, { label: 'index.json' });
  const core = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.match(core, /## 用户/);
  assert.match(core, /建议 3000 字内/);
  assert.ok((await stat(notesDir)).isDirectory());
});

await t.test('召回节关闭模板插值（interpolate:false）', async () => {
  const recall = ctx1.sections.find((s) => s.name === 'dsh-soul-memory:recall');
  assert.ok(recall, '未注册 recall section');
  assert.equal(recall.order, 60);
  assert.equal(recall.interpolate, false);
});

await t.test('空 title/content 拒绝写入', async () => {
  const out = await callTool(tools1, 'memory_write', { title: ' ', content: '' });
  assert.match(out, /保存失败/);
});

let firstId = '';
await t.test('写入记忆：id 带 6 位随机后缀，文件与索引一致', async () => {
  const out = await callTool(tools1, 'memory_write', {
    title: '{{danger}} 注入测试',
    content: '这段正文包含模板语法 {{secret}}，注入系统提示时必须被拆开。',
    tags: ['tag{{x}}', '预算'],
  });
  assert.match(out, /已保存归档记忆/);
  const m = /\[([^\]]+)\]/.exec(out);
  assert.ok(m, '返回里没有 id：' + out);
  firstId = m[1];
  assert.match(firstId, /^\d{8}-\d{6}(?:-[a-z0-9]+)*-[0-9a-f]{6}$/, 'id 缺少随机后缀：' + firstId);
  const file = await readFile(join(notesDir, firstId + '.md'), 'utf8');
  assert.match(file, /title: \{\{danger\}\} 注入测试/);
  const index = await readIndex();
  assert.ok(index.notes.some((n) => n.id === firstId));
});

await t.test('注入节里的标题/标签已 sanitize，且不含裸 {{', async () => {
  // 归档索引已单独成节（order 936），断言要扫全部注入节，不能只看第一节。
  const text = (await Promise.all(ctx1.sections.map((section) => section.text()))).join('\n');
  const notesSection = ctx1.sections.find((section) => section.name === 'dsh-soul-memory:notes');
  const recallSection = ctx1.sections.find((section) => section.name === 'dsh-soul-memory:recall');
  assert.ok(notesSection, '未注册归档索引节');
  assert.match(await notesSection.text(), /注入测试/, '归档标题应出现在 notes 节');
  if (recallSection) assert.doesNotMatch(await recallSection.text(), /最近归档记忆/, '归档索引不该回到 recall 节');
  // 上面两条各查各的节：并集断言会让「标题同时混进 recall 节」也通过。
  assert.ok(text.includes('{ {danger}} 注入测试'), '标题没有被拆开：' + text.slice(0, 400));
  assert.ok(text.includes('#tag{ {x}}'), '标签没有被拆开');
  assert.ok(!text.includes('{{danger}}'), '注入节仍含裸模板语法');
  assert.ok(!text.includes('{{secret}}'), '正文中的模板语法泄进了注入节');
});

await t.test('疑似重复默认拒写，force=true 才写入', async () => {
  const dup = await callTool(tools1, 'memory_write', {
    title: '{{danger}} 注入测试',
    content: '这段正文包含模板语法 {{secret}}，注入系统提示时必须被拆开。',
  });
  assert.match(dup, /疑似重复/);
  const forced = await callTool(tools1, 'memory_write', {
    title: '{{danger}} 注入测试',
    content: '这段正文包含模板语法 {{secret}}，注入系统提示时必须被拆开。',
    force: true,
  });
  assert.match(forced, /已保存归档记忆/);
});

await t.test('中文检索命中正文', async () => {
  const out = await callTool(tools1, 'memory_search', { query: '模板 语法' });
  assert.match(out, /【归档记忆】/);
  assert.match(out, /注入测试/);
});

await t.test('按标签过滤 list', async () => {
  const out = await callTool(tools1, 'memory_list', { tag: '预算' });
  assert.match(out, /归档记忆共 1 条/);
});

await t.test('memory_read 支持完整 id 与唯一前缀', async () => {
  const full = await callTool(tools1, 'memory_read', { id: firstId });
  assert.match(full, /模板语法/);
  const byPrefix = await callTool(tools1, 'memory_read', { id: firstId.slice(0, 12) });
  assert.match(byPrefix, /\[/);
});

await t.test('敏感内容落盘但隐藏正文、不进注入节', async () => {
  const out = await callTool(tools1, 'memory_write', {
    title: '凭据形状测试',
    content: '随便写点什么 password: hunter2hunter2 结束',
    force: true,
  });
  assert.match(out, /敏感/);
  const index = await readIndex();
  const note = index.notes.find((n) => n.title === '凭据形状测试');
  assert.ok(note && note.sensitive === true);
  const section = (await Promise.all(ctx1.sections.map((s) => s.text()))).join('\n');
  assert.ok(!section.includes('凭据形状测试'), '敏感条目标题出现在注入节');
  const search = await callTool(tools1, 'memory_search', { query: '凭据 形状' });
  assert.match(search, /敏感内容已隐藏/);
});

await t.test('delete 先写墓碑再改索引', async () => {
  const out = await callTool(tools1, 'memory_delete', { id: firstId });
  assert.match(out, /已删除记忆/);
  const tomb = await readFile(join(notesDir, firstId + '.md'), 'utf8');
  assert.ok(tomb.startsWith('---\ndeleted: true'), '墓碑格式不对：' + tomb.slice(0, 40));
  const index = await readIndex();
  assert.ok(!index.notes.some((n) => n.id === firstId), '索引里仍有已删除条目');
  const again = await callTool(tools1, 'memory_delete', { id: firstId });
  assert.match(again, /未找到/);
});

let oldId = '';
await t.test('supersedes 标记旧条目', async () => {
  const a = await callTool(tools1, 'memory_write', { title: '旧结论', content: '这条结论将被取代。', force: true });
  oldId = /\[([^\]]+)\]/.exec(a)[1];
  const b = await callTool(tools1, 'memory_write', {
    title: '新结论', content: '新结论覆盖旧结论。', supersedes: oldId, force: true,
  });
  assert.match(b, /已标记为/);
  const oldFile = await readFile(join(notesDir, oldId + '.md'), 'utf8');
  assert.match(oldFile, /supersededBy: \d{8}-/);
  const list = await callTool(tools1, 'memory_list', {});
  assert.match(list, /已被/);
});

let coreBaseline = '';
await t.test('核心记忆超预算时拒绝写入，文件保持不变', async () => {
  coreBaseline = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  const out = await callTool(tools1, 'memory_core', {
    action: 'append', section: '项目', text: '长'.repeat(4000),
  });
  assert.match(out, /拒绝写入核心记忆/);
  assert.match(out, /超出 \d+ 字/);
  assert.match(out, /\[err:E_CORE_FULL\]/);
  const after = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.equal(after, coreBaseline, '拒绝写入后文件被改动了');
});

await t.test('replace 变长超预算也拒绝', async () => {
  const out = await callTool(tools1, 'memory_core', {
    action: 'replace', section: '用户', text: '长'.repeat(4000),
  });
  assert.match(out, /拒绝写入核心记忆/);
  assert.match(out, /只缩短现有分节的 replace 不会被拦/);
  const after = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.equal(after, coreBaseline, '拒绝写入后文件被改动了');
});

await t.test('只缩短的 replace 即使仍超预算也放行', async () => {
  const over = [
    '# DSH 核心记忆', '',
    '## 用户', '- 用户偏好', '',
    '## 环境', '- 环境事实', '',
    '## 项目', '- ' + '长'.repeat(3500), '',
  ].join('\n');
  await writeFile(join(memoryDir, 'MEMORY.md'), over);
  const out = await callTool(tools1, 'memory_core', {
    action: 'replace', section: '项目', text: '中'.repeat(3100),
  });
  assert.match(out, /已替换核心记忆分节「项目」/);
  assert.match(out, /仍超 3000 字/);
  const after = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.ok(after.length > 3000, '预期仍在预算外，实际 ' + after.length);
  assert.ok(after.length < over.length, '预期变短，实际 ' + over.length + ' -> ' + after.length);
});

await t.test('手工超预算后 remove 放行', async () => {
  const before = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.ok(before.length > 3000);
  const out = await callTool(tools1, 'memory_core', { action: 'remove', section: '项目' });
  assert.match(out, /已删除核心记忆分节「项目」/);
  const after = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.ok(after.length < 3000, '删除后仍超预算：' + after.length);
});

await t.test('连续第 4 次超预算后停止重试', async () => {
  const over = [
    '# DSH 核心记忆', '',
    '## 用户', '- 用户偏好', '',
    '## 环境', '- 环境事实', '',
    '## 项目', '- 项目约定', '',
  ].join('\n');
  await writeFile(join(memoryDir, 'MEMORY.md'), over);
  const exec = { agent: { session: { id: 'core-budget-loop-test' } } };
  let fourth = '';
  for (let i = 0; i < 4; i += 1) {
    fourth = await callTool(tools1, 'memory_core', {
      action: 'append', section: '项目', text: '长'.repeat(4000),
    }, exec);
  }
  assert.match(fourth, /连续 4 次写入超出预算/);
  assert.match(fourth, /本轮停止重试/);
  const fifth = await callTool(tools1, 'memory_core', {
    action: 'append', section: '项目', text: '长'.repeat(4000),
  }, exec);
  assert.match(fifth, /本轮停止重试/);
  assert.equal(await readFile(join(memoryDir, 'MEMORY.md'), 'utf8'), over, '熔断后文件被改动了');
  await writeFile(join(memoryDir, 'MEMORY.md'), coreBaseline);
});

await t.test('分节正文里的 ## 标题不切结构，且写入时降级为 ###', async () => {
  const out = await callTool(tools1, 'memory_core', {
    action: 'append', section: '环境', text: '端口说明\n## 端口\n2300',
  });
  assert.match(out, /已追加核心记忆分节「环境」/);
  const raw = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.match(raw, /### 端口/);
  assert.ok(!/^## 端口/m.test(raw), '正文里的 ## 被当成了分节');
  const env = (raw.split('## 环境')[1] || '').split('\n## ')[0];
  assert.match(env, /2300/, '环境分节后半段丢失');
  // 再替换一次，确认结构没被切坏
  const replaced = await callTool(tools1, 'memory_core', { action: 'replace', section: '环境', text: '环境已重写' });
  assert.match(replaced, /已替换核心记忆分节「环境」/);
  const after = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8');
  assert.match(after, /## 环境\n环境已重写/);
  assert.ok(!/2300/.test(after), '旧环境正文未清掉');
});

await t.test('非法分节名被拒绝', async () => {
  const out = await callTool(tools1, 'memory_core', { action: 'append', section: '随便什么', text: 'x' });
  assert.match(out, /分节名必须是/);
});


await t.test('启动对账：notes/ 有、索引无 → 补录', async () => {
  await writeFile(join(notesDir, '20200101-000000-orphan.md'),
    '---\nid: 20200101-000000-orphan\ntitle: 外部新增笔记\ntags: 手工\ncreated: 2020-01-01T00:00:00.000Z\nupdated: 2020-01-01T00:00:00.000Z\n---\n\n外部正文。\n');
  const ctx2 = makeCtx();
  registerCoreMemory(ctx2.ctx, {});
  await waitFor(async () => {
    const index = await readIndex();
    return index.notes.some((n) => n.id === '20200101-000000-orphan');
  }, { label: 'orphan 补录' });
  const index = await readIndex();
  assert.ok(index.notes.some((n) => n.title === '外部新增笔记'));
});

await t.test('id 前缀歧义时拒绝读取', async () => {
  await writeFile(join(notesDir, '20200101-000000-orphan2.md'),
    '---\nid: 20200101-000000-orphan2\ntitle: 第二条外部笔记\ncreated: 2020-01-01T00:00:00.000Z\n---\n\n正文。\n');
  const ctx3 = makeCtx();
  registerCoreMemory(ctx3.ctx, {});
  await waitFor(async () => {
    const index = await readIndex();
    return index.notes.some((n) => n.id === '20200101-000000-orphan2');
  }, { label: '第二条补录' });
  const out = await callTool(ctx3.tools, 'memory_read', { id: '20200101-000000-orph' });
  assert.match(out, /id 有歧义/);
});

await t.test('启动对账：索引有、文件无 → missing，列表标记且不进注入节', async () => {
  await rm(join(notesDir, '20200101-000000-orphan2.md'));
  const ctx4 = makeCtx();
  registerCoreMemory(ctx4.ctx, {});
  await waitFor(async () => {
    const index = await readIndex();
    const note = index.notes.find((n) => n.id === '20200101-000000-orphan2');
    return note && note.missing === true;
  }, { label: 'missing 标记' });
  const list = await callTool(ctx4.tools, 'memory_list', {});
  assert.match(list, /第二条外部笔记（文件缺失）/);
  const section = await ctx4.sections[0].text();
  assert.ok(!section.includes('第二条外部笔记'), 'missing 条目仍进了注入节');
});

await t.test('索引损坏 → 读取时重建并写回合法 JSON', async () => {
  await writeFile(indexPath, '{not json');
  const list = await callTool(tools1, 'memory_list', {});
  assert.match(list, /归档记忆共/);
  const index = await readIndex();
  assert.ok(Array.isArray(index.notes));
});

await t.test('index.json.lock 被占用时写入失败，超时锁会被清理', async () => {
  const lock = indexPath + '.lock';
  // 用「仍活着」的锁测占用：stale 拉长到 60s，等待 300ms 必须报占用而不是把锁当过期删掉。
  process.env.DSH_X_MEMORY_LOCK_STALE_MS = '60000';
  await writeFile(lock, '999999');
  const blocked = await callTool(tools1, 'memory_write', {
    title: '锁测试', content: '锁占用时不应写入。', force: true,
  });
  assert.match(blocked, /索引写入被占用/);
  assert.ok(!(await noteFiles()).some((n) => n.includes('锁测试') || n.includes('lock')), '锁占用时仍写了文件');
  // 把锁改成 20 秒前的残留，下一次写入应自动清理并成功。
  process.env.DSH_X_MEMORY_LOCK_STALE_MS = '500';
  const old = new Date(Date.now() - 20000);
  await utimes(lock, old, old);
  const ok = await callTool(tools1, 'memory_write', { title: '锁恢复', content: '旧锁被清理后写入成功。', force: true });
  assert.match(ok, /已保存归档记忆/);
  await assert.rejects(stat(lock));
});

await t.test('正文缓存按 mtime/size 失效', async () => {
  const saved = await callTool(tools1, 'memory_write', { title: '缓存测试', content: 'alpha 正文', force: true });
  const id = /\[([^\]]+)\]/.exec(saved)[1];
  assert.match(await callTool(tools1, 'memory_search', { query: 'alpha' }), /缓存测试/);
  const file = join(notesDir, id + '.md');
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.replace('alpha 正文', 'beta 正文换了长度'));
  const hit = await callTool(tools1, 'memory_search', { query: 'beta' });
  assert.match(hit, /缓存测试/, '正文改动后缓存没有失效');
});

await t.test('persona 路由：拒绝跨源与错误 Content-Type，同源 JSON 可写', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  assert.ok(route, '未注册 persona 路由');
  const host = '127.0.0.1:2300';

  let res = fakeRes();
  await route.handler(fakeReq({ method: 'GET', headers: { host, 'x-dsh-soul-memory': '1' } }), res);
  assert.equal(res.statusCode, 200);
  assert.ok(JSON.parse(res.body).presets.length > 0);

  res = fakeRes();
  await route.handler(fakeReq({
    method: 'POST', headers: { host, origin: 'http://evil.example', 'content-type': 'application/json', 'x-dsh-soul-memory': '1' }, body: '{}',
  }), res);
  assert.equal(res.statusCode, 403);

  res = fakeRes();
  await route.handler(fakeReq({
    method: 'POST', headers: { host, origin: 'http://' + host, 'content-type': 'text/plain', 'x-dsh-soul-memory': '1' }, body: '{}',
  }), res);
  assert.equal(res.statusCode, 415);

  res = fakeRes();
  await route.handler(fakeReq({
    method: 'POST',
    headers: { host, origin: 'http://' + host, 'content-type': 'application/json', 'x-dsh-soul-memory': '1', [TOKEN_HEADER]: WRITE_TOKEN },
    body: JSON.stringify({ enabled: true, preset: 'custom', custom: '说话简短，先给结论。' }),
  }), res);
  assert.equal(res.statusCode, 200);
  const state = readPersona();
  assert.equal(state.preset, 'custom');
  assert.match(state.custom, /先给结论/);
});

await t.test('persona 写接口：不带令牌 403，带令牌才 200', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const host = '127.0.0.1:2300';
  const base = { host, origin: 'http://' + host, 'content-type': 'application/json', 'x-dsh-soul-memory': '1' };
  const body = JSON.stringify({ enabled: true, preset: 'custom', custom: '说话简短，先给结论。' });
  let res = fakeRes();
  await route.handler(fakeReq({ method: 'POST', headers: base, body }), res);
  assert.equal(res.statusCode, 403, '没有令牌不该放行');
  res = fakeRes();
  await route.handler(fakeReq({ method: 'POST', headers: { ...base, [TOKEN_HEADER]: WRITE_TOKEN }, body }), res);
  assert.equal(res.statusCode, 200, '带令牌应成功：' + res.body);
});
await t.test('persona 路由：缺少 x-dsh-soul-memory 头时拒绝', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({
    method: 'POST', headers: { host: '127.0.0.1:2300', origin: 'http://127.0.0.1:2300', 'content-type': 'application/json' }, body: '{}',
  }), res);
  assert.equal(res.statusCode, 403);
});

await t.test('persona 文件无 front-matter 时视为 custom 并注入', async () => {
  await writeFile(join(memoryDir, 'PERSONA.md'), '# 我的风格\n\n多用短句，直接给数字。\n');
  const state = readPersona();
  assert.equal(state.preset, 'custom');
  assert.match(state.custom, /多用短句/);
  const text = await ctx1.sections[0].text();
  assert.match(text, /## 回复风格/);
  assert.match(text, /多用短句/);
});

await t.test('persona 路由拒绝非本机 Host（DNS rebinding）', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'GET', headers: { host: 'evil.example' } }), res);
  assert.equal(res.statusCode, 403);
});

await t.test('memory_read 截断不会把代码围栏切成半个', async () => {
  const fence = '```';
  const long = fence + '\n' + 'x'.repeat(7900) + '\n' + fence + '\n' + 'y'.repeat(300);
  const saved = await callTool(tools1, 'memory_write', { title: '围栏截断', content: long, force: true });
  const id = /\[([^\]]+)\]/.exec(saved)[1];
  const out = await callTool(tools1, 'memory_read', { id });
  assert.match(out, /内容过长已截断/);
  assert.equal((out.match(/^```/gm) || []).length % 2, 0, '截断后围栏不平衡');
});

await t.test('失败结果带机器可读 [err:CODE] 后缀', async () => {
  assert.match(await callTool(tools1, 'memory_read', {}), /\[err:E_ARG\]/);
  assert.match(await callTool(tools1, 'memory_write', { title: '', content: 'x' }), /\[err:E_ARG\]/);
  assert.match(await callTool(tools1, 'memory_read', { id: 'not-a-real-id-xyz' }), /\[err:E_NOT_FOUND\]/);
});

await t.test('persona 路由：非 GET/POST 返回 405 并带 Allow', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'PUT', headers: { host: '127.0.0.1:2300', 'x-dsh-soul-memory': '1', 'content-type': 'application/json' }, body: '{}' }), res);
  assert.equal(res.statusCode, 405);
  assert.match(String(res.headers.allow || ''), /GET/);
});

await t.test('persona 路由：空 patch 返回 204 且不落盘', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'POST', headers: { host: '127.0.0.1:2300', origin: 'http://127.0.0.1:2300', 'content-type': 'application/json', 'x-dsh-soul-memory': '1', [TOKEN_HEADER]: WRITE_TOKEN }, body: '{}' }), res);
  assert.equal(res.statusCode, 204);
});

await t.test('persona 路由：GET 响应禁缓存', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'GET', headers: { host: '127.0.0.1:2300', 'x-dsh-soul-memory': '1' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(String(res.headers['cache-control'] || '').toLowerCase(), 'no-store');
});

await t.test('四反引号围栏内截断补关闭围栏而不是删内容', async () => {
  const fence = '`'.repeat(4);
  const long = fence + '\n' + 'q'.repeat(7900) + '\n' + fence + '\n' + 'z'.repeat(300);
  const saved = await callTool(tools1, 'memory_write', { title: '四反引号围栏', content: long, force: true });
  const id = /\[([^\]]+)\]/.exec(saved)[1];
  const out = await callTool(tools1, 'memory_read', { id });
  assert.match(out, /内容过长已截断/);
  assert.ok(out.includes('q'.repeat(100)), '截断把正文整段删了');
  assert.equal((out.match(/^`{4}/gm) || []).length % 2, 0, '四反引号围栏不平衡');
});

await t.test('重复写入带 E_DUPLICATE 错误码', async () => {
  await callTool(tools1, 'memory_write', { title: '重复码测试', content: '唯一串 zzz-dup-code-038 重复内容。', force: true });
  const second = await callTool(tools1, 'memory_write', { title: '重复码测试', content: '唯一串 zzz-dup-code-038 重复内容。' });
  assert.match(second, /\[err:E_DUPLICATE\]/);
});

await t.test('取代旧记忆时保留未知 front-matter 字段', async () => {
  const saved = await callTool(tools1, 'memory_write', { title: '取代保留字段', content: '旧结论 A。', force: true });
  const oldId = /\[([^\]]+)\]/.exec(saved)[1];
  const file = join(notesDir, oldId + '.md');
  const text = await readFile(file, 'utf8');
  // 模拟外部工具写入的未知字段：取代时不能被重新序列化丢掉。
  await writeFile(file, text.replace(/\nupdated:/, '\nowner: alice\nupdated:'));
  const next = await callTool(tools1, 'memory_write', {
    title: '取代保留字段-新', content: '新结论 B。', force: true, supersedes: oldId,
  });
  assert.match(next, /已标记为「已被/);
  const after = await readFile(file, 'utf8');
  assert.match(after, /owner: alice/);
  assert.match(after, /supersededBy:/);
});

await t.test('snapshotGraph 用 VACUUM INTO 把图谱库写进当天快照', async () => {
  const written = [];
  const fakeDb = {
    exec(sql) {
      const m = /VACUUM INTO '([^']+)'/.exec(sql);
      if (!m) throw new Error('unexpected sql: ' + sql);
      writeFileSync(m[1], 'sqlite-bytes');
      written.push(m[1]);
    },
  };
  const res = await snapshotGraph(fakeDb);
  assert.equal(res.skipped, false);
  assert.equal(written.length, 1);
  // 0.3.15 起先写 .tmp-<pid> 再 rename；检查最终文件而不是中间路径。
  assert.match(written[0], /\.snapshots[\\/][^\\/]+[\\/]evolve\.sqlite\.tmp-\d+-[a-z0-9]+$/);
  assert.equal(await readFile(join(res.dir, 'evolve.sqlite'), 'utf8'), 'sqlite-bytes');
});

await t.test('memory_read 认 [id] 方括号与 .md 后缀（list 打印的格式可直接回读）', async () => {
  const saved = await callTool(tools1, 'memory_write', { title: '方括号读取', content: 'bracket ref body', force: true });
  const id = /\[([^\]]+)\]/.exec(saved)[1];
  assert.match(await callTool(tools1, 'memory_read', { id: '[' + id + ']' }), /方括号读取/);
  assert.match(await callTool(tools1, 'memory_read', { id: id + '.md' }), /方括号读取/);
});

await t.test('快照以 .complete 标记为准：图谱先建当天目录不会让文件快照被跳过', async () => {
  const snaps = join(memoryDir, '.snapshots');
  const today = new Date().toISOString().slice(0, 10);
  for (const name of await readdir(snaps)) {
    await rm(join(snaps, name, '.complete'), { force: true }).catch(() => {});
  }
  const graphFirst = join(snaps, today + 'T00-00-00');
  await mkdir(graphFirst, { recursive: true });
  await writeFile(join(graphFirst, 'evolve.sqlite'), 'x');
  const r1 = await snapshotMemory();
  assert.equal(r1.skipped, false, '当天目录已存在但无完成标记时不应跳过');
  await stat(join(r1.dir, '.complete'));
  const r2 = await snapshotMemory();
  assert.equal(r2.skipped, true, '有完成标记后当天应跳过');
});

await t.test("memory_delete 的空引用（'[]'）不会删掉任何记忆", async () => {
  const before = (await readIndex()).notes.length;
  const out = await callTool(tools1, 'memory_delete', { id: '[]' });
  assert.match(out, /E_ARG/);
  assert.equal((await readIndex()).notes.length, before);
});

await t.test('当天已有图谱快照、copied=0 时不会删掉 evolve.sqlite', async () => {
  const savedHome = process.env.DSH_HOME;
  const other = await makeHome('dsh-mem-snap-');
  process.env.DSH_HOME = other.dir;
  try {
    const snaps = join(other.dir, 'memory', '.snapshots');
    const today = new Date().toISOString().slice(0, 10);
    const dir = join(snaps, today + 'T00-00-02');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'evolve.sqlite'), 'graph');
    const r = await snapshotMemory();
    assert.equal(r.copied, 0);
    assert.equal(await readFile(join(dir, 'evolve.sqlite'), 'utf8'), 'graph');
    assert.equal(await stat(join(dir, '.complete')).then(() => true, () => false), false);
  } finally {
    process.env.DSH_HOME = savedHome;
    await other.cleanup();
  }
});
await t.test('memory_read 认 [id].md 组合形式（归一化顺序）', async () => {
  const saved = await callTool(tools1, 'memory_write', { title: '组合引用', content: 'combo ref body', force: true });
  const id = /\[([^\]]+)\]/.exec(saved)[1];
  assert.match(await callTool(tools1, 'memory_read', { id: '[' + id + '].md' }), /组合引用/);
});

await t.test('persona 路由：preset 空串返回 400 且不落盘', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const before = readPersona();
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'POST', headers: { host: '127.0.0.1:2300', origin: 'http://127.0.0.1:2300', 'content-type': 'application/json', 'x-dsh-soul-memory': '1', [TOKEN_HEADER]: WRITE_TOKEN }, body: JSON.stringify({ preset: '' }) }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(readPersona().preset, before.preset);
});

await t.test('persona 路由：未知字段返回 400', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'POST', headers: { host: '127.0.0.1:2300', origin: 'http://127.0.0.1:2300', 'content-type': 'application/json', 'x-dsh-soul-memory': '1', [TOKEN_HEADER]: WRITE_TOKEN }, body: JSON.stringify({ foo: 1 }) }), res);
  assert.equal(res.statusCode, 400);
});
await t.test('persona 路由：坏 JSON 返回 400 而不是 500', async () => {
  const route = ctx1.routes.find((r) => r.path === '/dsh-soul-memory/persona');
  const res = fakeRes();
  await route.handler(fakeReq({ method: 'POST', headers: { host: '127.0.0.1:2300', origin: 'http://127.0.0.1:2300', 'content-type': 'application/json', 'x-dsh-soul-memory': '1', [TOKEN_HEADER]: WRITE_TOKEN }, body: '{not json' }), res);
  assert.equal(res.statusCode, 400);
  assert.ok(!/Error/.test(String(res.body || '')), '不应回显异常');
});
await t.test('persona 超长自定义正文在 disable 后不被截断', async () => {
  const big = 'x'.repeat(6000);
  const personaPath = join(memoryDir, 'PERSONA.md');
  const raw = ['---', 'enabled: true', 'preset: custom', "updated: '2026-01-01T00:00:00.000Z'", '---', '', '<!-- custom -->', big, ''].join('\n');
  await writeFile(personaPath, raw, 'utf8');
  const before = await readPersona();
  assert.equal(before.custom.length, 6000);
  await callTool(tools1, 'persona', { action: 'disable' });
  const after = await readPersona();
  assert.equal(after.custom.length, 6000, '停用风格不得截断用户正文');
});

await t.test('soul_expand 单条大事件保留部分内容且 to 前进', async () => {
  const long = 'y'.repeat(5000);
  const session = { seq: 2, eventAt: (n) => n === 1 ? { data: { text: long } } : n === 2 ? { data: { text: 'short tail' } } : null };
  const out = expandRange(session, 1, 2, { limit: 2000 });
  assert.ok(out.text.length > 0, '不能返回空内容');
  assert.equal(out.to, 1);
  assert.equal(out.truncated, true);
  assert.ok(String(out.note || '').includes('裁剪'));
});

await t.test('persona 工具：6000 字旧正文仍可切预设（继承值不参与长度校验）', async () => {
  const personaFile = join(process.env.DSH_HOME, 'memory', 'PERSONA.md');
  await writeFile(personaFile, '---\nenabled: true\npreset: custom\n---\n' + '长'.repeat(6000), 'utf8');
  const out = await callTool(tools1, 'persona', { action: 'set', preset: 'concise' });
  assert.match(out, /已切换回复风格/);
  const state = readPersona();
  assert.equal(state.preset, 'concise');
  assert.equal(state.custom.length, 6000);
});

await t.test('soul_expand：尾部没有事件不算截断', async () => {
  const fake = { eventAt: (seq) => (seq <= 2 ? { type: 'user/message', data: { content: '事件' + seq } } : null) };
  const out = expandRange(fake, 3, 9, { limit: 200 });
  assert.equal(out.events, 0);
  assert.equal(out.truncated, false);
  // 区间已扫完、没有可读事件：to 落到 end，避免客户端反复重试同一段。
  assert.equal(out.to, 9);
});

await t.test('soul_expand：单条超预算时裁剪、to 前进且 note 说明', async () => {
  const fake = { eventAt: (seq) => (seq === 1 ? { type: 'user/message', data: { content: 'x'.repeat(5000) } } : null) };
  const out = expandRange(fake, 1, 3, { limit: 500 });
  assert.equal(out.to, 1);
  assert.equal(out.truncated, true);
  assert.ok(out.bytes <= 500, 'bytes=' + out.bytes);
  assert.match(out.note || '', /首条事件超出预算/);
});


await t.test('latestSnapshot 跳过只有 .started 的在途残片', async () => {
  const snap = join(process.env.DSH_HOME, 'memory', '.snapshots');
  await rm(snap, { recursive: true, force: true });
  await mkdir(join(snap, '2026-01-01T00-00-00'), { recursive: true });
  await writeFile(join(snap, '2026-01-01T00-00-00', 'MEMORY.md'), '# old\n');
  await writeFile(join(snap, '2026-01-01T00-00-00', '.started'), new Date().toISOString());
  await mkdir(join(snap, '2026-01-02T00-00-00'), { recursive: true });
  await writeFile(join(snap, '2026-01-02T00-00-00', 'MEMORY.md'), '# ok\n');
  await writeFile(join(snap, '2026-01-02T00-00-00', '.complete'), '2026-01-02T00:00:00.000Z');
  const latest = await latestSnapshot();
  assert.equal(latest.name, '2026-01-02T00-00-00');
});

await t.test('persona set 不会把停用状态悄悄改回启用', async () => {
  await writeFile(join(process.env.DSH_HOME, 'memory', 'PERSONA.md'), '---\nenabled: false\npreset: default\nupdated: 2026-01-01\n---\n');
  const out = await callTool(tools1, 'persona', { action: 'set', preset: 'warm' });
  // 0.3.16：停用状态下切预设不再谎报「已切换」，文案必须如实说明仍停用。
  assert.match(String(out), /仍处于停用状态/);
  assert.doesNotMatch(String(out), /已切换/);
  assert.equal(readPersona().enabled, false);
  assert.equal(readPersona().preset, 'warm');
});

await t.test('expandRange 极小预算仍有进展且不切断 emoji', async () => {
  const emoji = String.fromCodePoint(0x1f600);
  const fake = { eventAt: (seq) => (seq === 1 ? { type: 'user/message', data: { content: emoji + '中文正文' } } : null) };
  const out = expandRange(fake, 1, 1, { limit: 4 });
  assert.ok(out.text.length > 0, '极小预算也要返回内容');
  assert.ok(out.to >= 1, 'to 必须前进');
  const last = out.text.charCodeAt(out.text.length - 1);
  assert.ok(!(last >= 0xd800 && last <= 0xdbff), '不能以孤立高代理项结尾');
});

await t.test('persona set enabled=true 会真正启用并回报已切换', async () => {
  const personaFile = join(process.env.DSH_HOME, 'memory', 'PERSONA.md');
  await writeFile(personaFile, '---\nenabled: false\npreset: default\n---\n', 'utf8');
  const out = await callTool(tools1, 'persona', { action: 'set', preset: 'warm', enabled: true });
  assert.match(String(out), /已切换/);
  assert.equal(readPersona().enabled, true);
});

await t.test('snapshotMemory 轮转不会删掉图谱快照目录', async () => {
  const snap = join(process.env.DSH_HOME, 'memory', '.snapshots');
  await rm(snap, { recursive: true, force: true });
  const old = Date.now() / 1000 - 86400 * 3;
  for (const [name, age] of [['2025-01-01T00-00-00', 0], ['2025-01-02T00-00-00', 1], ['2025-01-03T00-00-00', 2]]) {
    const dir = join(snap, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'MEMORY.md'), '# ' + name + '\n', 'utf8');
    await writeFile(join(dir, '.complete'), new Date().toISOString(), 'utf8');
    await utimes(dir, old + age * 3600, old + age * 3600);
  }
  const graphDir = join(snap, '2025-01-04T00-00-00');
  await mkdir(graphDir, { recursive: true });
  await writeFile(join(graphDir, 'evolve.sqlite'), 'sqlite-placeholder', 'utf8');
  await writeFile(join(graphDir, '.started'), new Date().toISOString(), 'utf8');
  await utimes(graphDir, Date.now() / 1000, Date.now() / 1000);
  await snapshotMemory({ keep: 3 });
  const kept = await stat(join(graphDir, 'evolve.sqlite'));
  assert.ok(kept.size > 0, '图谱快照不能被轮转删掉');
});


await t.test('persona set 只传 enabled 也能切换启用状态', async () => {
  const off = await callTool(tools1, 'persona', { action: 'disable' })
  assert.match(off, /已停用/)
  const on = await callTool(tools1, 'persona', { action: 'set', enabled: true })
  assert.match(on, /已切换|已启用|已保存/)
  const cur = await callTool(tools1, 'persona', { action: 'get' })
  assert.match(cur, /当前回复风格/)
})

await t.test('expandRange 极小预算不超预算且明确标截断', async () => {
  const emoji = String.fromCodePoint(0x1f600)
  const session = { eventAt: (seq) => seq === 3 ? { type: 'user/message', data: { message: { content: [{ type: 'text', text: emoji + emoji }] } } } : null }
  const out = expandRange(session, 3, 3, { limit: 2 })
  assert.equal(out.bytes <= 2, true, '不能超出调用方的字节预算')
  assert.equal(out.truncated, true, '没取到内容必须标截断，不能装作读完')
  const fits = expandRange(session, 3, 3, { limit: 4 })
  assert.equal(fits.events, 1, '预算够一个字符时要返回内容')
  assert.equal(Array.from(fits.text).length, 1, '不能切出孤立代理项')
})

await t.test('expandRange 首条超预算时返回 resume 游标', async () => {
  const big = 'x'.repeat(5000)
  const session = { eventAt: (seq) => seq === 1 ? { type: 'user/message', data: { message: { content: [{ type: 'text', text: big }] } } } : null }
  const out = expandRange(session, 1, 1, { limit: 100 })
  assert.equal(out.truncated, true)
  assert.ok(out.resume && out.resume.seq === 1 && out.resume.offset > 0, '缺 resume 游标')
})

await t.test('persona 显式空白 preset 报 E_ARG 而不是静默成功', async () => {
  const out = await callTool(tools1, 'persona', { action: 'set', preset: '   ', enabled: true });
  assert.match(String(out), /preset 不能为空/);
  assert.match(String(out), /\[err:E_ARG\]/);
});

await t.test('soul_expand 的 from 上界：校验函数拒绝 + expandRange 兜底夹紧', async () => {
  // 直接测导出的校验函数，不靠源码正则：等价重构不会误报，也不会因换写法漏报。
  const err = validateExpandArgs(String(MAX_SEQ + 1), '1');
  assert.match(String(err), new RegExp('0-' + MAX_SEQ), '工具层必须拒绝 from 超过上界');
  assert.equal(validateExpandArgs('1', '2'), null);
  // 接线也要有测试：index.js 若不调用 validateExpandArgs，工具层会静默夹紧而不是报错。
  const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(indexSource, /validateExpandArgs\(args\.from, args\.to\)/);
  const started = Date.now();
  // from 巨大、to 很小时，旧实现会把 end 抬到 from，同步空转十亿次。
  const out = expandRange({ eventAt: () => null }, 1000000000, 1, { limit: 200 });
  const elapsed = Date.now() - started;
  assert.ok(out.to <= MAX_SEQ, 'to=' + out.to);
  assert.ok(elapsed < 1500, 'elapsed=' + elapsed);
});

await t.test('同日补写快照会清掉已删笔记，不把旧文件写回', async () => {
  const savedHome = process.env.DSH_HOME;
  const other = await makeHome('dsh-mem-snap-rewrite-');
  process.env.DSH_HOME = other.dir;
  try {
    const memory = join(other.dir, 'memory');
    await mkdir(join(memory, 'notes'), { recursive: true });
    await writeFile(join(memory, 'MEMORY.md'), '# core\n');
    await writeFile(join(memory, 'notes', 'a.md'), 'a\n');
    await writeFile(join(memory, 'notes', 'b.md'), 'b\n');
    const today = new Date().toISOString().slice(0, 10);
    const dest = join(memory, '.snapshots', today + 'T00-00-03');
    await mkdir(join(dest, 'notes'), { recursive: true });
    await writeFile(join(dest, '.started'), new Date().toISOString());
    // 模拟「上一次补写已经落过盘」：dest 里有 b.md 和 PERSONA.md，源里随后把它们删掉。
    // 不预置的话，cp 到空目录本来就只有 a.md，这个用例抓不到合并复制的缺陷。
    await writeFile(join(dest, 'notes', 'b.md'), 'b-stale\n');
    await writeFile(join(dest, 'PERSONA.md'), '# old persona\n');
    // 首次快照失败后用户删掉了 b.md 与 PERSONA.md，随后同日补写：备份里不能再留着。
    await rm(join(memory, 'notes', 'b.md'));
    const out = await snapshotMemory();
    assert.equal(out.dir, dest);
    assert.deepEqual((await readdir(join(dest, 'notes'))).sort(), ['a.md']);
    await assert.rejects(stat(join(dest, 'PERSONA.md')), /ENOENT/);
    await stat(join(dest, '.complete'));
  } finally {
    process.env.DSH_HOME = savedHome;
    await other.cleanup();
  }
});


await t.test('P1 源记忆全空时不清空当天残目录', async () => {
  const prevHome = process.env.DSH_HOME
  const h = await makeHome('dsh-mem-empty-')
  try {
    const memDir = join(h.dir, 'memory')
    await mkdir(memDir, { recursive: true })
    const day = new Date().toISOString().slice(0, 10)
    const residual = join(memDir, '.snapshots', day + 'T00-00-05')
    await mkdir(residual, { recursive: true })
    await writeFile(join(residual, '.started'), 'x')
    await writeFile(join(residual, 'evolve.sqlite'), 'graph')
    // 放一个顶层文件：旧实现若在检测源为空之前就清理目录，这个文件会消失。
    await writeFile(join(residual, 'MEMORY.md'), '# old core\n')
    const out = await snapshotMemory({ keep: 7 })
    assert.equal(out.copied, 0)
    assert.match(out.error, /没有可快照/)
    // 残目录与图谱快照必须原样保留：源全空不是「备份坏了」，不能把当天已写的图谱删掉。
    assert.equal(await stat(join(residual, 'evolve.sqlite')).then(() => true), true)
    assert.equal(await stat(join(residual, 'MEMORY.md')).then(() => true), true)
  } finally {
    process.env.DSH_HOME = prevHome
    await h.cleanup()
  }
})

await t.test('P0 来源指纹：文件改了 memory_read 标已过时', async () => {
  const src = join(home.dir, 'fingerprint-source.txt');
  await writeFile(src, 'v1', 'utf8');
  const saved = await callTool(tools1, 'memory_write', {
    title: '指纹来源', content: '这条记忆依据一个源文件。', paths: [src], force: true,
  });
  assert.match(saved, /已保存归档记忆/);
  const id = /\[([^\]]+)\]/.exec(saved)[1];
  assert.match(await callTool(tools1, 'memory_read', { id }), /来源：[\s\S]*未变/);
  await writeFile(src, 'v2-changed', 'utf8');
  assert.match(await callTool(tools1, 'memory_read', { id }), /已变更/);
});

await t.test('P0 检索准入：只命中一个词的条目被折叠而不是列出', async () => {
  await callTool(tools1, 'memory_write', { title: '折叠测试甲', content: 'zebra 只在正文出现一次。', force: true });
  const out = await callTool(tools1, 'memory_search', { query: 'zebra 完全不相关的另一个词' });
  assert.match(out, /低相关已折叠/);
  assert.doesNotMatch(out, /折叠测试甲/);
});

await t.test('memory_write 自动记录来源会话与事件序号', async () => {
  setSessionSeqProvider(() => 42);
  const saved = await callTool(tools1, 'memory_write', {
    title: '来源会话测试', content: '这条记忆应带来源会话与事件序号。', force: true,
  }, { agent: { session: { id: 'sess-abc123' } } });
  const open = saved.indexOf('[');
  const close = saved.indexOf(']', open + 1);
  const id = open >= 0 && close > open ? saved.slice(open + 1, close) : '';
  const out = await callTool(tools1, 'memory_read', { id });
  assert.match(out, /来源会话：sess-abc123 #42/);
  setSessionSeqProvider(null);
});

await t.test('<private> 段在落盘前被整段摘掉', async () => {
  const saved = await callTool(tools1, 'memory_write', {
    title: '私密段测试',
    content: '公开部分 AAAA。<private>绝密串 zz-hunter2</private>公开部分 B。',
    force: true,
  });
  const open = saved.indexOf('[');
  const close = saved.indexOf(']', open + 1);
  const id = open >= 0 && close > open ? saved.slice(open + 1, close) : '';
  const body = await callTool(tools1, 'memory_read', { id });
  assert.doesNotMatch(body, /zz-hunter2/);
  assert.match(body, /公开部分 AAAA/);
  assert.match(body, /公开部分 B/);
  const file = await readFile(join(notesDir, id + '.md'), 'utf8');
  assert.doesNotMatch(file, /<private>/);
});

await t.test('<private> 在会话缓冲入口就被摘掉，图谱写路径拿不到原文', async () => {
  const buffer = new MemoryBuffer()
  buffer.push('s-private', {
    type: 'user/message',
    data: { message: { content: '可见部分。<private>缓冲里的绝密串 zz-buffer</private>结尾。' } },
  })
  const drained = JSON.stringify(buffer.take('s-private'))
  assert.doesNotMatch(drained, /zz-buffer|缓冲里的绝密串/, '缓冲里不应留下私密段：' + drained)
  assert.match(drained, /可见部分/, '公开部分必须还在')
})

await t.test('未闭合/嵌套的 <private> 不会把私密内容漏出去', async () => {
  const unclosed = stripPrivate('公开开头。<private>没写闭合，后面的都算私密');
  assert.equal(unclosed.unclosed, true);
  assert.equal(unclosed.text, '公开开头。');
  const nested = stripPrivate('<private>外层 A<private>内层 B</private>外层 C</private>公开结尾');
  assert.equal(nested.text, '公开结尾');
  assert.doesNotMatch(nested.text, /外层|内层/);
  // 孤立的 </private> 没有开标签可配，无法判断私密段从哪里开始；整段不输出。
  // 宁可多摘一段，也不把用户标注过的内容留在盘上。
  const stray = stripPrivate('公开 A</private>公开 B');
  assert.equal(stray.text, '');
  assert.ok(stray.removed > 0);
});

await t.test('说「怎么关闭记忆？」「不要关闭记忆」不会关掉整个会话', async () => {
  assert.equal(sessionModeIntent('关闭跨会话记忆'), 'off');
  assert.equal(sessionModeIntent('这次别记了'), 'off');
  assert.equal(sessionModeIntent('恢复记忆'), 'normal');
  assert.equal(sessionModeIntent('不要关闭记忆'), '');
  assert.equal(sessionModeIntent('怎么关闭跨会话记忆？'), '');
  assert.equal(sessionModeIntent('这次别记错我的名字'), '');
  assert.equal(sessionModeIntent('如何恢复记忆？'), '');
  assert.equal(sessionModeIntent('帮我关掉记忆吧'), 'off');
});

await t.test('正文只有 <private> 段时拒绝保存', async () => {
  const out = await callTool(tools1, 'memory_write', {
    title: '全私密', content: '<private>只说给这一轮听</private>', force: true,
  });
  assert.match(out, /\[err:E_ARG\]/);
});

await t.test('<private> 的八种写法、title 与跨分片都不落盘', async () => {
  const forms = [
    ['规范写法', 'A<private>SECRET-1</private>B'],
    ['大写标签', 'A<PRIVATE>SECRET-2</PRIVATE>B'],
    ['开标签带空格', 'A<private >SECRET-3</private >B'],
    ['标签前空格', 'A< private>SECRET-4</ private>B'],
    ['HTML 实体', 'A&lt;private&gt;SECRET-5&lt;/private&gt;B'],
    ['零宽字符', 'A<priv\u200bate>SECRET-6</priv\u200bate>B'],
    ['未闭合', 'A<private>SECRET-7'],
    ['孤立闭合', 'A</private>SECRET-8'],
  ];
  for (const [name, raw] of forms) {
    const out = stripPrivate(raw).text;
    assert.doesNotMatch(out, /SECRET-\d/, name + ' 泄漏了：' + out);
  }
  const saved = await callTool(tools1, 'memory_write', {
    title: '标题<private>SECRET-T</private>尾巴',
    content: '正常正文。',
    force: true,
  });
  const m = /\[([^\]]+)\]/.exec(saved);
  assert.ok(m, '没拿到 id：' + saved);
  const file = await readFile(join(notesDir, m[1] + '.md'), 'utf8');
  assert.doesNotMatch(file, /SECRET-T/);
  assert.match(file, /标题尾巴/);
  const cut = createPrivateStripper();
  assert.equal(cut('记住这个 <private>我的密码是 hunter2').text, '记住这个');
  assert.equal(cut('另外我的邮箱是 a@b.com</private>').text, '');
  assert.equal(createPrivateStripper()('普通文本').text, '普通文本');
});

await t.test('GUARD.json 里全是坏正则时回落默认规则并点名告警', async () => {
  const path = join(memoryDir, 'GUARD.json');
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const bodies = [
      { reject: ['(?i)sk-'] },
      { reject: ['(?i)sk-'], sensitive: ['(?:password)\\s*[:=]\\s*\\S{6,}'] },
    ];
    for (const body of bodies) {
      await writeFile(path, JSON.stringify(body), 'utf8');
      _resetGuardCache();
      // 拆开拼接：这些只是形状像凭据的测试串，连起来会让发布闸门报 CREDENTIAL。
      const TOKENS = [
        'sk-' + 'abcdefghijklmnopqrstuvwx',
        'ghp_' + 'abcdefghijklmnopqrstuvwx',
        'AKIA' + 'ABCDEFGHIJKLMNOP',
        'glpat-' + 'abcdefghijklmnopqrstuvwx',
      ];
      for (const token of TOKENS) {
        assert.equal(checkGuard(token).kind, 'reject', token.slice(0, 8) + ' 应被拒收');
      }
    }
    assert.ok(warnings.some((w) => /无法编译/.test(w)), '没点名坏正则：' + warnings.join(' | '));
  } finally {
    console.warn = original;
    await rm(path, { force: true });
    _resetGuardCache();
  }
});

await t.test('三种私钥头写法都拒收', async () => {
  // 同样拆开拼接：只为验证「头一出现就拒收」，不必留完整私钥头字面量。
  const HEADS = [
    '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----',
    '-----BEGIN ' + 'SSH2 ENCRYPTED PRIVATE KEY-----',
  ];
  for (const head of HEADS) {
    assert.equal(checkGuard(head).kind, 'reject', head + ' 没被拒收');
  }
});

await t.test('私钥整块打码：三种头都不留正文（redact / redactSecrets）', async () => {
  // 头和正文拆开拼接：仓库里不留完整私钥块字面量（preflight 会拦）。
  const body = 'MIIEpAIBAAKCAQEA' + 'x9y8z7w6v5u4'.repeat(4);
  const labels = ['RSA PRIVATE KEY', 'PGP PRIVATE KEY BLOCK', 'SSH2 ENCRYPTED PRIVATE KEY'];
  for (const label of labels) {
    const block = '-----BEGIN ' + label + '-----\r\n' + body + '\r\n-----END ' + label + '-----';
    const source = '配置如下：\n' + block + '\n请保存。';
    for (const [name, fn] of [['redact', redact], ['redactSecrets', redactSecrets]]) {
      const out = fn(source);
      assert.doesNotMatch(out, /MIIEpAIBAAKCAQEA|x9y8z7w6v5u4/, label + ' 经 ' + name + ' 仍残留正文：' + out);
      assert.match(out, /\[REDACTED KEY\]/, label + ' 经 ' + name + ' 没有打码标记：' + out);
    }
  }
  // 两个块放在同一段文本里：只替换首个匹配（比如正则漏了 g）会被抓出来。
  const twice = ['RSA PRIVATE KEY', 'PGP PRIVATE KEY BLOCK']
    .map((label) => '-----BEGIN ' + label + '-----\r\n' + body + '\r\n-----END ' + label + '-----')
    .join('\n中间\n');
  const maskedTwice = redact(twice);
  assert.equal((maskedTwice.match(/\[REDACTED KEY\]/g) ?? []).length, 2, '一段文本里的两个私钥块都要打码：' + maskedTwice);
  assert.doesNotMatch(maskedTwice, /MIIEpAIBAAKCAQEA|x9y8z7w6v5u4/, '第二个私钥块仍残留正文');
});

await t.test('未闭合 <private> 只影响当前回合，下一回合不再吞消息', async () => {
  const buffer = new MemoryBuffer();
  buffer.push('s-reset', { type: 'user/message', data: { message: { content: '记住这个 <private>密码是 hunter2' } } });
  const first = JSON.stringify(buffer.take('s-reset'));
  assert.doesNotMatch(first, /hunter2/, '当前回合的私密内容仍要摘掉');
  buffer.push('s-reset', { type: 'user/message', data: { message: { content: '今天天气不错，记得买牛奶' } } });
  const second = JSON.stringify(buffer.take('s-reset'));
  assert.match(second, /今天天气不错/, '下一回合的普通消息不应被上一回合的未闭合标签吞掉：' + second);
  buffer.push('s-reset', { type: 'user/message', data: { message: { content: '<private>未闭合' } } });
  buffer.clear('s-reset');
  assert.equal(buffer.strippers.has('s-reset'), false, '会话清掉后私密状态也要清掉');
});
await t.test('H-1 缓冲复位：reset 只清私密状态，不丢已缓冲事件', async () => {
  const buffer = new MemoryBuffer();
  buffer.push('s-boundary', { type: 'user/message', data: { message: { content: '记住这个 <private>密码是 hunter2' } } });
  buffer.reset('s-boundary');
  assert.equal(buffer.peek('s-boundary').length, 1, 'reset 不应丢掉已缓冲的事件');
  buffer.push('s-boundary', { type: 'user/message', data: { message: { content: '今天天气不错，记得买牛奶' } } });
  const out = JSON.stringify(buffer.take('s-boundary'));
  assert.match(out, /今天天气不错/, 'reset 后下一条普通消息不应被吞：' + out);
  assert.doesNotMatch(out, /hunter2/, '私密正文仍不能进缓冲');
  assert.equal(buffer.size, 0, 'take 后缓冲应排空');
});

await t.test('memory_brief 返回索引卡而不是正文', async () => {
  const out = await callTool(tools1, 'memory_brief', {});
  assert.match(out, /记忆索引/);
  assert.match(out, /最近写入/);
  assert.match(out, /memory_read/);
  assert.doesNotMatch(out, /zz-hunter2|zebra 只在正文出现一次/);
});

await t.test('宿主注入的运行时上下文不进入图谱', async () => {
  const blocks = normalize([
    { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: 'Current runtime context. Current working directory: C:/x' } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: '必须用中文回答所有问题' } },
  ]);
  assert.equal(blocks.find((b) => b.seq === 0).sourceKind, 'host');
  const { nodes } = extract(blocks);
  assert.equal(nodes.filter((n) => n.kind === 'constraint' && n.seq === 0).length, 0);
  assert.equal(nodes.filter((n) => n.kind === 'constraint' && n.seq === 1).length, 1);
});

await t.test('P0 闲时整理默认关闭：run 直接返回 disabled', async () => {
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run' }));
  assert.equal(out.ok, false);
  assert.equal(out.skipped, 'disabled');
});

await t.test('P0 闲时整理开关持久化到 DREAMING.json', async () => {
  const on = await callTool(tools1, 'memory_dreaming', { action: 'on' });
  assert.match(on, /已开启/);
  const raw = JSON.parse(await readFile(join(memoryDir, 'DREAMING.json'), 'utf8'));
  assert.equal(raw.enabled, true);
  assert.match(await callTool(tools1, 'memory_dreaming', { action: 'status' }), /已开启/);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
  const off = JSON.parse(await readFile(join(memoryDir, 'DREAMING.json'), 'utf8'));
  assert.equal(off.enabled, false);
});

await t.test('P0 闲时整理 dry-run 不写盘、apply 写不超过上限且带 dream 标签', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([
    { id: 'n1', kind: 'decision', text: '缓存失效采用事件驱动而不是轮询', why: '轮询延迟高且浪费 CPU', seq: 11 },
    { id: 'n2', kind: 'progress', text: '缓存失效采用事件驱动而不是轮询（已完成）', seq: 12 },
    { id: 'n3', kind: 'progress', text: '缓存失效采用事件驱动而不是轮询（已测试）', seq: 13 },
    { id: 'n4', kind: 'constraint', text: '必须保持 Node 22 兼容', seq: 14 },
    { id: 'n5', kind: 'constraint', text: '必须保持 Node 22 兼容（CI 已验）', seq: 15 },
  ]));
  const count = async () => (await readdir(notesDir)).filter((n) => n.endsWith('.md')).length;
  const before = await count();
  const dry = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run' }));
  assert.equal(dry.dryRun, true);
  assert.ok(dry.candidates >= 1, '没有选出候选');
  assert.equal(await count(), before, 'dry-run 写了盘');

  const applied = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true }));
  assert.equal(applied.dryRun, false);
  assert.ok(applied.written >= 1 && applied.written <= 3, 'written=' + applied.written);
  assert.equal(await count(), before + applied.written);
  const index = await readIndex();
  const dreams = index.notes.filter((n) => Array.isArray(n.tags) && n.tags.includes('dream'));
  assert.ok(dreams.length >= 1, '没有写入带 dream 标签的笔记');

  const again = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true }));
  assert.equal(again.skipped, 'cooldown');

  await callTool(tools1, 'memory_dreaming', { action: 'off' });
  setDreamNodeProvider(null);
});


await t.test('P0 AI 清理：只 retire 模型判定的垃圾节点，keep 与编造 id 不动', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([
    { id: 'g1', kind: 'progress', text: '用户说好的那我们继续下一步吧', seq: 21 },
    { id: 'g2', kind: 'progress', text: '网络断开重试网络断开重试网络断开', seq: 22 },
    { id: 'g3', kind: 'decision', text: '缓存失效采用事件驱动而不是轮询', why: '轮询延迟高且浪费 CPU', seq: 23 },
  ]));
  const retired = [];
  setDreamRetireProvider((agent, ids) => { retired.push(...ids); return ids.length });
  setDreamGenerator(async () => ({ items: [
    { id: 'g1', verdict: 'noise', reason: '寒暄' },
    { id: 'g2', verdict: 'duplicate', reason: '断网重复' },
    { id: 'g3', verdict: 'keep', reason: '决策' },
    { id: 'not-a-node', verdict: 'noise', reason: '编造 id' },
  ] }));
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true, force: true }));
  assert.equal(out.cleanup.available, true);
  assert.equal(out.cleanup.planned, 2);
  assert.equal(out.cleanup.retired, 2);
  assert.equal(out.cleanup.invalid, 1);
  assert.deepEqual(retired.sort(), ['g1', 'g2']);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});

await t.test('P0 AI 不可用时 apply 不 retire 任何节点', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([{ id: 'g9', kind: 'progress', text: '网络断开重试网络断开重试网络断开', seq: 31 }]));
  const retired = [];
  setDreamRetireProvider((agent, ids) => { retired.push(...ids); return ids.length });
  setDreamGenerator(null);
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true, force: true }));
  assert.equal(out.cleanup.available, false);
  assert.equal(out.cleanup.retired, 0);
  assert.equal(retired.length, 0);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});

await t.test('P0 整理模型全部报错时降级：不 retire、可用性标记为 false', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([{ id: 'g10', kind: 'progress', text: '网络断开重试网络断开重试网络断开', seq: 41 }]));
  const retired = [];
  setDreamRetireProvider((agent, ids) => { retired.push(...ids); return ids.length });
  setDreamGenerator(async () => { throw new Error('provider down') });
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true, force: true }));
  assert.equal(out.cleanup.available, false);
  assert.equal(out.cleanup.reason, 'llm_failed');
  assert.equal(out.cleanup.retired, 0);
  assert.equal(retired.length, 0);
  assert.match(String(out.cleanup.error || ''), /provider down/);
  setDreamGenerator(null);
  setDreamNodeProvider(null);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});

await t.test('P0 分批：chunkItems 按 12 条切块且不丢条目', async () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: 'n' + i }));
  const chunks = chunkItems(items, 12);
  assert(chunks.length === 3, '应切成 3 块');
  assert(chunks[0].length === 12 && chunks[1].length === 12 && chunks[2].length === 1, '块大小应为 12/12/1');
  const flat = chunks.flat().map((x) => x.id);
  assert(flat.length === 25 && new Set(flat).size === 25, '合并后不丢不重');
});

await t.test('P0 截断容错：从 max-tokens 截断的 JSON 里捞出完整裁决', async () => {
  const items = [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }];
  const truncated = '{"items":[{"id":"a1","verdict":"noise","reason":"表态"},{"id":"a2","verdict":"keep","reason":"有内容"},{"id":"a3","verdict":"dup';
  const parsed = parseCleanupVerdicts(truncated, items);
  const retired = parsed.retire.map((x) => x.id);
  assert(retired.includes('a1'), '应捞出 a1 的 noise');
  assert(!retired.includes('a2'), 'keep 不应被 retire');
  assert(parsed.invalid <= 1, '不完整对象计入 invalid 或忽略');
});

await t.test('P0 部分批失败：成功批的裁决仍然生效', async () => {
  const nodes = Array.from({ length: 13 }, (_, i) => ({ id: 'p' + i, kind: 'progress', text: '第' + i + '条实质进展记录', seq: i + 1 }));
  setDreamNodeProvider(() => nodes);
  let calls = 0;
  setDreamGenerator(async (req) => {
    calls += 1;
    if (calls > 1) throw new Error('provider down');
    const first = req.data.items[0];
    return '{"items":[{"id":' + JSON.stringify(first.id) + ',"verdict":"noise","reason":"重复进度"}]}';
  });
  const retired = [];
  setDreamRetireProvider((agent, ids) => { retired.push(...ids); return ids.length; });
  const first = await callTool(tools1, 'memory_dreaming', { action: 'on' });
  assert(!first.includes('[err:'), 'on 应成功，实际：' + first.slice(0, 200));
  const run = await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true, force: true });
  assert(run.includes('"available": true'), '部分失败仍应 available=true，实际：' + run.slice(0, 400));
  assert(retired.length === 1, '成功批应 retire 1 条，实际 ' + retired.length);
  assert(run.includes('E_INTERNAL') || run.includes('provider down') || run.includes('error'), '应带部分失败信息');
  setDreamGenerator(null);
  setDreamRetireProvider(null);
  setDreamNodeProvider(() => []);
});

await t.test('P0 截断对象恢复：{text, finishKind} 形式的 max-tokens 裁决仍被捞回', async () => {
  const items = [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }];
  const reply = { text: '{"items":[{"id":"b1","reason":"表态","verdict":"noise"},{"id":"b2","verdict":"keep","reason":"有内容"},{"id":"b3","verdict":"dup', finishKind: 'max-tokens' };
  const parsed = parseCleanupVerdicts(reply, items);
  const retired = parsed.retire.map((x) => x.id);
  assert(retired.includes('b1'), '字段顺序不同也应捞出 b1');
  assert(!retired.includes('b2'), 'keep 不应被 retire');
  assert(parsed.invalid <= 1, '不完整对象计入 invalid 或忽略');
});

await t.test('P0 无 llm：生成器返回 unavailable 时不算成功、也不 retire', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([{ id: 'u1', kind: 'progress', text: '网络断开重试网络断开重试网络断开', seq: 51 }]));
  const retired = [];
  setDreamRetireProvider((agent, ids) => { retired.push(...ids); return ids.length });
  setDreamGenerator(async () => ({ unavailable: true }));
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true, force: true }));
  assert.equal(out.cleanup.available, false);
  assert.equal(out.cleanup.reason, 'no_llm');
  assert.equal(retired.length, 0);
  setDreamGenerator(null);
  setDreamNodeProvider(() => []);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});

await t.test('P0 retired/restore：最近裁决可枚举，restore 能把节点恢复', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([{ id: 'r1', kind: 'progress', text: '网络断开重试网络断开重试网络断开', seq: 61 }]));
  setDreamGenerator(async () => ({ items: [{ id: 'r1', verdict: 'noise', reason: '重复' }] }));
  setDreamRetireProvider((agent, ids) => ids.length);
  await callTool(tools1, 'memory_dreaming', { action: 'run', apply: true, force: true });
  const listed = await callTool(tools1, 'memory_dreaming', { action: 'retired' });
  assert.match(listed, /r1/, 'retired 应能列出最近 retire 的节点');
  const restored = [];
  setDreamRestoreProvider((agent, ids) => { restored.push(...ids); return ids.length; });
  const out = await callTool(tools1, 'memory_dreaming', { action: 'restore', ids: ['r1'] });
  assert.match(out, /已恢复 1 个节点/);
  assert.deepEqual(restored, ['r1']);
  setDreamGenerator(null);
  setDreamRestoreProvider(null);
  setDreamRetireProvider(null);
  setDreamNodeProvider(() => []);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});


  await t.test('P0 retired 列出以库里真实状态为准', async () => {
    setDreamRetiredListProvider(() => [])
    const empty = await callTool(tools1, 'memory_dreaming', { action: 'retired' })
    assert.ok(String(empty).includes('当前没有 retired 节点'), 'empty: ' + empty)
    setDreamRetiredListProvider(() => [{ id: 'deadbeef01', kind: 'decision', text: 'x', retiredAt: 1 }])
    const listed = await callTool(tools1, 'memory_dreaming', { action: 'retired' })
    assert.ok(String(listed).includes('deadbeef01'), 'listed: ' + listed)
    setDreamRetiredListProvider(null)
  })


await t.test('P0 截断恢复：verdict 写在 id 之前也不串位', async () => {
  // 整体不是合法 JSON（缺外层数组），只能走 recoverItems；旧实现会把 a2 的 noise 判给 a1。
  const reply = { text: '{"verdict":"keep","id":"a1","reason":"有内容"},{"verdict":"noise","id":"a2","reason":"断网重试重复"}', finishKind: 'max-tokens' };
  const parsed = parseCleanupVerdicts(reply, [{ id: 'a1' }, { id: 'a2' }]);
  const retired = parsed.retire.map((x) => x.id);
  assert.deepEqual(retired, ['a2'], 'retired=' + JSON.stringify(retired));
  assert.equal(parsed.keep, 1);
});

await t.test('P0 无路由：E_NO_ROUTE 归因 no_llm，不按 llm_failed', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([{ id: 'n1', kind: 'progress', text: '断网重试断网重试断网重试断网重试', seq: 71 }]));
  const retired = [];
  setDreamRetireProvider((agent, ids) => { retired.push(...ids); return ids.length; });
  setDreamGenerator(async () => {
    const err = new Error('未配置模型路由');
    err.code = 'E_NO_ROUTE';
    throw err;
  });
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', force: true }));
  assert.equal(out.cleanup.available, false);
  assert.equal(out.cleanup.reason, 'no_llm', 'reason=' + out.cleanup.reason);
  assert.equal(retired.length, 0);
  setDreamGenerator(null);
  setDreamRetireProvider(null);
  setDreamNodeProvider(() => []);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});

await t.test('P0 retired 列取失败要说原因，不能伪装成空列表', async () => {
  setDreamRetiredListProvider(() => ({ ok: false, reason: 'db locked' }));
  const out = await callTool(tools1, 'memory_dreaming', { action: 'retired' });
  assert.match(String(out), /列取失败/, 'out=' + out);
  assert.match(String(out), /db locked/);
  assert.match(String(out), /\[err:E_INTERNAL\]/);
  setDreamRetiredListProvider(null);
});

await t.test('P0 同对象两个 id：verdict 按最近归属，不互相串位', async () => {
  const items = [{ id: 'x1' }, { id: 'x2' }]
  const reply = '{"items":[{"id":"x1","verdict":"noise","id":"x2","verdict":"keep"},'
  const parsed = parseCleanupVerdicts(reply, items)
  assert.deepEqual(parsed.retire.map((x) => x.id), ['x1'], '只该退役 x1：' + JSON.stringify(parsed))
});

await t.test('P0 reason 里含 { 时裁决不丢', async () => {
  const items = [{ id: 'y1' }]
  const reply = '{"items":[{"id":"y1","verdict":"noise","reason":"含 { 括号"},{"id":"y2",'
  const parsed = parseCleanupVerdicts(reply, items)
  assert.deepEqual(parsed.retire.map((x) => x.id), ['y1'], '应捞出 y1：' + JSON.stringify(parsed))
});

await t.test('P0 dry-run 不报 rejected；wouldRetire 已移除（与 planned 恒等）', async () => {
  await callTool(tools1, 'memory_dreaming', { action: 'on' });
  setDreamNodeProvider(() => ([{ id: 'w1', kind: 'progress', text: '网络断开重试网络断开重试网络断开', seq: 71 }]));
  setDreamGenerator(async () => '{"items":[{"id":"w1","verdict":"noise","reason":"重复"}]}');
  setDreamRetireProvider((agent, ids) => ids.length);
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', force: true }));
  assert.equal(out.cleanup.rejected, 0, 'dry-run 不该有 rejected');
  assert.equal(out.cleanup.planned, 1, 'dry-run 应给出 planned');
  // wouldRetire 曾与 planned 恒等且未过护栏，0.3.40 移除；真实条数看 apply 后的 retired/rejected。
  assert.equal(out.cleanup.wouldRetire, undefined, 'wouldRetire 已移除');
  assert.equal(out.cleanup.retired, 0);
  setDreamGenerator(null);
  setDreamRetireProvider(null);
  setDreamNodeProvider(() => []);
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});


await t.test('P0 reason 也按最近 id 配对，不串位', async () => {
  const reply = { text: '{"items":[{"id":"r1","verdict":"keep","reason":"属于寒暄","id":"r2","verdict":"noise","reason":"断网重试重复"},', finishKind: 'max-tokens' };
  const parsed = parseCleanupVerdicts(reply, [{ id: 'r1' }, { id: 'r2' }]);
  assert.deepEqual(parsed.retire.map((x) => x.id), ['r2'], JSON.stringify(parsed));
  assert.equal(parsed.retire[0].reason, '断网重试重复', 'reason=' + JSON.stringify(parsed.retire[0]));
});

await t.test('P0 截断的尾部对象：未闭合也要捞回完整裁决', async () => {
  const reply = { text: '{"items":[{"id":"t1","verdict":"keep","reason":"有用"},{"id":"t2","verdict":"noise","reason":"重复"}', finishKind: 'length' };
  const parsed = parseCleanupVerdicts(reply, [{ id: 't1' }, { id: 't2' }]);
  assert.deepEqual(parsed.retire.map((x) => x.id), ['t2'], JSON.stringify(parsed));
});

await t.test('P1 DREAMING.json 损坏时 run 明确跳过，不用默认值覆盖', async () => {
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const file = join(process.env.DSH_HOME, 'memory', 'DREAMING.json');
  writeFileSync(file, '{ broken json', 'utf8');
  const out = JSON.parse(await callTool(tools1, 'memory_dreaming', { action: 'run', force: true }));
  assert.equal(out.skipped, 'corrupt', JSON.stringify(out));
  writeFileSync(file, JSON.stringify({ enabled: false }), 'utf8');
  await callTool(tools1, 'memory_dreaming', { action: 'off' });
});

await t.test('S-1 整链：含 <private> 的消息在回合日志、注入与检索里都不出现', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = (opts) => { world.sections.push(opts); return { dispose() {} }; };
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  const savedDatabase = process.env.DSH_SOUL_DATABASE;
  apply(world.ctx, { memory: { enabled: true }, enabled: false, database: ':memory:' });
  try {
    const pre = world.handlers.get('agent/pre-step');
    const end = world.handlers.get('session/event');
    assert.ok(pre && end, 'pre-step / session-event 没注册');
    const agent = { session: { id: 's-step-private', header: { cwd: home.dir } } };
    const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
    const run = async (text) => {
      const message = msg(text);
      await pre({ agent, messages: [message] }, async () => ({ kind: 'continue', messages: [message] }));
      await end(agent.session, { type: 'turn/end', data: {} });
      await new Promise((r) => setTimeout(r, 300));
    };
    await run('必须用 pnpm 安装依赖，先看仓库结构。');
    await run('不对，必须用 pnpm <private>我的密码是 hunter2-secret</private>，别用 npm。');
    await run('继续看仓库结构，务必先整理依赖，<private>邮箱 a@b.com</private>然后写文档。');
    const turnFiles = (await readdir(join(memoryDir, 'turns'))).filter((n) => n.endsWith('.md'));
    assert.ok(turnFiles.length > 0, '没有回合日志');
    let turns = '';
    for (const name of turnFiles) turns += await readFile(join(memoryDir, 'turns', name), 'utf8');
    assert.match(turns, /必须用 pnpm/, '正常内容应该留下');
    assert.match(turns, /继续看仓库结构/, '第三轮的原话应该留下');
    assert.doesNotMatch(turns, /hunter2-secret|a@b\.com/, '回合日志泄漏私密段：' + turns);
    const skeleton = world.sections.find((s) => s.name === 'dsh-soul:memory');
    assert.ok(skeleton, '没有图谱注入节');
    const injected = String(await skeleton.text({ agent }));
    assert.match(injected, /纠正/, '纠正节点应该进图谱');
    assert.doesNotMatch(injected, /hunter2-secret|<private>/, '注入泄漏：' + injected);
    const recalled = await callTool(world.tools, 'memory_search', { query: 'hunter2-secret' });
    assert.doesNotMatch(recalled, /hunter2-secret/, '检索泄漏：' + recalled);
  } finally {
    if (savedDatabase === undefined) delete process.env.DSH_SOUL_DATABASE;
    else process.env.DSH_SOUL_DATABASE = savedDatabase;
  }
});
await t.test('H-1 宿主边界：off 模式与无 scope 的回合也会复位私密状态', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = (opts) => { world.sections.push(opts); return { dispose() {} }; };
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  const savedDatabase = process.env.DSH_SOUL_DATABASE;
  apply(world.ctx, { memory: { enabled: true }, enabled: false, database: ':memory:' });
  try {
    const pre = world.handlers.get('agent/pre-step');
    const end = world.handlers.get('session/event');
    assert.ok(pre && end, 'pre-step / session-event 没注册');
    const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
    const turn = async (agent, text) => {
      const message = msg(text);
      await pre({ agent, messages: [message] }, async () => ({ kind: 'continue', messages: [message] }));
      await end(agent.session, { type: 'turn/end', data: {} });
      await new Promise((r) => setTimeout(r, 80));
    };

    // A：未闭合私密进缓冲后，同一回合切到 off；turn/end 不满足 capture 条件。
    const a = { session: { id: 's-reset-off', header: { cwd: home.dir } } };
    const first = msg('记住这个 <private>off 路径密码 hunter2-off');
    await pre({ agent: a, messages: [first] }, async () => ({ kind: 'continue', messages: [first] }));
    await setMode('s-reset-off', 'off');
    await end(a.session, { type: 'turn/end', data: {} });
    await setMode('s-reset-off', 'normal');
    await turn(a, '务必保留：off 复位后项目进度正常，明天交付。');

    // B：没有 pre-step（recorder.end() 返回 null），私密状态由会话事件产生。
    const b = { session: { id: 's-reset-noscope', header: { cwd: home.dir } } };
    await end(b.session, { type: 'tool/call', data: { name: 'probe', args: { note: '工具输出 <private>无 scope 未闭合 hunter2-noscope' } } });
    await end(b.session, { type: 'turn/end', data: {} });
    await turn(b, '务必保留：无 scope 复位后缓存策略改为事件驱动。');

    const skeleton = world.sections.find((s) => s.name === 'dsh-soul:memory');
    assert.ok(skeleton, '没有图谱注入节');
    const injected = String(await skeleton.text({ agent: b }));
    assert.match(injected, /off 复位后项目进度正常/, 'off 回合后下一句被吞了：' + injected);
    assert.match(injected, /无 scope 复位后缓存策略/, '无 scope 回合后下一句被吞了：' + injected);
    assert.doesNotMatch(injected, /hunter2-off|hunter2-noscope/, '注入泄漏私密段：' + injected);
  } finally {
    if (savedDatabase === undefined) delete process.env.DSH_SOUL_DATABASE;
    else process.env.DSH_SOUL_DATABASE = savedDatabase;
  }
});

await t.test('F-3 个人信息笔记：标记敏感、检索不露号码、显式阅读才见正文', async () => {
  const phone = '13812345678';
  const saved = await callTool(tools1, 'memory_write', { title: '患者随访记录', content: '患者：张伟，手机号 ' + phone + '，病历号 MR2026001。', force: true });
  assert.match(saved, /已标记为敏感/, '写入应提示已标记敏感：' + saved);
  assert.match(saved, /手机号|患者姓名/, '应点名敏感类别：' + saved);
  const id = String(saved).match(/\[([^\]]+)\]/)?.[1];
  assert.ok(id, '没拿到笔记 id：' + saved);
  const found = await callTool(tools1, 'memory_search', { query: phone });
  assert.doesNotMatch(found, /13812345678/, '检索不应出现号码：' + found);
  const read = await callTool(tools1, 'memory_read', { id });
  assert.match(read, /13812345678/, '显式读取应能看到正文：' + read);
  assert.match(read, /标记为敏感（手机号）/, '读取应说明为什么隐藏：' + read);
});

await t.test('F-3 图谱个人信息：入库标敏感、注入与联想都不带出去', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:pii-test';
    store.recordNodes(scope, { nodes: [
      { id: 'n-pii', kind: 'constraint', claim: '患者：张伟，手机号 13812345678' },
      { id: 'n-normal', kind: 'constraint', claim: '必须用 pnpm 安装依赖' },
    ] });
    assert.equal(store.nodeRow('n-pii').sensitive, true, '个人信息节点应标敏感');
    assert.equal(store.nodeRow('n-normal').sensitive, false, '普通约束不该被误标');
    const card = projectionText(store, scope, 600);
    assert.match(card, /必须用 pnpm/, '普通约束应还在：' + card);
    assert.doesNotMatch(card, /13812345678|张伟/, '注入不应带出个人信息：' + card);
  } finally { store.close(); }
});

await t.test('F-7 过期约束：只在超期且开启时加一行日期', async () => {
  const now = Date.now();
  const old = now - 100 * 86400000;
  const nodes = [{ id: 'c-old', kind: 'constraint', claim: '必须用 pnpm', state: 'active', pin: 1, seq: 1, created: old, recorded_at: old }];
  const marked = project(nodes, { staleAfterDays: 90, now });
  assert.match(marked, /记录于 .*可能已过期/, '超期约束应提示：' + marked);
  const fresh = project([{ ...nodes[0], created: now, recorded_at: now }], { staleAfterDays: 90, now });
  assert.doesNotMatch(fresh, /可能已过期/, '新约束不该提示：' + fresh);
  const off = project(nodes, { staleAfterDays: 0, now });
  assert.doesNotMatch(off, /可能已过期/, '关闭时不该提示：' + off);
});

await t.test('F-1 brief 显示可读项目名，不再只有哈希 scope', async () => {
  const out = await callTool(tools1, 'memory_brief', {}, { agent: { session: { id: 's-brief', header: { cwd: 'C:/work/medical-bid' } } } });
  assert.match(out, /当前项目：medical-bid/, '应显示目录名：' + out.slice(0, 400));
  assert.match(out, /project:[0-9a-f]+/, '内部 scope 仍应可查：' + out.slice(0, 400));
});
await t.test('M-1/M-2 PII：分隔号码、单字姓名与四类误报', async () => {
  const hits = [
    '138 1234 5678',
    '138-1234-5678',
    '138—1234·5678',
    '110101-19900307-651X',
    '11010519491231002X',
    '11010519491231002x',
    '患者：王',
    '患者：欧阳明月',
  ];
  for (const text of hits) assert.ok(detectPii(text), '应命中：' + text);
  assert.equal(detectPii('患者：无'), null, '患者：无 不是姓名');
  assert.equal(detectPii('患者：不详'), null, '患者：不详 不是姓名');
  const misses = [
    'SN123456010112345',
    '金额 123456199001123456 元',
    '设备编号 110105199003071234',
    '版本 11010519900307123',
  ];
  for (const text of misses) assert.equal(detectPii(text), null, '不该误标：' + text);
  const original = '患者：张伟，手机号 138 1234 5678';
  assert.equal(detectPii(original)?.kind, 'phone');
  assert.equal(original, '患者：张伟，手机号 138 1234 5678', '识别不能改原文');
  assert.deepEqual(piiKinds(original).sort(), ['patient', 'phone'], '两类都应列出');
});

await t.test('S-1 span 层：手机号入库即标记，旧 span 查询时遮蔽', async () => {
  const store = new Store(':memory:');
  try {
    const legacyScope = 'project:span-legacy';
    store.putSpans(legacyScope, 's-old', [{
      seq: 1, kind: 'user/message', text: '旧日志：手机号 13812345678', hash: 'h-old', sensitive: 0, sensitiveReason: null,
    }]);
    const legacy = searchIndex(store, legacyScope, '手机号', { limit: 3 });
    assert.ok(legacy.spans.length > 0, '旧 span 不该被丢掉：' + JSON.stringify(legacy));
    const legacyText = JSON.stringify(legacy.spans);
    assert.doesNotMatch(legacyText, /13812345678/, '旧 span 查询时也要遮蔽：' + legacyText);
    assert.match(legacyText, /已隐藏/, '遮蔽要说明原因：' + legacyText);

    const scope = 'project:span-ingest';
    const session = {
      id: 's-ingest', seq: 2,
      eventAt: (seq) => seq === 1 ? { type: 'user/message', data: { message: { content: [{ type: 'text', text: '患者：张伟，手机号 13812345678' }] } } } : null,
    };
    const res = ingest(store, scope, session);
    assert.equal(res.added, 1, '应写入一条 span');
    const rows = store.findSpans(scope, '13812345678', 5);
    assert.equal(rows.length, 1, 'span 应能按原文找到');
    assert.equal(rows[0].sensitive, 1, '入库时就该标敏感');
    assert.equal(rows[0].sensitive_reason, '手机号', '要记住类别');
    const found = searchIndex(store, scope, '患者', { limit: 3 });
    assert.ok(found.spans.length > 0, '检索应仍返回片段：' + JSON.stringify(found));
    const text = JSON.stringify(found.spans);
    assert.doesNotMatch(text, /13812345678/, '检索不应带出号码：' + text);
    assert.match(text, /含手机号，已隐藏/, '遮蔽文本应点名类别：' + text);
  } finally { store.close(); }
});

await t.test('S-1 source=graph 只读图谱，不写 span', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = () => ({ dispose() {} });
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  apply(world.ctx, { memory: { enabled: true }, enabled: false, database: ':memory:' });
  const agent = { session: {
    id: 's-span-graph', header: { cwd: home.dir }, seq: 2,
    eventAt: (seq) => seq === 1 ? { type: 'user/message', data: { message: { content: [{ type: 'text', text: '患者：张伟，手机号 13812345678' }] } } } : null,
  } };
  const out = JSON.parse(await callTool(world.tools, 'soul_recall', { query: '患者', source: 'graph' }, { agent }));
  assert.equal(out.spans.length, 0, 'source=graph 不该返回原文：' + JSON.stringify(out));
  assert.equal(out.coverage.spans, 0, 'source=graph 不该写 span：' + JSON.stringify(out.coverage));
});

await t.test('T-1 四出口：注入、命中、联想、统计与原文都不带号码', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:pii-exits';
    store.recordNodes(scope, {
      nodes: [
        { id: 'x-normal', kind: 'constraint', claim: '必须用 pnpm 安装依赖' },
        { id: 'x-pii', kind: 'observation', claim: '患者：张伟，手机号 13812345678' },
      ],
      edges: [{ src: 'x-normal', dst: 'x-pii', rel: 'related', w: 1 }],
    });
    assert.equal(store.nodeRow('x-pii').sensitive, true);
    assert.match(store.nodeRow('x-pii').sensitive_reason, /手机号/, '节点应记住类别');
    const card = projectionText(store, scope, 600);
    assert.doesNotMatch(card, /13812345678|张伟/, '注入泄漏：' + card);
    const hits = recall(store, scope, 'pnpm', { limit: 5 });
    assert.doesNotMatch(JSON.stringify(hits), /13812345678|张伟/, '命中泄漏：' + JSON.stringify(hits));
    const around = neighbourhood(store, scope, 'x-normal');
    assert.doesNotMatch(JSON.stringify(around), /13812345678|张伟/, '联想泄漏：' + JSON.stringify(around));
    assert.match(JSON.stringify(around), /敏感内容已隐藏/, '联想要说明已隐藏');
    const stats = store.graphStats(scope);
    assert.doesNotMatch(JSON.stringify(stats), /13812345678|张伟/, '统计泄漏：' + JSON.stringify(stats));
    assert.ok(stats.hubs.length >= 2, '敏感节点仍应参与度数统计：' + JSON.stringify(stats.hubs));
    assert.ok(stats.hubs.every((h) => h.degree >= 1), '度数不能因为遮蔽被清零');
  } finally { store.close(); }
});

await t.test('R-1 检索：FTS 与 LIKE 并行，字面命中优先', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:retrieval';
    store.putSpans(scope, 's-a', [{ seq: 1, kind: 'x', text: 'core memory 说明', hash: 'r1' }]);
    store.putSpans(scope, 's-b', [{ seq: 2, kind: 'x', text: '路径 E_CORE_FULL 的报错', hash: 'r2' }]);
    const fts = searchIndex(store, scope, 'memory', { limit: 3 });
    assert.ok(fts.searched.fts > 0, 'FTS 应能检索：' + JSON.stringify(fts.searched));
    const out = searchIndex(store, scope, 'E_CORE_FULL', { limit: 3 });
    assert.ok(out.searched.like > 0, 'LIKE 应能检索：' + JSON.stringify(out.searched));
    assert.equal(out.spans[0].seq, 2, '字面命中行应排第一：' + JSON.stringify(out.spans));
    assert.equal(out.spans[0].exact, true, '应标出整串字面命中');
  } finally { store.close(); }
});

await t.test('R-2 检索：三个词优先 AND，零结果再退 OR', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:and';
    store.putSpans(scope, 's-and', [{ seq: 1, kind: 'x', text: 'alpha beta gamma 都在', hash: 'r3' }]);
    const out = searchIndex(store, scope, 'alpha beta gamma', { limit: 3 });
    assert.equal(out.searched.mode, 'and', '应先用 AND：' + JSON.stringify(out.searched));
    assert.equal(out.spans.length, 1, '应命中：' + JSON.stringify(out));
    const orScope = 'project:or';
    store.putSpans(orScope, 's-or', [{ seq: 2, kind: 'x', text: 'alpha beta 少一个词', hash: 'r3b' }]);
    const fallback = searchIndex(store, orScope, 'alpha beta gamma', { limit: 3 });
    assert.equal(fallback.searched.mode, 'or', 'AND 零结果应退 OR：' + JSON.stringify(fallback.searched));
    assert.ok(fallback.spans.length > 0, '退 OR 后应命中：' + JSON.stringify(fallback));
  } finally { store.close(); }
});

await t.test('R-2b MMR：同一件事说三遍不占满三条，重排不抛错', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:mmr';
    store.putSpans(scope, 's-m1', [
      { seq: 1, kind: 'x', text: 'deploy ok 部署完成，日志一致', hash: 'r-m1' },
      { seq: 2, kind: 'x', text: 'deploy ok 部署完成，日志一致', hash: 'r-m2' },
      { seq: 3, kind: 'x', text: 'deploy ok 部署完成，日志一致', hash: 'r-m3' },
      { seq: 4, kind: 'x', text: 'deploy 失败：module loader 找不到 entry', hash: 'r-m4' },
    ]);
    const out = searchIndex(store, scope, 'deploy', { limit: 3 });
    assert.equal(out.spans.length, 3, '取数上限不该被重排改掉：' + JSON.stringify(out.spans));
    assert.ok(out.spans.some((row) => /module loader/.test(row.text)), '不同内容应被 MMR 提上来：' + JSON.stringify(out.spans.map((row) => row.text)));
  } finally { store.close(); }
});

await t.test('R-2d 阈值筛空时仍返回前几条，不静默丢结果', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:threshold';
    // 10 条候选，每条只沾一个查询词：3 个词时 need=2，相关集为空。
    const rows = []
    for (let i = 0; i < 10; i += 1) {
      const word = ['alpha', 'beta', 'gamma'][i % 3]
      rows.push({ seq: i + 1, kind: 'x', text: word + ' 单独一条候选 ' + i, hash: 'th-' + i })
    }
    store.putSpans(scope, 's-th', rows);
    const out = searchIndex(store, scope, 'alpha beta gamma', { limit: 3 });
    assert.equal(out.searched.candidates, 10, '候选数应记录：' + JSON.stringify(out.searched));
    assert.equal(out.spans.length, 3, '阈值筛空时应回退前 3 条，而不是 0 条：' + JSON.stringify(out));
  } finally { store.close(); }
});

await t.test('R-2c 只读打开：能检索，且不会顺手建出空库', async () => {
  const dbPath = join(home.dir, 'ro-evolve.sqlite');
  const writer = new Store(dbPath);
  try {
    writer.putSpans('project:ro', 's-ro', [{ seq: 1, kind: 'x', text: '只读出口能检索这一行', hash: 'r-ro' }]);
  } finally { writer.close(); }
  const reader = new Store(dbPath, { readOnly: true });
  try {
    const out = searchIndex(reader, 'project:ro', '只读出口', { limit: 3 });
    assert.ok(out.spans.length > 0, '只读连接应能检索：' + JSON.stringify(out));
  } finally { reader.close(); }
  const missing = join(home.dir, 'nope.sqlite');
  assert.throws(() => new Store(missing, { readOnly: true }), '文件不存在时应直接报错');
  assert.equal(existsSync(missing), false, '只读打开不能建出空库');
});
await t.test('R-3 检索出口：凭据与 PII 不返回原文', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:egress';
    store.putSpans(scope, 's-egress', [
      { seq: 1, kind: 'x', text: 'password: hunter2secret', hash: 'r4a' },
      { seq: 2, kind: 'x', text: '手机号 13812345678', hash: 'r4b' },
    ]);
    const credential = JSON.stringify(searchIndex(store, scope, 'password', { limit: 3 }).spans);
    assert.doesNotMatch(credential, /hunter2secret/, '凭据不该带出：' + credential);
    assert.match(credential, /敏感凭据|凭据规则/, '凭据应被单独遮蔽：' + credential);
    const pii = JSON.stringify(searchIndex(store, scope, '13812345678', { limit: 3 }).spans);
    assert.doesNotMatch(pii, /13812345678/, 'PII 不该带出：' + pii);
    assert.match(pii, /手机号/, 'PII 应标出类别：' + pii);
  } finally { store.close(); }
});

await t.test('R-4 expand：跨事件 private 与敏感内容都隐藏', async () => {
  const event = (text) => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text }] } } });
  const session = {
    eventAt: (seq) => seq === 1 ? event('<private>秘密甲 13812345678')
      : seq === 2 ? event('秘密乙 13900001111</private> 可见尾部')
      : seq === 3 ? event('password: hunter2secret') : null,
  };
  const out = expandRange(session, 1, 3, { limit: 4000 });
  assert.doesNotMatch(out.text, /13812345678|13900001111/, 'private 里的号码不该出现：' + out.text);
  assert.doesNotMatch(out.text, /秘密甲|秘密乙/, '跨事件 private 正文不该出现：' + out.text);
  assert.doesNotMatch(out.text, /hunter2secret/, '凭据不该出现：' + out.text);
  assert.match(out.text, /可见尾部/, '闭合标签后的可见内容应保留：' + out.text);
  assert.match(out.text, /已隐藏/, '应留下遮蔽说明：' + out.text);
  const tail = expandRange(session, 2, 2, { limit: 4000 });
  assert.doesNotMatch(tail.text, /秘密乙|13900001111/, '从 private 中间起读不能泄漏前缀：' + tail.text);
  assert.equal(tail.text, '', '从 private 中间起读无法确认起点时整段隐藏：' + tail.text);
});

await t.test('R-5 保留期：本地 30 天、外部 7 天，fts 不残留', async () => {
  const now = Date.now();
  const day = 86400000;
  const store = new Store(':memory:', { now: () => now, spanRetentionDays: 30, externalRetentionDays: 7 });
  try {
    const scope = 'project:retention';
    store.putSpans(scope, 's-local', [{ seq: 1, kind: 'x', text: '四十天前的本地记录', hash: 'old-local', created: now - 40 * day }]);
    assert.equal(store.spanCoverage(scope).spans, 0, '本地超 30 天应删');
    store.putSpans(scope, 'qclaw:ext', [{ seq: 2, kind: 'x', text: '十天前的外部记录', hash: 'old-ext', created: now - 10 * day }]);
    assert.equal(store.spanCoverage(scope).spans, 0, '外部超 7 天应删');
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM span_fts').get().n, 0, 'fts 不能残留孤儿行');
    store.putSpans(scope, 's-local', [{ seq: 3, kind: 'x', text: '刚写入的本地记录', hash: 'new-local', created: now }]);
    assert.equal(store.spanCoverage(scope).spans, 1, '新鲜记录应保留');
  } finally { store.close(); }
});

await t.test('R-5b 升级：schema 10 的 span 缺 created 也能打开并回填', async () => {
  const db10 = join(memoryDir, 'schema10-span-created.sqlite');
  const raw = new DatabaseSync(db10);
  raw.exec(`CREATE TABLE span(
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL,
    seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL,
    text TEXT NOT NULL, bytes INTEGER NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0,
    sensitive_reason TEXT);
    INSERT INTO span(scope,session,seq,kind,hash,text,bytes) VALUES('project:v10','s-v10',1,'x','v10-hash','旧 span 保留',12);
    PRAGMA user_version=10;`);
  raw.close();
  const upgraded = new Store(db10);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 13, '应升到 13');
    const cols = upgraded.db.prepare('PRAGMA table_info(span)').all().map((c) => c.name);
    assert.ok(cols.includes('created'), 'span 应补出 created 列：' + cols.join(','));
    const row = upgraded.db.prepare("SELECT text, created FROM span WHERE hash='v10-hash'").get();
    assert.equal(row?.text, '旧 span 保留', '旧记录不能丢');
    assert.ok(row?.created > 0, '旧记录应按升级时点回填 created：' + JSON.stringify(row));
  } finally { upgraded.close(); }
});

await t.test('R-5c 升级：schema 11 的重复 span 先去重再建唯一索引', async () => {
  const db11 = join(memoryDir, 'schema11-span-dup.sqlite');
  const raw11 = new DatabaseSync(db11);
  raw11.exec(`CREATE TABLE span(
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL,
    seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL,
    text TEXT NOT NULL, bytes INTEGER NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0,
    sensitive_reason TEXT);
    INSERT INTO span(scope,session,seq,kind,hash,text,bytes) VALUES('project:v11','s-v11',1,'x','h1','重复一',9);
    INSERT INTO span(scope,session,seq,kind,hash,text,bytes) VALUES('project:v11','s-v11',1,'x','h2','重复二',9);
    PRAGMA user_version=11;`);
  raw11.close();
  const up11 = new Store(db11);
  try {
    assert.equal(up11.db.prepare('PRAGMA user_version').get().user_version, 13);
    assert.equal(up11.db.prepare('SELECT COUNT(*) n FROM span').get().n, 1, '同一 session+seq 应只留一条');
    assert.equal(up11.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND name='span_occurrence'").get().n, 1);
  } finally { up11.close(); }
});

await t.test('R-5d 升级：schema 11 的 node 表没有 session 也能补列建索引', async () => {
  const db11 = join(memoryDir, 'schema11-node-session.sqlite');
  const raw11 = new DatabaseSync(db11);
  raw11.exec(`CREATE TABLE node(
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, claim TEXT NOT NULL,
    terms TEXT NOT NULL, anchor TEXT, hash TEXT, source TEXT, seq INTEGER NOT NULL DEFAULT 0,
    pin INTEGER NOT NULL DEFAULT 0, valid_from INTEGER NOT NULL, valid_to INTEGER,
    recorded_at INTEGER NOT NULL, weight REAL NOT NULL DEFAULT 1.0,
    support INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'active', created INTEGER NOT NULL, seen INTEGER NOT NULL,
    sensitive INTEGER NOT NULL DEFAULT 0, sensitive_reason TEXT);
    INSERT INTO node(id,scope,kind,claim,terms,valid_from,recorded_at,created,seen)
      VALUES('n-old','project:v11','fact','旧节点','旧',1,1,1,1);
    PRAGMA user_version=11;`);
  raw11.close();
  const up11 = new Store(db11);
  try {
    assert.equal(up11.db.prepare('PRAGMA user_version').get().user_version, 13);
    assert.equal(up11.db.prepare("SELECT COUNT(*) n FROM pragma_table_info('node') WHERE name='session'").get().n, 1);
    assert.equal(up11.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND name='node_session'").get().n, 1);
    assert.equal(up11.db.prepare("SELECT session FROM node WHERE id='n-old'").get().session, null);
  } finally { up11.close(); }
});

await t.test('R-6 grep：字面、正则、countOnly、翻页与 scope', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:grep';
    store.putSpans(scope, 's-grep', [
      { seq: 1, kind: 'x', text: '路径 E:/repo/a.js 失败', hash: 'g1' },
      { seq: 2, kind: 'x', text: '路径 E:/repo/b.js 成功', hash: 'g2' },
      { seq: 3, kind: 'x', text: '无关内容', hash: 'g3' },
      { seq: 4, kind: 'x', text: '<private>' + 'x'.repeat(300) + '</private> 路径 E:/repo/c.js 失败', hash: 'g4' },
    ]);
    store.putSpans(scope, 'qclaw:ext', [{ seq: 9, kind: 'x', text: '外部 E:/repo/ext.js', hash: 'g-ext' }]);
    const one = grepSpans(store, scope, 'E:/repo/a.js', { target: 'project', currentSession: 's-grep' });
    assert.equal(one.total, 1, '字面应命中一条：' + JSON.stringify(one));
    assert.equal(one.matches[0].current, true, '应标记当前会话');
    const hidden = grepSpans(store, scope, 'E:/repo/c.js', { target: 'project', context: 80 });
    assert.match(hidden.matches[0].snippet, /E:\/repo\/c\.js/, 'private 前缀后仍应给出正确片段：' + JSON.stringify(hidden));
    assert.doesNotMatch(hidden.matches[0].snippet, /x{20}/, 'private 内容不能进片段');
    const rePrivate = grepSpans(store, scope, 'E:/repo/c\\.js', { target: 'project', regex: true, context: 80 });
    assert.match(rePrivate.matches[0].snippet, /E:\/repo\/c\.js/, '正则也应在脱敏文本上定位：' + JSON.stringify(rePrivate));
    const page = grepSpans(store, scope, 'E:/repo/', { target: 'project', limit: 1 });
    assert.equal(page.total, 4, '项目范围应含外部记录：' + JSON.stringify(page));
    assert.equal(page.matches.length, 1, 'limit 应生效');
    assert.equal(page.next, 1, '应给出下一页游标：' + JSON.stringify(page));
    const page2 = grepSpans(store, scope, 'E:/repo/', { target: 'project', limit: 1, cursor: page.next });
    assert.equal(page2.next, 2, '第二页应继续：' + JSON.stringify(page2));
    const page4 = grepSpans(store, scope, 'E:/repo/', { target: 'project', limit: 1, cursor: 3 });
    assert.equal(page4.matches.length, 1, '末页应有一条');
    assert.equal(page4.next, null, '末页不应再给游标：' + JSON.stringify(page4));
    const re = grepSpans(store, scope, 'E:/repo/[abc]\\.js', { target: 'project', regex: true, limit: 3 });
    assert.equal(re.total, 3, '正则应命中三条：' + JSON.stringify(re));
    const count = grepSpans(store, scope, 'E:/repo/', { target: 'project', countOnly: true });
    assert.equal(count.count, 4, 'countOnly 应只给数量：' + JSON.stringify(count));
    assert.equal(count.matches, undefined, 'countOnly 不该返回片段');
    const onlySession = grepSpans(store, scope, 'E:/repo/', { target: 'session', session: 's-grep' });
    assert.equal(onlySession.total, 3, 'session 范围不该含外部记录：' + JSON.stringify(onlySession));
    const onlyExternal = grepSpans(store, scope, 'E:/repo/', { target: 'external' });
    assert.equal(onlyExternal.total, 1, 'external 范围只该有外部记录：' + JSON.stringify(onlyExternal));
  } finally { store.close(); }
});

await t.test('R-7 工具预算：第三次 soul_grep 被次数拦下', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = () => ({ dispose() {} });
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  apply(world.ctx, { memory: { enabled: true, retrievalCalls: 2, retrievalBytes: 8000 }, enabled: false, database: ':memory:' });
  const event = (text) => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text }] } } });
  const agent = { session: { id: 's-budget', header: { cwd: home.dir }, seq: 2, eventAt: (seq) => seq === 1 ? event('路径 E:/repo/a.js 报错') : null } };
  const first = JSON.parse(await callTool(world.tools, 'soul_grep', { query: 'E:/repo/a.js' }, { agent }));
  assert.equal(first.total, 1, '第一次应命中：' + JSON.stringify(first));
  const second = JSON.parse(await callTool(world.tools, 'soul_grep', { query: 'E:/repo/a.js' }, { agent }));
  assert.equal(second.total, 1, '第二次也应命中：' + JSON.stringify(second));
  const third = JSON.parse(await callTool(world.tools, 'soul_grep', { query: 'E:/repo/a.js' }, { agent }));
  assert.equal(third.error, 'retrieval_budget_exhausted', '第三次应被次数拦下：' + JSON.stringify(third));
});

await t.test('R-8 工具预算：连续零命中后停止换词重搜', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = () => ({ dispose() {} });
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  apply(world.ctx, { memory: { enabled: true, retrievalCalls: 5, retrievalBytes: 8000 }, enabled: false, database: ':memory:' });
  const agent = { session: { id: 's-miss', header: { cwd: home.dir }, seq: 1, eventAt: () => null } };
  const first = JSON.parse(await callTool(world.tools, 'soul_recall', { query: 'zzzznotfound' }, { agent }));
  assert.ok(Array.isArray(first.spans) && !first.error, '第一次应是正常结果：' + JSON.stringify(first));
  await callTool(world.tools, 'soul_recall', { query: 'zzzznotfound' }, { agent });
  const third = JSON.parse(await callTool(world.tools, 'soul_recall', { query: 'zzzznotfound' }, { agent }));
  assert.equal(third.error, 'retrieval_no_progress', '连续两次零命中后应停止：' + JSON.stringify(third));
});

await t.test('R-9 工具预算：字节用尽后不再执行', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = () => ({ dispose() {} });
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  apply(world.ctx, { memory: { enabled: true, retrievalCalls: 5, retrievalBytes: 3000 }, enabled: false, database: ':memory:' });
  const event = (text) => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text }] } } });
  const agent = { session: { id: 's-bytes', header: { cwd: home.dir }, seq: 2, eventAt: (seq) => seq === 1 ? event('a'.repeat(1000)) : null } };
  const results = [];
  for (let i = 0; i < 4; i += 1) {
    results.push(JSON.parse(await callTool(world.tools, 'soul_expand', { from: 1, to: 1, limit: 2000 }, { agent })));
  }
  const failedAt = results.findIndex((item) => item.error === 'retrieval_bytes_exhausted');
  assert.ok(failedAt > 0, '连续大结果应触发字节预算：' + JSON.stringify(results));
  assert.ok(results.slice(0, failedAt).every((item) => typeof item.text === 'string' && item.text.length > 0), '预算内应正常返回：' + JSON.stringify(results));
  assert.ok(results[failedAt].used >= 2000, '应报出已用字节：' + JSON.stringify(results[failedAt]));
});

await t.test('R-10 工具预算：召回字节不足时提前拒绝且不扣次数', async () => {
  const world = makeCtx();
  world.ctx.get = (key) => key === 'workingDirectory' ? { get: () => home.dir } : undefined;
  world.ctx.systemPrompt.context = () => ({ dispose() {} });
  world.ctx.commands = { register: () => ({ dispose() {} }) };
  apply(world.ctx, { memory: { enabled: true, retrievalCalls: 2, retrievalBytes: 2500 }, enabled: false, database: ':memory:' });
  const event = (text) => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text }] } } });
  const agent = { session: { id: 's-bytes-recall', header: { cwd: home.dir }, seq: 1, eventAt: (seq) => seq === 1 ? event('b'.repeat(1600)) : null } };
  const first = JSON.parse(await callTool(world.tools, 'soul_expand', { from: 1, to: 1, limit: 2000 }, { agent }));
  assert.equal(typeof first.text, 'string', '第一次展开应正常：' + JSON.stringify(first));
  const low1 = JSON.parse(await callTool(world.tools, 'soul_recall', { query: '路径 E:/repo/a.js' }, { agent }));
  assert.equal(low1.error, 'retrieval_bytes_exhausted', '字节不足应提前拒绝：' + JSON.stringify(low1));
  const low2 = JSON.parse(await callTool(world.tools, 'soul_recall', { query: '路径 E:/repo/a.js' }, { agent }));
  assert.equal(low2.error, 'retrieval_bytes_exhausted', '拒绝不应消耗次数：' + JSON.stringify(low2));
});

await t.test('R-11 展开：整条被私密遮掉时报告 hidden', async () => {
  const event = (text) => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text }] } } });
  const session = { id: 's-hidden-expand', eventAt: (seq) => seq === 1 ? event('<private>秘密甲') : seq === 2 ? event('<private>秘密乙') : null };
  const out = expandRange(session, 1, 2, { limit: 2000 });
  assert.equal(out.text, '', '整条隐藏不应回放内容：' + JSON.stringify(out));
  assert.equal(out.hidden, 2, '应报告隐藏了两条：' + JSON.stringify(out));
  assert.match(out.note || '', /2 条事件含私密或凭据/, '应说明隐藏原因：' + JSON.stringify(out));
});

await t.test('R-12 账本：跨会话展开只读本项目，且拒绝越权 id', async () => {
  const cwd = join(home.dir, 'proj-ledger');
  const sid = 'session-0001';
  const folder = projectFolder(cwd);
  const dir = join(home.dir, 'sessions', folder, sid);
  await mkdir(dir, { recursive: true });
  const header = { type: 'session', cwd, createdAt: 1 };
  const ev1 = { seq: 1, type: 'user/message', time: 1000, data: { message: { content: [{ type: 'text', text: '第一行 路径 E:/repo/ledger.js' }] } } };
  const ev2 = { seq: 2, type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: '第二行 结论：账本可读' }] } } };
  const lines = [JSON.stringify(header), JSON.stringify(ev1), JSON.stringify(ev2)].join('\n') + '\n';
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines)));
  const listed = listLedgerSessions({ cwd });
  assert.equal(listed.length, 1, '应列出一个会话：' + JSON.stringify(listed));
  assert.equal(listed[0].session, sid);
  const ledger = readSessionLedger(sid, { cwd });
  assert.equal(ledger.total, 2);
  const out = expandRange(ledger, 1, 2, { limit: 1000 });
  assert.match(out.text, /E:\/repo\/ledger\.js/, '应能展开历史会话原文：' + JSON.stringify(out));
  assert.match(out.text, /账本可读/);
  assert.throws(() => readSessionLedger('../escape', { cwd }), /会话 id 不合法/);
  assert.throws(() => readSessionLedger(sid, { cwd: join(home.dir, 'other') }), /账本/);
});

await t.test('R-13 重建：reindexFromLedger 清空旧 span 并从账本重灌', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:reindex';
    store.putSpans(scope, 'old-session', [{ seq: 1, kind: 'old', text: '旧数据 应被清掉', hash: 'oldhash', indexText: '旧数据' }]);
    const out = reindexFromLedger(store, scope, { cwd: join(home.dir, 'proj-ledger') });
    assert.equal(out.sessions, 1, '应重灌一个会话：' + JSON.stringify(out));
    assert.equal(out.coverage.ledgerSessions, 1);
    assert.ok(out.spans >= 2, '应重灌至少两条：' + JSON.stringify(out));
    assert.equal(out.coverage.missing.length, 0);
    const report = readReindexReport(store, scope);
    assert.equal(report.sessions, 1, '体检应读到重建报告：' + JSON.stringify(report));
    const hits = searchIndex(store, scope, 'ledger.js', { limit: 3 });
    assert.ok(hits.spans.some(row => /E:\/repo\/ledger\.js/.test(row.text)), '重建后应能搜到：' + JSON.stringify(hits));
    assert.equal(store.spanSessions(scope)[0].session, 'session-0001');
    assert.equal(searchIndex(store, scope, '旧数据', { limit: 3 }).spans.length, 0, '旧 span 应被清空');
  } finally { store.close(); }
});

await t.test('R-13b 重建：条数上限算挤出，不算缺失', async () => {
  const cwd = join(home.dir, 'proj-cap');
  const writeLedger = async (sid, createdAt, count, prefix) => {
    const dir = join(home.dir, 'sessions', projectFolder(cwd), sid);
    await mkdir(dir, { recursive: true });
    const lines = [JSON.stringify({ type: 'session', cwd, createdAt })];
    for (let i = 1; i <= count; i++) {
      lines.push(JSON.stringify({ seq: i, type: 'user/message', time: 1000 + i, data: { message: { content: [{ type: 'text', text: prefix + ' 第' + i + '条 唯一文本 ' + i }] } } }));
    }
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
  };
  await writeLedger('session-old', 1, 100, '旧会话');
  await writeLedger('session-new', 2, 20000, '新会话');
  const store = new Store(':memory:', { maxSpans: 20000 });
  try {
    const out = reindexFromLedger(store, 'project:cap', { cwd });
    assert.equal(out.sessions, 2, '两个会话都应重灌：' + JSON.stringify(out).slice(0, 400));
    assert.equal(out.missing.length, 0, '上限挤出不应算缺失：' + JSON.stringify(out.missing));
    assert.equal(out.retained, 20000, '应保留上限条数：' + out.retained);
    assert.ok(out.spans > 20000, '应写入超过上限：' + out.spans);
    assert.ok(out.evicted > 0, '应报告被挤出的条数：' + out.evicted);
    assert.equal(out.reachedCap, true, '应标记已达上限');
    assert.ok(out.evictedSessions.includes('session-old'), '最早会话应记为挤出：' + JSON.stringify(out.evictedSessions));
    assert.equal(out.evictedSessionCount, 1, '应单独统计被挤出的会话数：' + out.evictedSessionCount);
    assert.equal(out.unprocessed, 0, '所有会话都应被处理：' + out.unprocessed);
    assert.equal(out.coverage.missing.length, 0, 'coverage 也不该报缺失');
    assert.ok(out.coverage.ratio < 100, '覆盖率应按保留条数算：' + out.coverage.ratio);
  } finally { store.close(); }
});

await t.test('R-13c 索引上限可配置：默认 6 万，可下调', async () => {
  const a = new Store(':memory:');
  const b = new Store(':memory:', { maxSpans: 5000 });
  try {
    assert.equal(a.maxSpans, 60000, '默认上限应为 6 万：' + a.maxSpans);
    assert.equal(b.maxSpans, 5000, '显式上限应生效：' + b.maxSpans);
    assert.equal(settings({ memory: { maxSpans: 5000 } }).memory.maxSpans, 5000, 'settings 应接受 memory.maxSpans');
  } finally { a.close(); b.close(); }
});
await t.test('R-5e 升级：schema 12 的旧 FTS 改为外部内容表，且中文仍可搜', async () => {
  const db12 = join(memoryDir, 'schema12-fts-content.sqlite');
  const raw12 = new DatabaseSync(db12);
  raw12.exec(`CREATE TABLE span(
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL,
    seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL,
    text TEXT NOT NULL, bytes INTEGER NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0,
    sensitive_reason TEXT, created INTEGER NOT NULL DEFAULT 0);
    CREATE VIRTUAL TABLE span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);
    INSERT INTO span(scope,session,seq,kind,hash,text,bytes,created) VALUES('project:v12fts','s-v12',1,'x','h12','中文检索正文',18,1);
    INSERT INTO span_fts(rowid,text,scope,session,seq) VALUES(1,'中文检索正文','project:v12fts','s-v12',1);
    PRAGMA user_version=12;`);
  raw12.close();
  const up12 = new Store(db12);
  try {
    assert.equal(up12.db.prepare('PRAGMA user_version').get().user_version, 13);
    assert.equal(up12.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='span_fts_content'").get().n, 0, '外部内容表不应再有 shadow content 表');
    const hits = searchIndex(up12, 'project:v12fts', '中文检索', { limit: 3 });
    assert.ok(hits.spans.length >= 1, '迁移后中文应可搜：' + JSON.stringify(hits));
  } finally { up12.close(); }
});

await t.test('R-13d 重建：系统提示不进索引，空事件不计入覆盖率分母', async () => {
  const cwd = join(home.dir, 'proj-skip');
  const sid = 'session-skip';
  const dir = join(home.dir, 'sessions', projectFolder(cwd), sid);
  await mkdir(dir, { recursive: true });
  const systemText = 'You are an AI agent powered by DeepSeek Harness. ' + '系统提示正文 '.repeat(400) + ' SYS-MARKER-UNIQUE';
  const events = [
    { seq: 1, type: 'system/message', time: 1000, data: { message: { content: [{ type: 'text', text: systemText }] } } },
    { seq: 2, type: 'user/message', time: 2000, data: { message: { content: [{ type: 'text', text: '普通消息 USER-MARKER-UNIQUE' }] } } },
    { seq: 3, type: 'command/done', time: 3000, data: {} },
  ];
  const lines = [JSON.stringify({ type: 'session', cwd, createdAt: 1 }), ...events.map(e => JSON.stringify(e))].join('\n') + '\n';
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines)));
  const store = new Store(':memory:', { maxSpans: 1000 });
  try {
    const out = reindexFromLedger(store, 'project:skip', { cwd });
    assert.equal(out.systemPrompts, 1, '应报告跳过的系统提示：' + JSON.stringify(out).slice(0, 400));
    assert.equal(out.empty, 1, '空事件应单独计数：' + JSON.stringify(out).slice(0, 400));
    assert.equal(out.events, 1, '覆盖率分母只算可索引事件：' + out.events);
    assert.equal(out.spans, 1, '只应写入普通消息：' + out.spans);
    assert.equal(out.coverage.consideredEvents, 1);
    assert.equal(out.coverage.systemPrompts, 1);
    assert.equal(out.coverage.emptyEvents, 1);
    assert.equal(out.coverage.ratio, 100, '一条可索引事件应算出 100%：' + JSON.stringify(out.coverage));
    assert.equal(searchIndex(store, 'project:skip', 'SYS-MARKER-UNIQUE', { limit: 3 }).spans.length, 0, '系统提示不应可搜');
    assert.ok(searchIndex(store, 'project:skip', 'USER-MARKER-UNIQUE', { limit: 3 }).spans.length >= 1, '普通消息应可搜');
  } finally { store.close(); }
});

await t.test('R-14 节点来源：新节点带 session，旧节点计入无来源', async () => {
  const store = new Store(':memory:');
  try {
    const scope = 'project:source';
    const id = recordCorrection(store, scope, { text: '以后都用 SQLite 存索引', intent: '存储选择', seq: 7 }, { session: 'session-src-1' });
    assert.ok(id, '应写入修订节点');
    assert.equal(store.nodeRow(id).session, 'session-src-1', '新节点应带来源会话');
    assert.equal(store.countNodesWithoutSession(scope), 0);
    store.recordNodes(scope, { nodes: [{ id: 'legacy-node', kind: 'constraint', claim: '旧节点没有来源' }] });
    assert.equal(store.countNodesWithoutSession(scope), 1, '旧节点应计入无来源');
  } finally { store.close(); }
});

await t.test('M-3 撤销：笔记与图谱节点清位后重新进入注入', async () => {
  const phone = '13900001111';
  const saved = await callTool(tools1, 'memory_write', { title: '撤销测试', content: '联系人手机号 ' + phone, force: true });
  assert.match(saved, /已标记为敏感/, '写入应提示敏感：' + saved);
  const id = String(saved).match(/\[([^\]]+)\]/)?.[1];
  assert.ok(id, '没拿到笔记 id：' + saved);
  const listed = await callTool(tools1, 'memory_sensitive', { action: 'list' });
  assert.match(listed, new RegExp(id), '清单应列出这条：' + listed);
  assert.doesNotMatch(listed, new RegExp(phone), '清单不该露正文：' + listed);
  const revoked = await callTool(tools1, 'memory_sensitive', { action: 'unsensitive', id });
  assert.match(revoked, /已撤销/, '应撤销成功：' + revoked);
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  const note = (index.notes ?? []).find((n) => n.id === id);
  assert.ok(note && !note.sensitive, '索引里的敏感位应清掉：' + JSON.stringify(note));
  const read = await callTool(tools1, 'memory_read', { id });
  assert.match(read, new RegExp(phone), '撤销后正文仍可读：' + read);
  assert.doesNotMatch(read, /标记为敏感/, '撤销后不该再提示敏感：' + read);
  const listed2 = await callTool(tools1, 'memory_sensitive', { action: 'list' });
  assert.doesNotMatch(listed2, new RegExp(id), '撤销后不该再出现在清单：' + listed2);

  const store = new Store(':memory:');
  try {
    const scope = 'project:revoke-node';
    store.recordNodes(scope, { nodes: [{ id: 'n-revoke', kind: 'constraint', claim: '电话 ' + phone }] });
    assert.equal(store.nodeRow('n-revoke').sensitive, true);
    assert.doesNotMatch(projectionText(store, scope, 300), new RegExp(phone), '撤销前不该进注入');
    assert.equal(store.clearNodeSensitive(scope, 'n-revoke'), 1, '应清掉一位');
    const row = store.nodeRow('n-revoke');
    assert.equal(row.sensitive, false);
    assert.equal(row.sensitive_reason, null);
    assert.match(projectionText(store, scope, 300), new RegExp(phone), '撤销后应重新进入注入');
  } finally { store.close(); }
});

await t.test('M-2/M-4 升级：先备份、只补列、不再自动标敏感', async () => {
  const db8 = join(memoryDir, 'schema8-test.sqlite');
  const s8 = new Store(db8, { maxNodes: 2000 });
  const devices = Array.from({ length: 1000 }, (_, i) => ({
    id: 'dev-' + i, kind: 'resource', claim: '设备编号 11010519900307' + String(1000 + i).slice(-4),
  }));
  s8.recordNodes('project:mig8', { nodes: [
    ...devices,
    { id: 'm-device', kind: 'resource', claim: '设备编号 110105199003071234' },
    { id: 'm-phone', kind: 'observation', claim: '手机号 13812345678' },
  ] });
  s8.close();
  const raw = new DatabaseSync(db8);
  raw.exec('ALTER TABLE node DROP COLUMN sensitive_reason');
  raw.exec('ALTER TABLE node DROP COLUMN sensitive');
  raw.exec('ALTER TABLE span DROP COLUMN sensitive_reason');
  raw.exec('ALTER TABLE span DROP COLUMN sensitive');
  raw.exec('PRAGMA user_version=8');
  const count = raw.prepare('SELECT COUNT(*) AS c FROM node').get().c;
  raw.close();
  const upgraded = new Store(db8);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 13, '应升到 13');
    assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS c FROM node').get().c, count, '条数不能变');
    assert.equal(upgraded.nodeRow('m-device').sensitive, false, '迁移不该自动把设备编号标成敏感');
    assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS c FROM node WHERE sensitive=1').get().c, 0, '1000 条设备编号不该被回填成敏感');
  } finally { upgraded.close(); }
  const backups = await readdir(join(memoryDir, 'backups'));
  assert.ok(backups.some((n) => /^schema8-/.test(n)), '升级前应留备份：' + backups.join(','));

  const db9 = join(memoryDir, 'schema9-test.sqlite');
  const s9 = new Store(db9);
  s9.recordNodes('project:mig9', { nodes: [{ id: 'm9', kind: 'observation', claim: '手机号 13812345678' }] });
  s9.close();
  const raw9 = new DatabaseSync(db9);
  raw9.exec('UPDATE node SET sensitive_reason=NULL');
  raw9.exec('PRAGMA user_version=9');
  raw9.close();
  const s9b = new Store(db9);
  try {
    assert.equal(s9b.nodeRow('m9').sensitive, true, '0.4.20 已标的位要保留');
    assert.match(s9b.nodeRow('m9').sensitive_reason, /历史标记/, '旧标记要能复核');
  } finally { s9b.close(); }
  const backups9 = await readdir(join(memoryDir, 'backups'));
  assert.ok(backups9.some((n) => /^schema9-/.test(n)), 'schema 9 升级前也要备份');
});

await t.test('L-1 过期提示遇到非法时间不抛异常', async () => {
  assert.equal(staleSuffix(-1e16, { days: 90 }), '', '非法时间应返回空串');
  assert.equal(staleSuffix(0, { days: 90 }), '', '0 应返回空串');
  assert.match(staleSuffix(Date.now() - 100 * 86400000, { days: 90 }), /可能已过期/);
});

const result = t.finish();
await home.cleanup();
if (result.fail === 0) console.log('核心记忆自检通过。');
