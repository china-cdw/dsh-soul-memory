// 灵魂记忆设置页与本地接口的自检。
//
// 两层：
// 1. ui-settings.js 的纯函数与文件往返（默认值、非法输入、原子写）；
// 2. registerSoulUiRoutes 注册的三条路由——真实调 handler，喂假 req/res，
//    覆盖安全守卫（缺请求头、跨源、方法、Content-Type）与正常读写。
// 浏览器端 client.js 不进 Node 加载（依赖 window），只做语法解析。
import { readFileSync, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeHome, makeCtx, suite, assert } from './_testkit.mjs';
import {
  DISPLAY_MODES, UI_DEFAULTS, MAX_NICKNAME,
  normalizeUiSettings, validateUiPatch, readUiSettings, writeUiSettings, uiSettingsPath,
} from '../src/ui-settings.js';
import { registerSoulUiRoutes, withRouteError } from '../src/ui-routes.js';
import { conflictCandidates } from '../src/review-queue.js';
import { loadWriteToken } from '../src/memory/web-guard.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = await makeHome();
const s = suite('dsh-memory-ui');

/** 最小 res 桩件：记录状态码、头与响应体。 */
function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(key, value) { this.headers[String(key).toLowerCase()] = value },
    end(chunk) { this.body = chunk == null ? '' : String(chunk) },
  };
}

/** 写接口的进程内令牌：从 GET /state 拿到后，后续写请求自动带上。 */
let writeToken = '';

/** 最小 req 桩件：headers 可覆写，body 在微任务里推给 handler。 */
function fakeReq({ method = 'GET', headers = {}, body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  const auth = writeToken ? { 'x-dsh-soul-memory-token': writeToken } : {};
  req.headers = { host: '127.0.0.1:10036', 'x-dsh-soul-memory': '1', ...auth, ...headers };
  req.url = '/dsh-soul-memory/state';
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

async function hit(route, req) {
  const res = fakeRes();
  await route.handler(req, res);
  let json = null;
  try { json = res.body ? JSON.parse(res.body) : null } catch { /* 非 JSON 响应 */ }
  return { res, json };
}

try {
  await s.test('默认界面设置', () => {
    assert.deepEqual(readUiSettings(), UI_DEFAULTS);
    assert.deepEqual(DISPLAY_MODES, ['inline', 'sidebar', 'overlay', 'off']);
    assert.equal(UI_DEFAULTS.displayMode, 'inline');
  });

  await s.test('normalizeUiSettings 收敛非法值', () => {
    assert.equal(normalizeUiSettings({ displayMode: 'overlay' }).displayMode, 'overlay');
    assert.equal(normalizeUiSettings({ displayMode: 'nope' }).displayMode, 'inline');
    assert.equal(normalizeUiSettings({ nickname: '  山大王  ' }).nickname, '山大王');
    assert.equal(normalizeUiSettings({ nickname: 'x'.repeat(MAX_NICKNAME + 20) }).nickname.length, MAX_NICKNAME);
    assert.deepEqual(normalizeUiSettings(null), UI_DEFAULTS);
  });

  await s.test('validateUiPatch 只收已知字段且类型正确', () => {
    assert.deepEqual(validateUiPatch({ nickname: '大王' }), { ok: true, patch: { nickname: '大王' } });
    assert.equal(validateUiPatch({ displayMode: 'sidebar' }).ok, true);
    assert.equal(validateUiPatch({ displaymode: 'sidebar' }).ok, false);
    assert.equal(validateUiPatch({ displayMode: 1 }).ok, false);
    assert.equal(validateUiPatch({ nickname: {} }).ok, false);
    assert.equal(validateUiPatch([]).ok, false);
    assert.equal(validateUiPatch(null).ok, false);
  });

  await s.test('rulesBudget 只能是 0 或 400–8000', async () => {
    assert.equal(validateUiPatch({ rulesBudget: 0 }).ok, true);
    assert.equal(validateUiPatch({ rulesBudget: 5000 }).patch.rulesBudget, 5000);
    assert.equal(validateUiPatch({ rulesBudget: 399 }).ok, false);
    assert.equal(validateUiPatch({ rulesBudget: 8001 }).ok, false);
    assert.equal(validateUiPatch({ rulesBudget: '2000' }).ok, false);
    assert.equal(validateUiPatch({ rulesBudget: 2500.4 }).patch.rulesBudget, 2500);
  });

  await s.test('写入后读回一致，文件落在 memory/SOUL-UI.json', async () => {
    const saved = await writeUiSettings({ displayMode: 'sidebar', nickname: '山大王' });
    assert.equal(saved.displayMode, 'sidebar');
    assert.equal(saved.nickname, '山大王');
    assert.deepEqual(readUiSettings(), { displayMode: 'sidebar', nickname: '山大王', mutedUntil: 0, memoryPaused: false, rulesBudget: 0 });
    assert.ok(uiSettingsPath().replace(/\\/g, '/').endsWith('/memory/SOUL-UI.json'));
  });

  await s.test('损坏的文件回落到默认值而不是抛错', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(uiSettingsPath(), '{ 不是 json', 'utf8');
    assert.deepEqual(readUiSettings(), UI_DEFAULTS);
    // 恢复一份可用的设置供后面的路由测试用。
    await writeUiSettings({ displayMode: 'inline', nickname: '' });
  });

  const { ctx, routes } = makeCtx();
  // 与 index.js 接线方式一致：webServer 是可选的注入服务，回调参数才是带它的 ctx。
  ctx.inject(['webServer'], (c) => { registerSoulUiRoutes(c, { store: null }) });

  await s.test('注册十二条 exact 路由', () => {
    const paths = routes.map((r) => r.path).sort();
    assert.deepEqual(paths, [
      '/dsh-soul-memory/aliases',
      '/dsh-soul-memory/backup',
      '/dsh-soul-memory/dreaming',
      '/dsh-soul-memory/memories',
      '/dsh-soul-memory/notes',
      '/dsh-soul-memory/pending',
      '/dsh-soul-memory/review',
      '/dsh-soul-memory/rules',
      '/dsh-soul-memory/session',
      '/dsh-soul-memory/state',
      '/dsh-soul-memory/tier',
      '/dsh-soul-memory/ui',
    ]);
    assert.ok(routes.every((r) => r.kind === 'exact'));
  });

  const memoriesRoute = routes.find((r) => r.path.endsWith('/memories'));

  await s.test('GET memories 给记忆流补日期/标签/敏感标记', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = join(home.dir, 'memory', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'flow-demo.md'),
      '---\nid: flow-demo\ntitle: 记忆流样例\ntags: alpha, beta\ncreated: 2026-11-16T10:00:00.000Z\nupdated: 2026-11-16T10:00:00.000Z\nsensitive: true\n---\n\n正文不在这条路径里返回。\n',
      'utf8');
    const { res, json } = await hit(memoriesRoute, fakeReq());
    assert.equal(res.statusCode, 200);
    const note = (json.notes || []).find((n) => n.id === 'flow-demo');
    assert.ok(note, '没有返回新写的笔记');
    assert.equal(note.created, '2026-11-16T10:00:00.000Z');
    assert.deepEqual(note.tags, ['alpha', 'beta']);
    assert.equal(note.sensitive, true);
    assert.equal(note.deleted, false);
  });

  const reviewRoute = routes.find((r) => r.path.endsWith('/review'));
  const aliasesRoute = routes.find((r) => r.path.endsWith('/aliases'));

  await s.test('GET review 列出 front-matter 标记的待复核笔记', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = join(home.dir, 'memory', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'review-demo.md'),
      '---\nid: review-demo\ntitle: 复核样例\ncreated: 2026-11-16T10:00:00.000Z\nupdated: 2026-11-17T10:00:00.000Z\nsensitive: true\nsensitiveReason: 历史标记（请复核）\n---\n\nBODY_SECRET_SHOULD_NOT_LEAK\n',
      'utf8');
    writeFileSync(join(home.dir, 'memory', 'index.json'), JSON.stringify({
      version: 1,
      notes: [{ id: 'review-demo', title: '复核样例', scope: '', created: '2026-11-16T10:00:00.000Z', updated: '2026-11-17T10:00:00.000Z' }],
    }), 'utf8');
    const { res, json } = await hit(reviewRoute, fakeReq());
    assert.equal(res.statusCode, 200);
    const item = (json.sensitive || []).find((x) => x.id === 'review-demo');
    assert.ok(item, '没有列出只改 front-matter 的敏感笔记');
    assert.equal(item.kind, 'note');
    assert.equal(item.reason, '历史标记（请复核）');
    assert.equal(item.scopeLabel, '历史笔记');
    assert.ok(!res.body.includes('BODY_SECRET_SHOULD_NOT_LEAK'), '复核队列带出了正文');
  });

  await s.test('POST review 确认后从队列消失，不取消敏感标记', async () => {
    // 写令牌由模块加载时签发；这里先走一次 GET state，和浏览器实际拿 token 的路径一致。
    const probe = await hit(routes.find((r) => r.path.endsWith('/state')), fakeReq());
    writeToken = probe.json.token;
    const { res, json } = await hit(reviewRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'confirm-sensitive', id: 'review-demo', kind: 'note' }),
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(json.confirmed, 1);
    const after = await hit(reviewRoute, fakeReq());
    assert.equal((after.json.sensitive || []).filter((x) => x.id === 'review-demo').length, 0);
    const note = readFileSync(join(home.dir, 'memory', 'notes', 'review-demo.md'), 'utf8');
    assert.ok(note.includes('sensitive: true'), '确认复核改掉了敏感标记');
  });

  await s.test('别名表能增删，文件落在 memory/ALIASES.json', async () => {
    const empty = await hit(aliasesRoute, fakeReq());
    assert.equal(empty.res.statusCode, 200);
    assert.deepEqual(empty.json.groups, []);
    const added = await hit(aliasesRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', canonical: '电压', aliases: ['电位差', '电压值'] }),
    }));
    assert.equal(added.res.statusCode, 200);
    assert.equal(added.json.groups.length, 1);
    assert.equal(added.json.groups[0].canonical, '电压');
    assert.deepEqual(added.json.groups[0].aliases, ['电位差', '电压值']);
    assert.ok(readFileSync(join(home.dir, 'memory', 'ALIASES.json'), 'utf8').includes('电位差'));
    const removed = await hit(aliasesRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'remove', canonical: '电压' }),
    }));
    assert.equal(removed.res.statusCode, 200);
    assert.deepEqual(removed.json.groups, []);
  });

  await s.test('冲突候选跨项目扫描，只给 id 与原因', () => {
    const nodes = [
      { id: 'a1', kind: 'constraint', terms: ['电压', '220'], claim: '电压 220', valid_to: null, state: 'active' },
      { id: 'b2', kind: 'constraint', terms: ['电压', '220'], claim: '电压 110', valid_to: null, state: 'active' },
    ];
    const fakeStore = {
      db: { prepare() { return { all() { return [{ scope: 'project:abcdef12' }] } } } },
      activeNodes() { return nodes },
    };
    const list = conflictCandidates(fakeStore);
    assert.equal(list.length, 1);
    assert.equal(list[0].reason, '数值不同');
    assert.equal(list[0].scopeLabel, '项目 abcdef');
    assert.ok(!('claim' in list[0]), '冲突候选带出了正文');
  });

  const stateRoute = routes.find((r) => r.path.endsWith('/state'));
  const uiRoute = routes.find((r) => r.path.endsWith('/ui'));
  const pendingRoute = routes.find((r) => r.path.endsWith('/pending'));

  await s.test('缺自定义请求头一律 403', async () => {
    const { res } = await hit(stateRoute, fakeReq({ headers: { 'x-dsh-soul-memory': '' } }));
    assert.equal(res.statusCode, 403);
  });

  await s.test('跨源 Origin 被拒绝', async () => {
    const { res } = await hit(stateRoute, fakeReq({ headers: { origin: 'https://evil.example' } }));
    assert.equal(res.statusCode, 403);
  });

  await s.test('非回环 Host 被拒绝（DNS rebinding）', async () => {
    const { res } = await hit(stateRoute, fakeReq({ headers: { host: 'evil.example' } }));
    assert.equal(res.statusCode, 403);
  });

  await s.test('GET state 返回完整结构', async () => {
    const { res, json } = await hit(stateRoute, fakeReq());
    assert.equal(res.statusCode, 200);
    for (const key of ['ui', 'limits', 'pending', 'rules', 'persona', 'presets', 'tiers', 'health', 'dreaming', 'rulesList']) {
      assert.ok(key in json, '缺少字段：' + key);
    }
    assert.equal(json.ui.displayMode, 'inline');
    assert.ok(Array.isArray(json.pending));
    assert.ok(Array.isArray(json.presets) && json.presets.length > 0);
    assert.equal(json.tiers.minAgeDays, 90);
    assert.equal(res.headers['cache-control'], 'no-store');
    // 页面用它签写操作；本机其他脚本拿不到。
    assert.equal(typeof json.token, 'string');
    assert.ok(json.token.length >= 16);
    writeToken = json.token;
  });

  await s.test('十个写接口缺令牌一律 403', async () => {
    const saved = writeToken;
    writeToken = '';
    try {
      for (const name of ['/ui', '/pending', '/tier', '/rules', '/dreaming', '/backup', '/notes', '/session', '/review', '/aliases']) {
        const route = routes.find((r) => r.path.endsWith(name));
        assert.ok(route, '缺少路由：' + name);
        const { res } = await hit(route, fakeReq({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'list' }),
        }));
        assert.equal(res.statusCode, 403, name + ' 没令牌也放行了');
      }
    } finally {
      writeToken = saved;
    }
  });

  await s.test('POST ui 改形态并落盘', async () => {
    const { res, json } = await hit(uiRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayMode: 'overlay', nickname: '大王' }),
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(json.ui.displayMode, 'overlay');
    assert.equal(json.ui.nickname, '大王');
    assert.equal(readUiSettings().displayMode, 'overlay');
  });

  await s.test('POST ui 拒收未知字段', async () => {
    const { res } = await hit(uiRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dispalyMode: 'sidebar' }),
    }));
    assert.equal(res.statusCode, 400);
  });

  await s.test('POST ui 要求 application/json', async () => {
    const { res } = await hit(uiRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ nickname: 'x' }),
    }));
    assert.equal(res.statusCode, 415);
  });

  await s.test('POST pending 校验 action 与 ids', async () => {
    const bad = await hit(pendingRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    }));
    assert.equal(bad.res.statusCode, 400);
    const bad2 = await hit(pendingRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'merge', ids: ['a'] }),
    }));
    assert.equal(bad2.res.statusCode, 400);
  });

  await s.test('POST pending 批准不存在的 id 返回 400', async () => {
    const { res, json } = await hit(pendingRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve', ids: ['nope1234'] }),
    }));
    assert.equal(res.statusCode, 400);
    assert.ok(json && typeof json.error === 'string');
  });

  const backupRoute = routes.find((r) => r.path.endsWith('/backup'));

  await s.test('M-4 backup 导入不存在文件：400 且不回显本机路径', async () => {
    const { res } = await hit(backupRoute, fakeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'import', file: 'no-such-bundle-xyz.json', apply: true }),
    }));
    assert.equal(res.statusCode, 400);
    assert.doesNotMatch(res.body, /ENOENT|no-such-bundle-xyz|[A-Za-z]:[\\/]/);
    assert.ok(!res.body.includes(home.dir), '响应里带出了 DSH_HOME：' + res.body);
  });

  await s.test('M-5 写令牌文件只有本用户可读（POSIX）', async () => {
    if (process.platform === 'win32') { s.skip('写令牌 0600：Windows 不看 POSIX 权限位'); return; }
    loadWriteToken();
    const mode = statSync(join(home.dir, 'memory', '.ui-token')).mode & 0o777;
    assert.equal(mode, 0o600, '令牌文件权限应为 0600，实际 ' + mode.toString(8));
  });

  await s.test('守卫只在 web-guard.js 定义一次，两个路由文件都引用它', async () => {
    const shared = readFileSync(join(root, 'src/memory/web-guard.js'), 'utf8');
    for (const name of ['export function guard', 'export function requireToken', 'export function isLoopbackHost', 'export const WRITE_TOKEN']) {
      assert.ok(shared.includes(name), 'web-guard.js 缺少：' + name);
    }
    for (const file of ['src/ui-routes.js', 'src/core-memory.js']) {
      const code = readFileSync(join(root, file), 'utf8');
      assert.ok(code.includes("'./memory/web-guard.js'"), file + ' 没有引用共享守卫');
      assert.doesNotMatch(code, /function\s+(?:guard|isLoopbackHost|requireToken)\s*\(/, file + ' 又定义了一份守卫');
      assert.doesNotMatch(code, /const WRITE_TOKEN/, file + ' 又定义了一份令牌');
    }
  });
  await s.test('GET 只读接口拒绝 POST', async () => {
    const { res } = await hit(stateRoute, fakeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    assert.equal(res.statusCode, 405);
  });

  await s.test('出错收尾能抓住 await 之后的异步异常（不是只抓同步 throw）', async () => {
    // 回归点：同步 try/catch 包 async 函数时，await 后的 throw 变成 rejected promise 会逃逸，
    // 页面拿不到 500。这里直接喂一个异步失败的业务函数，确认收尾真的兜住。
    const res = fakeRes();
    await withRouteError(res, '测试标签', async () => {
      await Promise.resolve();
      throw new Error('模拟 await 之后失败');
    });
    assert.equal(res.statusCode, 500, '异步异常没有转成 500');
    assert.equal(JSON.parse(res.body).error, '服务器内部错误，详情见宿主日志');
  });

  await s.test('token 检查在方法检查前：过了 guard 的无令牌 GET 得到 403 而非 405', async () => {
    // 既有安全语义：ui 是 guard → requireToken → method，未授权请求不该从 405 推断出"这里只收 POST"。
    // 必须带 content-type 让请求先过 guard（否则 guard 阶段就返回 415，测不到 token 顺序）。
    const saved = writeToken;
    writeToken = '';
    try {
      const ui = routes.find((r) => r.path.endsWith('/ui'));
      const { res } = await hit(ui, fakeReq({ method: 'GET', headers: { 'content-type': 'application/json' } }));
      assert.equal(res.statusCode, 403, '无令牌 GET 应为 403（不泄露方法信息）');
    } finally {
      writeToken = saved;
    }
  });

  await s.test('client.js 语法可解析', () => {
    const code = readFileSync(join(root, 'client.js'), 'utf8');
    // 浏览器模块，不执行；只要能过解析就说明没有语法错误。
    new Function(code);
    assert.ok(code.includes("__ModuleLoader__.load"));
    assert.ok(code.includes("'settings.section'"));
    assert.ok(code.includes("'conversation.composer.dock'"));
    assert.ok(code.includes("'shell.overlay'"));
  });
} finally {
  s.finish();
  await home.cleanup();
}
