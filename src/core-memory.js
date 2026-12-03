// dsh-soul-memory — 核心记忆层
// 移植自 dsh-core-memory 1.0.1（MIT），并入 dsh-soul 底座后统一为一个插件。
//
// 布局（<dshHome>/memory/，默认 ~/.dsh/memory），与原插件完全一致，旧数据可直接复用：
//   MEMORY.md   核心记忆：每个会话系统提示常驻注入（同步读、永远新鲜）
//   notes/      归档记忆：一条一文件，front-matter（id/title/tags/created/updated）
//   index.json  派生的元数据缓存（权威是 notes/ 正文；只改索引会被对账覆盖，损坏时可从 notes/ 重建）
//   PERSONA.md  回复风格
//
// 相对原版的三处增强（v0.1）：
//   1. memory_write 写入前做标题/正文近似度检查，疑似重复时先返回候选并要求 force=true；
//   2. memory_search 的相关度加入时间衰减项（越新越靠前，但不压过关键词命中）；
//   3. memory_brief 一次返回核心记忆、归档、风格与会话图谱的体检数据；
//      memory_search 在关键词无命中或命中不足时，可回落到会话图谱检索（由 index.js 注入）。
import { readFile, mkdir, readdir, rm, stat, writeFile, utimes } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { atomicWrite, createQueue, latestSnapshot, memoryPath, safeJson, sliceSafe, snapshotMemory, withFileLock } from './memory/util.js';
import { checkGuard, isSensitive } from './memory/guard.js';
import { stripPrivate } from './memory/private.js';
import { detectPii } from './memory/pii.js';
import { projectName, projectScope, redact } from './util.js';
import { guard, requireToken } from './memory/web-guard.js';
import { exportBundle, importBundle, listBackups, readBundle } from './backup.js';
import { readTurns } from './turnlog.js';
import { BAND_LABELS, scoreText } from './weighting.js';
import { TOPIC_LABELS, TOPICS, normalizeTopic, topicOf } from './topics.js';
import {
  buildPersonaText,
  listPresets,
  readPersona,
  renderPersonaFile,
  normalizePersonaInput,
  personaPath,
  MAX_CUSTOM_TEXT,
  PRESETS,
} from './persona.js';
import { abandonQuestion, closeQuestion, listQuestions, openQuestion, questionLine, touchQuestion } from './questions.js';
import { checklistSummary, initChecklist, setChecklistItem } from './checklists.js';
import { EVIDENCE_PRIORITIES, evidenceBrief, evidenceLines, normalizeEvidenceList } from './evidence.js';
import { noteIsSensitive } from './note-sensitivity.js';
import { confirmReview, reviewedIds } from './sensitive-review.js';
import { addAlias, expandAliases, readAliases, removeAlias } from './memory/aliases.js';
import { registerCodingRules } from './coding.js';
import { readUiSettings, uiSettingsPath } from './ui-settings.js';
import { MODE_LABELS, SESSION_MODES, modeOf, setMode } from './session-modes.js';
import { lessonsPath, registerLessons } from './lessons.js';
import { registerReview } from './review.js';
import { registerCodeGraph } from './codegraph.js';
import { biliStatus, searchBili } from './memory/bili.js'
import { DREAMING_DEFAULTS, buildCleanupRequest, chunkItems, dreamCandidates, parseCleanupVerdicts, pickDigests, readDreamingState, withDreamingRunLock, writeDreamingState } from './dreaming.js';
import { withNotes } from './tool-notes.js';
import { collectionCandidates, tierCounts, tierOf, tierSummary, TIERS, TIER_LABELS } from './tiering.js';

// 当前会话的事件序号提供者：index.js 启动时注入（读 MemoryBuffer 的最新 seq）。
// 抽出来是为了让 writeNote 不依赖 index.js，测试也能直接喂一个假的。
let sessionSeqOf = () => null;
export function setSessionSeqProvider(fn) {
  sessionSeqOf = typeof fn === 'function' ? fn : () => null;
}

// 闲时整理（dreaming）：候选节点由 index.js 从会话图谱注入（只读）；测试可直接喂假数据。
// 抽成 provider 是为了让 dreaming 模块不反向依赖 index.js。
let dreamingNodesOf = () => [];
let dreamingCfg = { ...DREAMING_DEFAULTS };
export function setDreamNodeProvider(fn) {
  dreamingNodesOf = typeof fn === 'function' ? fn : () => [];
}

// AI 清理用的生成器与退休执行器：由 index.js 注入，测试也能直接喂假的。
// 两者都为 null 时 dreaming 仍可出 digest，但绝不做任何删除。
let dreamGenerate = null;
export function setDreamGenerator(fn) {
  dreamGenerate = typeof fn === 'function' ? fn : null;
}
let dreamRetire = null;
export function setDreamRetireProvider(fn) {
  dreamRetire = typeof fn === 'function' ? fn : null;
}
// 恢复器：把误 retire 的节点改回 active（retire 的对称操作，供 memory_dreaming action=restore 使用）。
let dreamRestore = null;
export function setDreamRestoreProvider(fn) {
  dreamRestore = typeof fn === 'function' ? fn : null;
}
let dreamListRetired = null;
export function setDreamRetiredListProvider(fn) {
  dreamListRetired = typeof fn === 'function' ? fn : null;
}

const corePath = () => memoryPath('MEMORY.md');
const notesDir = () => memoryPath('notes');
const indexPath = () => memoryPath('index.json');

// 核心记忆的唯一预算：注入截断、写入告警、体检提示、模板提示都用它，
// 避免「已截断却还说不超限」这类文档与实现不一致。
const CORE_BUDGET = 3000;

const TEMPLATE = [
  '# DSH 核心记忆',
  '',
  '> 由 dsh-soul-memory 插件维护，并注入每个会话的系统提示。保持精炼（建议 ' + CORE_BUDGET + ' 字内）。',
  '> 可用 memory_core 工具增删改，也可手工编辑（插件每次组装时同步读取，立即可见）。',
  '',
  '## 用户',
  '- （长期有效的用户画像与偏好，用 memory_core append 追加）',
  '',
  '## 环境',
  '- （机器、部署、常用路径等长期事实）',
  '',
  '## 项目',
  '- （进行中的项目、关键决策与约定）',
  '',
].join('\n');

// ---------- 纯函数 ----------
function noteSort(a, b) { return (b.created || '').localeCompare(a.created || '') }

function parseNoteFile(text) {
  const out = { meta: {}, body: text };
  if (typeof text === 'string' && text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end >= 0) {
      const fm = text.slice(3, end);
      out.body = text.slice(end + 4).replace(/^\n+/, '');
      for (const line of fm.split('\n')) {
        const at = line.indexOf(':');
        if (at > 0) out.meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
      if (typeof out.meta.sources === 'string') {
        try { out.meta.sources = JSON.parse(out.meta.sources); }
        catch { delete out.meta.sources; }
      }
      if (typeof out.meta.seq === 'string' && /^\d+$/.test(out.meta.seq)) out.meta.seq = Number(out.meta.seq);
      if (typeof out.meta.evidence === 'string') {
        try {
          const items = JSON.parse(out.meta.evidence);
          if (Array.isArray(items)) out.meta.evidence = items;
          else delete out.meta.evidence;
        } catch { delete out.meta.evidence; }
      }
    }
  }
  return out;
}

// 只把这些标题当成真正的分节。分节正文里手写的二级标题（如 `## 端口`）不再切出新节——
// 以前任意 `## ` 都切，replace/remove 只改到前半段，后半段变成孤立分节，结构就坏了。
const CORE_SECTION_NAMES = new Set(['用户', '环境', '项目', '偏好', '背景', '约定', '决策', '待办', '其他']);
function isCoreSectionTitle(title) {
  return CORE_SECTION_NAMES.has(String(title ?? '').trim());
}

function parseCoreSections(text) {
  const lines = String(text).split('\n');
  const header = [];
  const sections = [];
  let current = null;
  let body = [];
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m && isCoreSectionTitle(m[1])) {
      if (current !== null) sections.push({ title: current, body: body.join('\n') });
      current = m[1].trim();
      body = [];
    } else if (current !== null) {
      body.push(line);
    } else {
      header.push(line);
    }
  }
  if (current !== null) sections.push({ title: current, body: body.join('\n') });
  return { header: header.join('\n'), sections };
}

function renderCore(parsed) {
  let text = parsed.header;
  for (const s of parsed.sections) {
    const body = s.body.replace(/^\n+/, '').replace(/\n+\s*$/, '');
    text += '\n## ' + s.title + '\n' + (body ? body + '\n' : '');
  }
  return text;
}

function makeId(title, existing) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  const slug = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  // 随机后缀：并发写入（或同一秒内两条记忆）不会抢同一个文件名，
  // 索引里也不会出现「先写后覆盖」的静默丢条目。
  const rand = randomUUID().replace(/-/g, '').slice(0, 6);
  const base = stamp + (slug ? '-' + slug : '') + '-' + rand;
  const taken = new Set(existing.map((n) => n.id));
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) { candidate = base + '-' + n; n++; }
  return candidate;
}

function noteFileText(meta, content) {
  return '---\n' +
    'id: ' + meta.id + '\n' +
    'title: ' + meta.title + '\n' +
    'tags: ' + ((meta.tags || []).join(', ')) + '\n' +
    (meta.topic && meta.topic !== 'other' ? 'topic: ' + meta.topic + '\n' : '') +
    'created: ' + meta.created + '\n' +
    'updated: ' + meta.updated + '\n' +
    (meta.session ? 'session: ' + meta.session + '\n' : '') +
    (Number.isInteger(meta.seq) ? 'seq: ' + meta.seq + '\n' : '') +
    (meta.supersededBy ? 'supersededBy: ' + meta.supersededBy + '\n' : '') +
    (meta.sensitive ? 'sensitive: true\n' : '') +
    (meta.sensitive && meta.sensitiveReason ? 'sensitiveReason: ' + meta.sensitiveReason + '\n' : '') +
    (meta.scope ? 'scope: ' + meta.scope + '\n' : '') +
    (Array.isArray(meta.evidence) && meta.evidence.length ? 'evidence: ' + JSON.stringify(meta.evidence) + '\n' : '') +
    (meta.sources ? 'sources: ' + JSON.stringify(meta.sources) + '\n' : '') +
    '---\n\n' + content + '\n';
}

function tokensOf(text) {
  const out = [];
  for (const chunk of String(text || '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/)) {
    if (!chunk) continue;
    if (/^[a-z0-9]+$/.test(chunk)) {
      if (chunk.length >= 2 || /\d/.test(chunk)) out.push(chunk);
      continue;
    }
    // 中文没有空格：整段连续中文若只当一个 token，任何改写都无法命中。
    // 因此同时收录整段与相邻二字组合（bigram），让「近重复」在中文里也能被识别。
    if (chunk.length >= 2) out.push(chunk);
    for (let i = 0; i + 2 <= chunk.length; i++) out.push(chunk.slice(i, i + 2));
  }
  return out;
}

/** 近重复判定：标题与正文前 120 个 token 的 Jaccard 相似度。返回 0..1。 */
function similarity(aTitle, aBody, bTitle, bBody) {
  const a = new Set([...tokensOf(aTitle), ...tokensOf(aBody).slice(0, 120)]);
  const b = new Set([...tokensOf(bTitle), ...tokensOf(bBody).slice(0, 120)]);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  const union = a.size + b.size - shared;
  // 用 Jaccard 而非 shared/min：短文本里 min 做分母会把「只差一个词」的条目判成重复。
  return union > 0 ? shared / union : 0;
}

function scoreNote(note, query, bodyText, now = Date.now()) {
  const q = String(query || '').toLowerCase();
  // 与相似度判定共用同一套分词（中文 bigram），否则「近重复能识别、检索却搜不到」。
  const tokens = [...new Set(tokensOf(q))];
  const title = (note.title || '').toLowerCase();
  const tagStr = (note.tags || []).join(' ').toLowerCase();
  const body = (bodyText || '').toLowerCase();
  let score = 0;
  for (const t of tokens) {
    if (title.indexOf(t) >= 0) score += 3;
    if (tagStr.indexOf(t) >= 0) score += 3;
    let hits = 0;
    let at = 0;
    while (hits < 50) {
      const i = body.indexOf(t, at);
      if (i < 0) break;
      score += 1;
      hits++;
      at = i + t.length;
    }
  }
  if (tokens.length > 1 && body.indexOf(q) >= 0) score += 2;
  if (score > 0) {
    // 时间衰减：新记忆最多 +25%，旧记忆不扣分（关键词命中仍是主信号）。
    const when = Date.parse(note.updated || note.created || '');
    if (Number.isFinite(when)) {
      const days = Math.max(0, (now - when) / 86400000);
      score *= 1 + 0.25 * Math.exp(-days / 45);
    }
  }
  return score;
}

function makeSnippet(bodyText, query) {
  const flat = String(bodyText).replace(/\s+/g, ' ').trim();
  const lower = flat.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  let at = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return flat.slice(0, 120) + (flat.length > 120 ? '…' : '');
  const start = Math.max(0, at - 40);
  const end = Math.min(flat.length, at + 120);
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

// prompt 组装对 {{variable}} 严格插值——注入前把字面 {{ 拆开，避免撞变量语法
function sanitize(text) { return String(text).split('{{').join('{ {') }

// ---------- fs 辅助 ----------
// 读取失败 ≠ 文件不存在：非 ENOENT 的错误必须往上抛。
// 以前一律返回 null，bootstrap 见状就写模板，读权限/占用类错误会把用户的常驻记忆整体覆盖。
function readFileSyncOrNull(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

/** 展示/体检用：任何读取错误都返回 null，不让一次读失败把整个工具打挂。 */
function readFileLoose(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

/** 写索引：跨进程用 index.json.lock 串行化，锁超时视为崩溃残留并清理。 */
const INDEX_LOCK_STALE_MS = 30000;
// 等待必须大于过期阈值：锁持有者只是慢（大库查重），不是死了。
const INDEX_LOCK_WAIT_MS = 35000;
let indexLockDepth = 0;

async function withIndexLock(job) {
  const lock = indexPath() + '.lock';
  await mkdir(dirname(lock), { recursive: true });
  const token = process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  const started = Date.now();
  for (;;) {
    try {
      // wx：已存在就失败，天然互斥，不需要额外判断。
      await writeFile(lock, token, { flag: 'wx' });
      break;
    } catch (e) {
      if (e && e.code !== 'EEXIST') throw e;
      // 超时判断放在所有分支之前：stat 本身持续失败（EPERM/EBUSY）时也必须退出，不能空转。
      const staleMs = Number(process.env.DSH_X_MEMORY_LOCK_STALE_MS) || INDEX_LOCK_STALE_MS;
      // 等待必须严格大于过期：否则本进程先判别人过期、别人也判本进程过期，两个写者会互相拆锁。
      // 显式配置的等待时间优先（测试与快速失败场景需要短等待）；
      // 默认值必须大于过期阈值，否则两个进程会同时判对方过期并互相拆锁。
      const waitEnv = Number(process.env.DSH_X_MEMORY_LOCK_WAIT_MS);
      const waitMs = waitEnv || Math.max(INDEX_LOCK_WAIT_MS, Math.ceil(staleMs * 1.2));
      if (Date.now() - started > waitMs) throw new Error('索引写入被占用（index.json.lock 超过 ' + (waitMs / 1000) + ' 秒未释放）');
      try {
        // stat 与 rm 之间持有者可能换人：读内容、stat、再读内容，
        // 内容与 mtime 都没变才敢删，否则会把别人新建的有效锁删掉。
        const before = await readFile(lock, 'utf8').catch(() => null);
        const st = await stat(lock);
        if (before !== null && Date.now() - st.mtimeMs > staleMs) {
          const again = await readFile(lock, 'utf8').catch(() => null);
          const st2 = await stat(lock);
          if (again === before && st2.mtimeMs === st.mtimeMs) await rm(lock, { force: true });
        }
      } catch { /* 锁刚好被持有者删掉，睡一下再试 */ }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  // 心跳：慢查询/大库重建超过 STALE 时，避免被其他进程当成死锁清掉。
  const beatStale = Number(process.env.DSH_X_MEMORY_LOCK_STALE_MS) || INDEX_LOCK_STALE_MS;
  const beat = setInterval(() => {
    // 只给自己持有的锁续命：锁被当成过期清掉又被别人抢到时，替对方刷新 mtime 会掩盖真实死锁。
    readFile(lock, 'utf8')
      .then((held) => {
        if (held !== token) return undefined;
        const now = new Date();
        return utimes(lock, now, now);
      })
      .catch(() => {});
  }, Math.max(200, Math.floor(beatStale / 4)));
  beat.unref?.();
  try {
    indexLockDepth += 1;
    return await job();
  } finally {
    indexLockDepth -= 1;
    clearInterval(beat);
    try {
      const held = await readFile(lock, 'utf8');
      if (held === token) await rm(lock, { force: true });
    } catch { /* 锁已不在 */ }
  }
}

async function persistIndex(notes) {
  await withIndexLock(() => atomicWrite(indexPath(), JSON.stringify({ version: 1, notes }, null, 2)));
}

/**
 * 锁内读-改-写：loadIndex 必须在锁内执行。锁外读取再锁内写，两个进程会各自拿着旧索引，
 * 后写者覆盖前者的新增，甚至把已删条目写回来。
 * job(notes) 返回 { notes, value } 或 { value }（不改索引时省略 notes）。
 */
async function withLockedIndex(job) {
  return withIndexLock(async () => {
    const notes = await loadIndex();
    const result = await job(notes);
    if (result && result.notes) {
      await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: result.notes }, null, 2));
    }
    return result ? result.value : undefined;
  });
}

async function rebuildIndex({ persist = true } = {}) {
  // 读目录与写索引必须同锁：否则扫描窗口内并发新增的条目不进索引，
  // 已删除的条目会被这份旧结果写回。锁内重建不再二次加锁。
  if (indexLockDepth > 0) return rebuildIndexLocked({ persist: false });
  return withIndexLock(() => rebuildIndexLocked({ persist }));
}

async function rebuildIndexLocked({ persist = true } = {}) {
  bodyCache.clear();
  const out = [];
  let entries = [];
  const dir = notesDir();
  try { entries = await readdir(dir); } catch { entries = []; }
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    try {
      const text = await readFile(join(dir, name), 'utf8');
      const parsed = parseNoteFile(text);
      if (parsed.meta.deleted === 'true') continue; // 墓碑文件不复活
      const id = name.slice(0, -3);
      out.push({
        id,
        title: parsed.meta.title || id,
        tags: (parsed.meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
        created: parsed.meta.created || '',
        updated: parsed.meta.updated || parsed.meta.created || '',
        size: text.length,
        ...(parsed.meta.supersededBy ? { supersededBy: parsed.meta.supersededBy } : {}),
        ...(parsed.meta.sensitive === 'true' ? { sensitive: true } : {}),
        ...(parsed.meta.sensitive === 'true' && parsed.meta.sensitiveReason ? { sensitiveReason: parsed.meta.sensitiveReason } : {}),
        ...(parsed.meta.scope ? { scope: parsed.meta.scope } : {}),
        ...(Array.isArray(parsed.meta.evidence) && parsed.meta.evidence.length ? { evidence: parsed.meta.evidence } : {}),
      });
    } catch { /* 跳过无法解析的文件 */ }
  }
  const sorted = out.sort(noteSort);
  if (persist) {
    // 已在索引锁内：直接原子写，不能再调 persistIndex（它会二次加锁导致自锁）。
    try { await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: sorted }, null, 2)); } catch { /* 索引暂时不可写 */ }
  }
  return sorted;
}

async function loadIndex() {
  let raw = null;
  try { raw = await readFile(indexPath(), 'utf8'); } catch { raw = null; }
  if (raw !== null) {
    const parsed = safeJson(raw, null);
    if (parsed && Array.isArray(parsed.notes)) {
      return parsed.notes.filter((n) => n && typeof n.id === 'string').sort(noteSort);
    }
  }
  // 锁内重建不能再写索引：persistIndex 会再次抢同一把锁，白等一个 WAIT。
  return rebuildIndex({ persist: indexLockDepth === 0 });
}

/**
 * 启动对账：notes/ 与 index.json 谁多出来的都要收口。
 * - 文件有、索引无：补录（外部新增或上次写到一半）；
 * - 索引有、文件无：标 missing，不再当作正常条目展示，但保留 id 供人工处理。
 */
async function reconcileIndex() {
  // 读和写必须在同一把锁里：锁外读、锁内写时，两个进程会互相覆盖，
  // 把刚删掉的条目写回来、或把刚新增的条目冲掉。
  return withIndexLock(() => reconcileIndexLocked());
}

async function reconcileIndexLocked() {
  const notes = await loadIndex();
  const byId = new Map(notes.map((n) => [n.id, n]));
  const dir = notesDir();
  let files = [];
  try {
    files = await readdir(dir);
  } catch {
    // 目录读不出来（占用/权限/离线）时不能把「没读到」当成「全没了」，
    // 否则会把全部记忆标 missing 并落盘，注入与检索里整段消失。
    return notes;
  }
  const fileIds = new Set();
  let changed = false;
  for (const name of files) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -3);
    let parsed = null;
    try { parsed = parseNoteFile(await readFile(join(dir, name), 'utf8')); } catch (e) {
      // 只有 ENOENT 才算文件真的没了，交给下面的缺失判断；
      // 其他读错误（占用、权限、杀软锁）说明文件还在，标 missing 会让内容从检索里消失。
      if (!e || e.code !== 'ENOENT') fileIds.add(id);
      continue;
    }
    if (parsed.meta.deleted === 'true') {
      // 墓碑：若索引里还留着（上次删除在写索引前中断），这里补完删除。
      if (byId.has(id)) { byId.delete(id); changed = true; }
      continue;
    }
    fileIds.add(id);
    if (byId.has(id)) {
      // 文件是权威：标题/标签/取代/敏感标记在文件里改了，索引必须跟着改，
      // 否则 memory_read 看到新的、search 与注入长期看到旧的，重启也不纠正。
      const prev = byId.get(id)
      const next = {
        ...prev,
        title: parsed.meta.title || id,
        tags: (parsed.meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
        created: parsed.meta.created || '',
        updated: parsed.meta.updated || parsed.meta.created || '',
        size: parsed.meta.size ? Number(parsed.meta.size) : 0,
      }
      delete next.supersededBy
      if (parsed.meta.supersededBy) next.supersededBy = parsed.meta.supersededBy
      delete next.sensitive
      delete next.sensitiveReason
      if (parsed.meta.sensitive === 'true') {
        next.sensitive = true
        if (parsed.meta.sensitiveReason) next.sensitiveReason = parsed.meta.sensitiveReason
      }
      delete next.missing
      delete next.scope
      delete next.evidence
      if (parsed.meta.scope) next.scope = parsed.meta.scope
      if (Array.isArray(parsed.meta.evidence) && parsed.meta.evidence.length) next.evidence = parsed.meta.evidence
      const same = ['title', 'created', 'updated', 'size', 'supersededBy', 'sensitive', 'sensitiveReason', 'missing', 'scope', 'evidence']
        .every((key) => JSON.stringify(prev[key]) === JSON.stringify(next[key]))
        && JSON.stringify(prev.tags || []) === JSON.stringify(next.tags || [])
      if (!same) { byId.set(id, next); changed = true }
      continue
    }
    byId.set(id, {
      id,
      title: parsed.meta.title || id,
      tags: (parsed.meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
      created: parsed.meta.created || '',
      updated: parsed.meta.updated || parsed.meta.created || '',
      size: parsed.meta.size ? Number(parsed.meta.size) : 0,
      ...(parsed.meta.supersededBy ? { supersededBy: parsed.meta.supersededBy } : {}),
      ...(parsed.meta.sensitive === 'true' ? { sensitive: true } : {}),
      ...(parsed.meta.sensitive === 'true' && parsed.meta.sensitiveReason ? { sensitiveReason: parsed.meta.sensitiveReason } : {}),
    });
    changed = true;
  }
  for (const note of [...byId.values()]) {
    const missing = !fileIds.has(note.id);
    if (Boolean(note.missing) === missing) continue;
    const next = { ...note };
    delete next.missing;
    if (missing) next.missing = true;
    byId.set(note.id, next);
    changed = true;
  }
  const merged = [...byId.values()].sort(noteSort);
  if (changed) {
    bodyCache.clear();
    try {
      // 已经在索引锁内：直接写索引，不能再调 persistIndex（它会二次抢同一把锁，导致自锁超时）。
      await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: merged }, null, 2));
    } catch { /* 对账写失败不影响读取 */ }
  }
  return merged;
}

// 写串行化：同进程多 agent 并发写也按序落盘
const enqueue = createQueue();

function errText(e) { return '操作失败：' + (e && e.message ? e.message : String(e)); }

/** 失败结果统一带机器可读后缀，便于调用方按 code 分支而不是匹配中文。 */
function failMessage(code, message) { return message + '\n[err:' + code + ']'; }

// 核心记忆满预算的拒绝与轮内熔断，语义对齐 hermes-agent 的 MemoryStore：
// 写入超限不落盘；同一轮连续失败超过 3 次就停手，避免把整轮预算耗在记忆侧。
const CORE_OVERFLOW_MAX_FAILURES = 3;
const coreOverflowFailures = new Map(); // session id -> 连续失败次数
export function resetCoreOverflowFailures(sessionId) {
  const key = String(sessionId ?? '').trim();
  if (key) coreOverflowFailures.delete(key);
}
function coreBudgetFailure(sessionId, message) {
  const key = String(sessionId ?? '').trim();
  if (!key) return failMessage('E_CORE_FULL', message);
  const count = (coreOverflowFailures.get(key) || 0) + 1;
  if (count <= CORE_OVERFLOW_MAX_FAILURES) {
    coreOverflowFailures.set(key, count);
    return failMessage('E_CORE_FULL', message);
  }
  // 保留计数：本轮后续调用继续返回停止重试。
  return failMessage('E_CORE_FULL', '核心记忆连续 ' + count + ' 次写入超出预算，本轮停止重试：核心记忆没有改动。先回答用户，下一轮再精简；全文仍在 ' + corePath() + '。');
}

/** 按长度截断；若截断点落在未闭合的代码围栏内，补一个关闭围栏，而不是删内容。 */
function truncateWithFences(text, max) {
  if (text.length <= max) return text;
  const cut = sliceSafe(text, max);
  const marker = openFenceMarker(cut);
  if (!marker) return cut;
  // 先给闭合围栏留位置再切：原来先切满 max 再补围栏，结果会超过调用方给的上限。
  const tail = (cut.endsWith('\n') ? '' : '\n') + marker + '\n';
  const room = max - tail.length;
  if (room <= 0) return cut;
  return sliceSafe(cut, room) + tail;
}

/** 返回尚未闭合的围栏标记；支持 ``` 与 ~~~、缩进 ≤3、关闭需长度 ≥ 开启。 */
function openFenceMarker(text) {
  let open = null;
  for (const line of text.split('\n')) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const run = m[1];
    if (!open) { open = { ch: run[0], len: run.length }; continue; }
    if (run[0] === open.ch && run.length >= open.len && m[2].trim() === '') open = null;
  }
  return open ? open.ch.repeat(open.len) : null;
}

/** 读取并限制请求体大小（防误用），返回 UTF-8 文本。 */
/**
 * 读取请求体。超限时不 destroy 连接（那会让客户端只看到连接重置），
 * 而是排空剩余数据后返回 { tooLarge: true }，由调用方回 413。
 */
function readBody(req, limit = 16384) {
  return new Promise((resolve) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    const finish = () => resolve({ tooLarge, body: tooLarge ? '' : Buffer.concat(chunks).toString('utf8') });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        if (!tooLarge) {
          tooLarge = true;
          chunks.length = 0;
          try { req.resume(); } catch { /* 忽略 */ }
        }
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', finish);
    req.on('error', finish);
    req.on('close', finish);
  });
}

// ---------- 召回节（同步读，每次模型组装永远新鲜） ----------
// 节文本缓存：模型每次组装都会调用，但底层文件通常隔很久才变；
// 用 core/index/persona/soul-ui 四个文件的 mtime+size 作键，任何一处改动（含设置页写盘）都会重建。
let sectionCache = null; // { key, text }

function fileStamp(file) {
  try { const st = statSync(file); return st.mtimeMs + ':' + st.size; } catch { return '-'; }
}

function buildSectionText() {
  const key = fileStamp(corePath()) + '|' + fileStamp(indexPath()) + '|' + fileStamp(personaPath()) + '|' + fileStamp(uiSettingsPath());
  if (sectionCache && sectionCache.key === key) return sectionCache.text;
  const text = renderSectionText();
  sectionCache = { key, text };
  return text;
}

function renderSectionText() {
  try {
    let core = '';
    const coreRaw = readFileLoose(corePath());
    if (coreRaw !== null) core = coreRaw.trim();
    let coreNote = '';
    if (core.length > CORE_BUDGET) {
      const cut = core.length - CORE_BUDGET;
      core = sliceSafe(core, CORE_BUDGET);
      // 截断必须自己说出来，还要给出全文位置。只写「已截断」不说丢了什么、去哪看，
      // 下一轮就会在缺一段的前提下继续推理——这是最难自己发现的一种退化。
      coreNote = '\n（核心记忆超出 ' + CORE_BUDGET + ' 字预算，尾部 ' + cut + ' 字本轮没有注入；' +
        '全文仍在 ' + corePath() + '，请用 memory_core 精简到预算内）';
    }
    const persona = buildPersonaText();
    // 称呼是界面设置的一部分（设置 → 灵魂记忆 → 称呼），但它要影响每个会话的语气。
    const nickname = readUiSettings().nickname;
    return [
      '# 跨会话记忆（dsh-soul-memory）',
      '',
      '你在本机的所有会话共享以下持久记忆。核心记忆常驻注入；归档记忆仅列索引，用 memory_search / memory_read 按需取用。',
      '会话过程记忆（约束、决策、产物、历史原文）由同一插件的 soul_recall 检索，两者互补。',
      ...(nickname ? ['', '## 称呼', '- 用户希望被称呼为「' + sanitize(nickname) + '」。'] : []),
      '',
      '## 核心记忆（MEMORY.md）',
      sanitize(core) || '（空）',
      coreNote,
      ...(persona ? ['', '## 回复风格（用户设置）', sanitize(persona)] : []),
      '',
      '## 使用政策',
      '- 当用户表达长期偏好、纠正你的做法、给出长期有效的环境/项目事实或重要决策时：立即用 memory_write（归档）或 memory_core（核心）保存，不要等用户要求。',
      '- 保存的内容必须自包含：未来会话看不到当前对话，要写清楚背景。',
      '- 不要保存：一次性细节、敏感信息（密码/凭据/token）、能从代码或文件轻易恢复的信息。',
      '- 需要回忆细节时主动 memory_search（长期事实）；需要会话过程、旧账、命令输出时用 soul_recall。',
      '- 不确定记忆库状态时用 memory_brief 一次看全（核心、归档、风格、会话图谱）。',
      '- 用户要求改变回复风格时：用 persona 工具（action=set 切预设 / action=custom 写自定义），不要写进 MEMORY.md。',
      '- 用户说「这段别记」时，可以把那段包在 <private>…</private> 里：写 memory_write / memory_core 之前会被整段摘掉，会话缓冲也不留。别自己先概括再存。',
    ].join('\n');
  } catch {
    return '（跨会话记忆：暂不可用）';
  }
}

// 「最近归档记忆」单独成节（order 936）：它每写一条笔记就变，挂在 recall 节（order 60）里
// 会把后面所有节的缓存前缀一起打断。拆出去以后，recall 只在核心记忆/风格变化时才重建。
let notesCache = null; // { key, text }

function renderNotesText() {
  try {
    const indexRaw = readFileLoose(indexPath());
    const parsed = indexRaw ? safeJson(indexRaw, null) : null;
    const notes = parsed && Array.isArray(parsed.notes)
      ? parsed.notes.filter((n) => n && typeof n.id === 'string').sort(noteSort)
      : [];
    // 标题/标签来自用户输入，注入系统提示前必须过 sanitize（防 {{ }} 模板插值注入）。
    const recent = notes.filter((n) => !n.sensitive && !n.missing).slice(0, 8).map((n) =>
      '- [' + sanitize(n.id) + '] ' + sanitize(n.title) +
      ((n.tags && n.tags.length) ? '  #' + n.tags.map((t) => sanitize(t)).join(' #') : '') +
      (n.supersededBy ? '（已被取代）' : '')
    ).join('\n');
    return ['## 最近归档记忆（新→旧，最多 8 条）', '', recent || '（暂无归档记忆）'].join('\n');
  } catch {
    return '';
  }
}

function buildNotesText() {
  const key = fileStamp(indexPath());
  if (notesCache && notesCache.key === key) return notesCache.text;
  const text = renderNotesText();
  notesCache = { key, text };
  return text;
}

// 正文缓存：搜索与查重不再每条笔记每次读盘。
// 同时缓存 front-matter：搜索要把「写入后手工标敏感」也算进去，不能只看索引。
// 失效点：文件 mtime/size 变化（外部编辑也能感知）、写入、删除、索引重建。
const bodyCache = new Map(); // id -> { body, meta, mtimeMs, size }
async function readNoteCached(id) {
  const file = join(notesDir(), id + '.md');
  let st = null;
  try { st = await stat(file); } catch { bodyCache.delete(id); return { body: '', meta: {} }; }
  const hit = bodyCache.get(id);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let body = '';
  let meta = {};
  try { const parsed = parseNoteFile(await readFile(file, 'utf8')); body = parsed.body; meta = parsed.meta; } catch { body = ''; meta = {}; }
  const entry = { body, meta, mtimeMs: st.mtimeMs, size: st.size };
  bodyCache.set(id, entry);
  return entry;
}
async function readNoteBody(id) { return (await readNoteCached(id)).body; }

// ---------- 工具实现 ----------
async function markSuperseded(target, newId) {
  const file = join(notesDir(), target.id + '.md');
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { return false; }
  const fmEnd = text.startsWith('---') ? text.indexOf('\n---', 3) : -1;
  let next;
  if (fmEnd < 0) {
    // 没有 front-matter 的旧文件：补一个最小头，正文原样保留。
    next = `---\nid: ${target.id}\nupdated: ${new Date().toISOString()}\nsupersededBy: ${newId}\n---\n\n${text}`;
  } else {
    // 按行改写而不是重新序列化：未知字段（外部工具写入的）不再被静默丢掉。
    const lines = text.slice(3, fmEnd).split('\n')
      .filter((line) => line.trim() && !/^(updated|supersededBy)\s*:/.test(line.trim()));
    lines.push(`updated: ${new Date().toISOString()}`);
    lines.push(`supersededBy: ${newId}`);
    next = `---${lines.map((line) => '\n' + line).join('')}\n---${text.slice(fmEnd + 4)}`;
  }
  await atomicWrite(file, next);
  return true;
}

/** 读取用户显式声明的来源文件指纹；单条记忆最多 10 个，读不到记为缺失。 */
async function fingerprintPaths(paths) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.trim()).slice(0, 10) : [];
  const out = [];
  for (const p of list) {
    const abs = isAbsolute(p) ? p : resolve(process.cwd(), p);
    try {
      const st = await stat(abs);
      if (!st.isFile()) continue;
      const buf = await readFile(abs);
      out.push({ path: p, sha256: createHash('sha256').update(buf).digest('hex').slice(0, 16), mtime: Math.round(st.mtimeMs) });
    } catch {
      out.push({ path: p, missing: true });
    }
  }
  return out;
}

function modeHint(mode) {
  if (mode === 'readonly') return '不写新记忆，仍然能读到旧记忆。';
  if (mode === 'off') return '不写新记忆，也不再主动带出旧记忆；手动让我查仍然可以。';
  return '读写都正常。';
}

async function modeTool(args, exec = null) {
  const sid = String(args.session || exec?.agent?.session?.id || '').trim();
  if (!sid) return failMessage('E_ARG', '拿不到会话 id，请在这个会话里直接设置。');
  const action = String(args.action || 'get');
  if (action === 'get') {
    const mode = modeOf(sid);
    return '本会话记忆模式：' + MODE_LABELS[mode] + '（' + mode + '）';
  }
  if (action === 'set') {
    const mode = String(args.mode || '');
    if (!SESSION_MODES.includes(mode)) return failMessage('E_ARG', 'mode 只能是 normal / readonly / off。');
    await setMode(sid, mode);
    return '已切到「' + MODE_LABELS[mode] + '」：' + modeHint(mode) + '（只影响这个会话）';
  }
  return failMessage('E_ARG', 'action 只能是 get / set。');
}

async function writeNote(args, exec = null) {
  // 会话级关闭：这次对话不想被记住，连归档都不写。
  const modeSession = String(exec?.agent?.session?.id ?? args.session ?? "").trim();
  if (modeSession && modeOf(modeSession) !== "normal") {
    return failMessage("E_DISABLED", "本会话已关闭跨会话记忆，这条没有保存。");
  }
  // 用户可一键暂停「写记忆」（灵魂记忆设置页）：聊私事时不该落盘。
  // 放在最前面，连查重和指纹计算都不做，避免任何副作用。
  if (readUiSettings().memoryPaused) {
    return failMessage('E_PAUSED', '记忆写入已暂停（设置 → 灵魂记忆 可关闭），本条没有保存。');
  }
  // 标题也会写进 notes 的 front matter，并出现在检索结果里：<private> 段同样不能带进去。
  const privateTitle = stripPrivate(typeof args.title === 'string' ? args.title : '');
  const title = privateTitle.text.replace(/\s+/g, ' ').trim();
  if (privateTitle.removed > 0 && !title) {
    return failMessage('E_ARG', '保存失败：标题里只有 <private> 段，去掉后没有可保存的标题。');
  }
  let content = typeof args.content === 'string' ? args.content : '';
  if (!title || !content.trim()) return failMessage('E_ARG', '保存失败：title 和 content 均不能为空。');
  // <private>…</private> 是「这段别存」的明确标记：连标签一起摘掉，不靠打码去猜。
  const privateContent = stripPrivate(content);
  if (privateContent.removed > 0) {
    content = privateContent.text;
    if (!content.trim()) return failMessage('E_ARG', '保存失败：正文只有 <private> 段，去掉后没有可保存的内容。');
  }
  // 标签用逗号分隔落盘：标签内部若含逗号会让 index 与文件解析结果不一致，写入时统一抹平。
  const tags = Array.isArray(args.tags)
    ? args.tags.filter((t) => typeof t === 'string' && t.trim())
      .map((t) => t.trim().replace(/,/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    : [];
  const evidence = normalizeEvidenceList(args.evidence);
  const evidenceText = evidence.map((item) => [item.path, item.locator, item.quote].filter(Boolean).join(' ')).join('\n');
  const force = args.force === true;
  const supersedes = typeof args.supersedes === 'string' ? normalizeRef(args.supersedes) : '';
  const guard = checkGuard(title + '\n' + content + '\n' + evidenceText);
  if (guard.kind === 'reject') {
    return failMessage('E_GUARD', '拒绝保存：内容命中守卫规则（私钥或凭据形状），未落盘。请删掉敏感片段后重试。');
  }
  // 医疗场景的个人信息与凭据走两套判断，但落到同一个「敏感」标记：正文照常保存，
  // 不进系统提示、检索时只露标题；只有显式 memory_read 才看得到正文。
  const pii = detectPii(title + '\n' + content + '\n' + evidenceText);
  const sensitive = guard.kind === 'sensitive' || Boolean(pii);
  const sensitiveReason = pii ? pii.label : (sensitive ? '凭据' : '');
  const sources = await fingerprintPaths(args.paths);
  // 记下这条记忆从哪个会话、哪个事件序号写出来：以后能 soul_expand 回看原文，
  // 而不是只留一句脱离上下文的结论。
  const session = typeof args.session === 'string' ? args.session.trim() : String(exec?.agent?.session?.id ?? '').trim();
  const scope = exec?.agent?.session?.header?.cwd ? projectScope(exec.agent.session) : '';
  const seq = Number.isInteger(args.seq) ? args.seq : (session ? sessionSeqOf(session) : null);
  try {
    return await enqueue(() => withLockedIndex(async (existing) => {
      let target = null;
      if (supersedes) {
        const hits = existing.filter((n) => n.id === supersedes || n.id.indexOf(supersedes) === 0);
        if (hits.length === 0) return { value: failMessage('E_NOT_FOUND', '保存失败：没有找到要取代的记忆「' + supersedes + '」。可先用 memory_list 查看 id。') };
        if (hits.length > 1) return { value: failMessage('E_AMBIGUOUS', 'id 有歧义，请精确指定：\n' + hits.map((n) => '- [' + n.id + '] ' + n.title).join('\n')) };
        target = hits[0];
      }
      if (!force && !target) {
        const near = [];
        // 查重只扫最近 500 条：再多会让每次写入退化成全库读盘；命中后仍可 force 写入。
        for (const note of existing.slice(0, 500)) {
          const sim = similarity(title, content, note.title || '', await readNoteBody(note.id));
          if (sim >= 0.55) near.push({ note, sim });
        }
        if (near.length) {
          near.sort((a, b) => b.sim - a.sim);
          return { value: '疑似重复，未写入。已有记忆：\n' + near.slice(0, 5).map((h) =>
            '- [' + h.note.id + '] ' + h.note.title + '（相似度 ' + h.sim.toFixed(2) + '）'
          ).join('\n') + '\n\n如果确实要新增，带 force=true 重新调用；如果这是对某条记忆的更新或修正，带 supersedes=<旧 id> 重新调用，旧条目会被标记为「已被取代」而不是删除。\n[err:E_DUPLICATE]' };
        }
      }
      const id = makeId(title, existing);
      const now = new Date().toISOString();
      // 主题优先用调用方显式给的，否则按标题+正文的词表估一个。
      const topic = args.topic ? normalizeTopic(args.topic) : topicOf(title + '\n' + content).topic;
      const meta = {
        id, title, tags, topic, created: now, updated: now, size: 0,
        ...(sensitive ? { sensitive: true, ...(sensitiveReason ? { sensitiveReason } : {}) } : {}),
        ...(sources.length ? { sources } : {}),
        ...(scope ? { scope } : {}),
        ...(evidence.length ? { evidence } : {}),
        ...(session ? { session } : {}),
        ...(Number.isInteger(seq) ? { seq } : {}),
      };
      const fileText = noteFileText(meta, content);
      meta.size = fileText.length;
      await atomicWrite(join(notesDir(), id + '.md'), fileText);
      bodyCache.delete(id); // 新文件，下一次读取重新解析
      let notes = [meta, ...existing].sort(noteSort);
      let superseded = false;
      if (target) {
        superseded = await markSuperseded(target, id);
        bodyCache.delete(target.id);
        if (superseded) notes = notes.map((n) => (n.id === target.id ? { ...n, supersededBy: id, updated: now } : n));
      }
      sectionCache = null;
      return { notes, value: '已保存归档记忆 [' + id + '] ' + title + (tags.length ? ' #' + tags.join(' #') : '') + '。已进入索引，所有会话可见。' +
        (evidence.length ? '\n已绑定 ' + evidence.length + ' 条证据（memory_read 可见位置）。' : '') +
        (superseded ? '\n旧条目 [' + target.id + '] ' + target.title + ' 已标记为「已被 ' + id + ' 取代」。' : '') +
        (sensitive ? '\n注意：内容疑似包含' + (pii ? pii.label : '凭据') + '，已标记为敏感——不会进入系统提示，检索时只显示标题。' : '') };
    }));
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

async function searchNotes(args, graphSearch, agent, bridge, aliasesEnabled = false) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) return failMessage('E_ARG', '搜索失败：query 不能为空。');
  const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 30) : 8;
  try {
    const notes = await loadIndex();
    const now = Date.now();
    const scored = [];
    // 检索准入：查询至少两个词时，只命中一个词的条目算低相关，折叠而不丢弃。
    const expanded = aliasesEnabled ? await expandAliases(query) : { terms: [], hits: [] };
    const aliasTokens = expanded.terms.flatMap((term) => tokensOf(String(term).toLowerCase()));
    const qTokens = [...new Set([...tokensOf(query.toLowerCase()), ...aliasTokens])];
    const needTokens = Math.min(2, tokensOf(query.toLowerCase()).length);
    const searchQuery = expanded.terms.length ? query + ' ' + expanded.terms.join(' ') : query;
    let folded = 0;
    // 正文走缓存：同一次搜索里每条笔记只读一次盘，重复搜索直接命中内存。
    for (const note of notes) {
      const cached = await readNoteCached(note.id);
      const bodyText = cached.body;
      const sensitive = noteIsSensitive(note, cached.meta);
      const score = scoreNote(note, searchQuery, bodyText, now);
      if (score <= 0) continue;
      const lower = ((note.title || '') + ' ' + (note.tags || []).join(' ') + ' ' + bodyText).toLowerCase();
      let matched = 0;
      for (const t of qTokens) if (lower.indexOf(t) >= 0) matched++;
      const aliasMatched = aliasTokens.some((t) => lower.indexOf(t) >= 0);
      if (matched >= needTokens || score >= 3) scored.push({ note, score, bodyText, sensitive, alias: aliasMatched });
      else folded++;
    }
    scored.sort((a, b) => b.score - a.score);

    // 图谱总会补一轮：归档通常只有一两条笔记，而"当时怎么做的"大多只留在会话图里。
    const graphHits = [];
    if (graphSearch && agent) {
      try {
        const hits = await graphSearch(agent, query, expanded.terms);
        if (Array.isArray(hits)) graphHits.push(...hits.slice(0, 6));
      } catch { /* 图谱不可用不影响归档检索 */ }
    }

    const sections = [];
    if (scored.length) {
      const shown = scored.slice(0, limit);
      const lines = shown.map((hit) => {
        const flags = (hit.note.supersededBy ? '（已被 [' + hit.note.supersededBy + '] 取代）' : '') +
          (hit.sensitive ? '（敏感内容已隐藏）' : '') +
          (hit.alias ? '（别名命中）' : '');
        const body = hit.sensitive ? '（正文含敏感信息（凭据或个人信息），已隐藏；确需查看用 memory_read ' + hit.note.id + '）' : makeSnippet(hit.bodyText, searchQuery);
        const evidence = evidenceBrief(hit.note.evidence, { sensitive: hit.sensitive });
        return '[笔记] [' + hit.note.id + '] ' + hit.note.title + '（' + (hit.note.created || '').slice(0, 10) + '）' + flags + '\n  ' +
          body + (evidence ? '\n  证据：' + evidence : '') + '\n  读取：memory_read ' + hit.note.id;
      });
      sections.push('【归档记忆】找到 ' + scored.length + ' 条（显示前 ' + shown.length + ' 条）：\n\n' + lines.join('\n\n'));
    }

    if (folded) sections.push('【低相关已折叠】另有 ' + folded + ' 条只命中部分关键词，未列出；需要时换更精确的词再搜。');

    if (graphHits.length) {
      const lines = graphHits.map((h) => {
        const stale = h.superseded ? '（已被后续结论取代）' : '';
        const alias = h.alias ? '（别名命中）' : '';
        return '- [' + (h.kind || 'node') + '] ' + String(h.claim || '').slice(0, 200) + stale + alias;
      });
      sections.push('【会话图谱】' + graphHits.length + ' 条相关节点（soul 图谱；需要原文用 soul_recall 或 soul_expand 展开）：\n' + lines.join('\n'));
    }

    // billion-context 桥接：只读它的会话压缩摘要，作为第三路来源；任何异常都静默降级。
    if (bridge && bridge.enabled !== false) {
      try {
        const bili = await searchBili(query, {
          sessionsDir: bridge.sessionsDir,
          maxSessions: bridge.maxSessions,
          maxChars: bridge.maxChars,
        });
        if (bili && bili.text) sections.push(bili.text);
      } catch { /* 桥接失败不影响归档与图谱 */ }
    }

    if (!sections.length) return '没有匹配「' + query + '」的记忆。可尝试其他关键词，或用 memory_list 浏览全部。';
    return sections.join('\n\n');
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

/** 统一 id 归一化：去掉方括号（memory_list 打印的就是 [id]）与 .md 后缀。 */
function normalizeRef(ref) {
  // 先去掉 .md 再去方括号：'[abc].md' 若先剥方括号，结尾的 ] 不在行尾，会残留成 'abc]'。
  return String(ref || '').trim().replace(/\.md$/, '').replace(/^\[|\]$/g, '').trim();
}

async function readNote(ref) {
  if (!ref) return failMessage('E_ARG', '读取失败：id 不能为空。可用 memory_list 获取 id。');
  const refClean = normalizeRef(ref);
  // '[]' / '[' / '.md' 归一化后是空串：空串做前缀匹配会命中全部条目，必须当场拒绝。
  if (!refClean) return failMessage('E_ARG', '读取失败：id 不能为空。可用 memory_list 获取 id。');
  try {
    const notes = await loadIndex();
    const clean = refClean;
    let matches = notes.filter((n) => n.id === clean);
    if (matches.length === 0) matches = notes.filter((n) => n.id.indexOf(clean) === 0);
    if (matches.length === 0) return failMessage('E_NOT_FOUND', '未找到记忆「' + ref + '」。可用 memory_list 浏览全部 ' + notes.length + ' 条归档记忆。');
    if (matches.length > 1) return failMessage('E_AMBIGUOUS', 'id 有歧义，候选：\n' + matches.map((n) => '- [' + n.id + '] ' + n.title).join('\n'));
    const note = matches[0];
    let text = '';
    try {
      text = await readFile(join(notesDir(), note.id + '.md'), 'utf8');
    } catch (e) {
      return failMessage('E_READ', '记忆 [' + note.id + '] 在索引中存在但文件读取失败：' + errText(e));
    }
    const parsed = parseNoteFile(text);
    const sensitive = noteIsSensitive(note, parsed.meta);
    const sourceLines = [];
    for (const src of (Array.isArray(parsed.meta.sources) ? parsed.meta.sources : [])) {
      let state = '未变';
      try {
        const abs = isAbsolute(src.path) ? src.path : resolve(process.cwd(), src.path);
        const st = await stat(abs);
        if (!st.isFile()) state = '不是普通文件';
        else if (src.sha256) {
          const buf = await readFile(abs);
          if (createHash('sha256').update(buf).digest('hex').slice(0, 16) !== src.sha256) state = '已变更（记忆可能过时）';
        }
      } catch { state = '已缺失'; }
      sourceLines.push('- ' + src.path + '：' + state);
    }
    const evidence = evidenceLines(parsed.meta.evidence, { sensitive });
    let out = '[' + note.id + '] ' + note.title +
      (note.supersededBy ? '（已被 [' + note.supersededBy + '] 取代）' : '') +
      (sensitive ? '（敏感内容）' : '') +
      '\n创建：' + note.created + ((note.tags && note.tags.length) ? '\n标签：' + note.tags.join(', ') : '') +
      (note.session ? '\n来源会话：' + note.session + (Number.isInteger(note.seq) ? ' #' + note.seq + '（可 soul_expand 回看原文）' : '') : '') +
      (sourceLines.length ? '\n来源：\n' + sourceLines.join('\n') : '') +
      (evidence.length ? '\n证据：\n' + evidence.join('\n') : '') + '\n\n' +
      (sensitive ? '（此条被标记为敏感（' + (note.sensitiveReason || parsed.meta.sensitiveReason || '凭据或个人信息') + '），正文默认隐藏；下面是显式读取内容）\n\n' : '') + parsed.body;
    if (out.length > 8000) out = truncateWithFences(out, 8000) + '\n…（内容过长已截断）';
    return out;
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

/** 读一条笔记的正文并估分量；读不到就按标题估，不让一条坏文件挡住整个列表。 */
function weighNote(note) {
  const head = note.title || '';
  try {
    const text = readFileSync(join(memoryPath('notes'), note.id + '.md'), 'utf8');
    return scoreText(head + '\n' + text);
  } catch {
    return scoreText(head);
  }
}

async function listNotes(args) {
  const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 100) : 15;
  const tag = typeof args.tag === 'string' ? args.tag.trim().toLowerCase() : '';
  try {
    let notes = await loadIndex();
    if (tag) notes = notes.filter((n) => (n.tags || []).some((t) => String(t).toLowerCase() === tag));
    if (notes.length === 0) return tag ? '没有带标签 #' + tag + ' 的记忆。' : '暂无归档记忆。';
    // 只在最近的一批里按分量重排：读全量正文太贵，而顺序本身只影响「先看哪条」。
    const pool = notes.slice(0, Math.min(notes.length, limit * 3));
    const ranked = pool.map((n) => ({ n, w: weighNote(n) }));
    ranked.sort((a, b) => b.w.score - a.w.score || String(b.n.created || '').localeCompare(String(a.n.created || '')));
    const lines = ranked.slice(0, limit).map(({ n, w }) =>
      '- [' + n.id + '] ' + n.title + ((n.tags && n.tags.length) ? '  #' + n.tags.join(' #') : '') +
      (n.supersededBy ? '（已被 [' + n.supersededBy + '] 取代）' : '') +
      (n.sensitive ? '（敏感）' : '') +
      (Array.isArray(n.evidence) && n.evidence.length ? '（证据 ' + n.evidence.length + '）' : '') +
      (n.missing ? '（文件缺失）' : '') +
      '（' + (n.created || '').slice(0, 10) + '）' +
      ' · ' + BAND_LABELS[w.band] + ' ' + w.score.toFixed(2) + (w.reasons.length ? '：' + w.reasons.join('/') : '')
    );
    return '归档记忆共 ' + notes.length + ' 条（按分量排，显示前 ' + Math.min(limit, ranked.length) + ' 条）：\n' + lines.join('\n') +
      '\n\n分量只由文字样子估（长度/结论/纠正/具体对象/口语），只影响排序与回收门槛，不删任何东西。';
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

async function deleteNote(ref) {
  if (!ref) return failMessage('E_ARG', '删除失败：id 不能为空。');
  const refClean = normalizeRef(ref);
  if (!refClean) return failMessage('E_ARG', '删除失败：id 不能为空。');
  try {
    return await enqueue(() => withLockedIndex(async (notes) => {
      const clean = refClean;
      const matches = notes.filter((n) => n.id === clean || n.id.indexOf(clean) === 0);
      if (matches.length === 0) return { value: failMessage('E_NOT_FOUND', '删除失败：未找到「' + ref + '」。可用 memory_list 浏览全部。') };
      if (matches.length > 1) return { value: failMessage('E_AMBIGUOUS', 'id 有歧义，请精确指定：\n' + matches.map((n) => '- [' + n.id + '] ' + n.title).join('\n')) };
      const note = matches[0];
      const next = notes.filter((n) => n.id !== note.id);
      bodyCache.delete(note.id);
      // 先落墓碑再改索引：即使进程死在中间，重启对账也不会把该条「复活」。
      // 墓碑写失败就直接中止，避免出现「索引没了、正文还在」的半删除状态。
      await atomicWrite(join(notesDir(), note.id + '.md'), '---\ndeleted: true\nid: ' + note.id + '\n---\n\n（此记忆已删除）\n');
      sectionCache = null;
      return { notes: next, value: '已删除记忆 [' + note.id + '] ' + note.title + '。' };
    }));
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

/** 撤销一条归档笔记的敏感标记；返回状态给工具层，决定是否继续找图谱节点。 */
async function unsensitiveNote(ref) {
  const refClean = normalizeRef(ref);
  if (!refClean) return { status: 'not-found' };
  try {
    return await enqueue(() => withLockedIndex(async (notes) => {
      const matches = notes.filter((n) => n.id === refClean || n.id.indexOf(refClean) === 0);
      if (matches.length === 0) return { value: { status: 'not-found' } };
      if (matches.length > 1) {
        return { value: { status: 'ambiguous', candidates: matches.map((n) => ({ id: n.id, title: n.title })) } };
      }
      const note = matches[0];
      if (!note.sensitive) return { value: { status: 'clean', id: note.id, title: note.title } };
      const file = join(notesDir(), note.id + '.md');
      let text = '';
      try {
        text = await readFile(file, 'utf8');
      } catch (e) {
        return { value: { status: 'error', message: errText(e) } };
      }
      const parsed = parseNoteFile(text);
      const meta = { ...parsed.meta };
      meta.tags = String(meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean);
      delete meta.sensitive;
      delete meta.sensitiveReason;
      meta.updated = new Date().toISOString();
      const fileText = noteFileText(meta, parsed.body.replace(/\n+$/, ''));
      await atomicWrite(file, fileText);
      bodyCache.delete(note.id);
      sectionCache = null;
      const next = notes.map((n) => {
        if (n.id !== note.id) return n;
        const copy = { ...n, updated: meta.updated };
        delete copy.sensitive;
        delete copy.sensitiveReason;
        return copy;
      });
      return { notes: next, value: { status: 'ok', id: note.id, title: note.title } };
    }));
  } catch (e) { return { status: 'error', message: errText(e) }; }
}

/** list / unsensitive：只给标题与类别，正文永远不出现在这个工具的回复里。 */
async function sensitiveTool(args, exec, { sensitiveNodes = null, unsensitiveNode = null, auditSensitive = null, auditReview = null } = {}) {
  const action = String(args.action || '');
  try {
    if (action === 'list') {
      const notes = (await loadIndex()).filter((n) => n.sensitive);
      let nodes = [];
      if (sensitiveNodes) {
        try { nodes = (await sensitiveNodes(exec?.agent ?? null)) || []; } catch { nodes = []; }
      }
      if (!notes.length && !nodes.length) return '没有标记为敏感的内容。';
      const parts = [];
      if (notes.length) {
        parts.push('敏感笔记 ' + notes.length + ' 条（正文不显示，显式 memory_read 才可见）：\n' + notes.slice(0, 20).map((n) =>
          '- [' + n.id + '] ' + n.title + '（' + (n.sensitiveReason || '个人信息或凭据') + '，' + (n.created || '').slice(0, 10) + '）').join('\n'));
      }
      if (nodes.length) {
        parts.push('敏感图谱节点 ' + nodes.length + ' 个（不进入系统提示与联想）：\n' + nodes.slice(0, 20).map((n) =>
          '- [' + n.id + '] ' + (n.kind || 'node') + '（' + (n.reason || '个人信息') + '）').join('\n'));
      }
      return parts.join('\n\n') + '\n\n用 action=unsensitive 加 id 撤销一条；撤销后它会重新进入注入与检索。';
    }
    if (action === 'pending' || action === 'confirm') {
      const session = exec?.agent?.session;
      if (!session) return failMessage('E_ARG', '复核队列按项目隔离，需要在会话里用。');
      const scope = projectScope(session);
      let nodes = [];
      if (sensitiveNodes) {
        try { nodes = (await sensitiveNodes(exec?.agent ?? null)) || []; } catch { nodes = []; }
      }
      const needsReview = (reason) => String(reason || '').includes('请复核');
      const done = await reviewedIds(scope);
      const notes = [];
      for (const n of await loadIndex()) {
        if (!n || n.missing || done.has(n.id) || (n.scope && n.scope !== scope)) continue;
        const cached = await readNoteCached(n.id);
        if (!noteIsSensitive(n, cached.meta)) continue;
        const reason = n.sensitiveReason || cached.meta.sensitiveReason || '';
        if (!needsReview(reason)) continue;
        notes.push({ ...n, sensitiveReason: reason });
      }
      const pendingNodes = nodes.filter((n) => needsReview(n.reason) && !done.has(n.id));
      const targets = [
        ...notes.map((n) => ({ id: n.id, kind: 'note', label: n.title, reason: n.sensitiveReason || '' })),
        ...pendingNodes.map((n) => ({ id: n.id, kind: 'node', label: n.kind || 'node', reason: n.reason || '' })),
      ];
      if (action === 'pending') {
        if (!targets.length) return '没有待复核的敏感标记。';
        return '待复核敏感 ' + targets.length + ' 条（只列标题与原因，正文不显示）：\n' + targets.slice(0, 20).map((item) =>
          '- [' + item.id + '] ' + item.label + '（' + item.kind + '，' + item.reason + '）').join('\n') +
          '\n确认保留用 memory_sensitive action=confirm id=<id>；撤销标记用 action=unsensitive id=<id>。';
      }
      const ref = String(args.id || '').trim();
      if (!ref) return failMessage('E_ARG', 'confirm 需要提供 id，先用 action=pending 查看。');
      const target = targets.find((item) => item.id === ref);
      if (!target) return failMessage('E_NOT_FOUND', '待复核队列里没有 [' + ref + ']；可能已确认或已撤销。');
      await confirmReview(scope, target);
      if (auditReview) {
        try { await auditReview(exec?.agent ?? null, { id: target.id, kind: target.kind, reason: target.reason }); }
        catch { /* 审计失败不影响确认结果 */ }
      }
      return '已确认保留 [' + target.id + '] 的敏感标记（' + target.kind + '）；它仍在敏感队列外，不会重新进入注入。';
    }
    if (action === 'unsensitive') {
      const ref = String(args.id || '').trim();
      if (!ref) return failMessage('E_ARG', '撤销失败：id 不能为空。先用 action=list 查看被标记的条目。');
      const note = await unsensitiveNote(ref);
      if (note.status === 'ok') {
        if (auditSensitive) {
          try { await auditSensitive(exec?.agent ?? null, { target: 'note', id: note.id, title: note.title }); } catch { /* 审计失败不影响撤销 */ }
        }
        return '已撤销笔记 [' + note.id + '] ' + note.title + ' 的敏感标记；它已重新进入检索与上下文组装。';
      }
      if (note.status === 'ambiguous') {
        return failMessage('E_AMBIGUOUS', 'id 有歧义，请精确指定：\n' + note.candidates.map((n) => '- [' + n.id + '] ' + n.title).join('\n'));
      }
      if (note.status === 'clean') return '笔记 [' + note.id + '] ' + note.title + ' 本来就没有敏感标记。';
      if (note.status === 'error') return failMessage('E_IO', '撤销笔记失败：' + note.message);
      if (sensitiveNodes && unsensitiveNode) {
        const changed = await unsensitiveNode(exec?.agent ?? null, ref);
        if (changed) return '已撤销图谱节点 [' + ref + '] 的敏感标记；它已重新进入注入池。';
      }
      return failMessage('E_NOT_FOUND', '没有找到带敏感标记的笔记或图谱节点「' + ref + '」。');
    }
    return failMessage('E_ARG', 'action 只能是 list / pending / confirm / unsensitive。');
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

const coreSourcesPath = () => memoryPath('CORE-SOURCES.json');
function readCoreSources() {
  try {
    const parsed = JSON.parse(readFileSync(coreSourcesPath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
async function writeCoreSources(map) {
  await atomicWrite(coreSourcesPath(), JSON.stringify(map, null, 2) + '\n');
}
const coreSectionHash = (body) => createHash('sha256').update(String(body ?? '').trim()).digest('hex').slice(0, 16);

async function editCore(args, exec = null) {
  const coreSession = String(exec?.agent?.session?.id ?? "").trim();
  if (coreSession && modeOf(coreSession) !== "normal") {
    return failMessage("E_DISABLED", "本会话已关闭跨会话记忆，核心记忆没有改动。");
  }
  const action = args.action;
  if (action !== 'append' && action !== 'replace' && action !== 'remove') {
    return failMessage('E_ARG', '编辑失败：action 必须是 append / replace / remove。');
  }
  const section = typeof args.section === 'string' ? args.section.trim() : '';
  let text = typeof args.text === 'string' ? args.text : '';
  if (!section) return failMessage('E_ARG', '编辑失败：section 不能为空。');
  // 核心记忆会注入每个会话：<private> 段一律不落盘。
  const privateText = stripPrivate(text);
  if (privateText.removed > 0) text = privateText.text;
  if ((action === 'append' || action === 'replace') && !text.trim()) return failMessage('E_ARG', '编辑失败：append/replace 需要提供 text。');
  const guard = checkGuard(section + '\n' + text);
  if (guard.kind) {
    return failMessage('E_GUARD', '拒绝写入核心记忆：内容命中守卫规则（私钥/凭据形状），核心记忆会注入每个会话，不能保存这类内容。');
  }
  if (!isCoreSectionTitle(section)) {
    return failMessage('E_ARG', '编辑失败：分节名必须是 ' + [...CORE_SECTION_NAMES].join(' / ') + ' 之一（收到「' + section + '」）。');
  }
  // 用户正文里的二级标题降级成三级：否则写回去会被当成新分节，下次编辑只改到前半段。
  const bodyText = text.replace(/^##\s+/gm, '### ');
  try {
    // 进程内队列挡不住第二个 DSH 实例：MEMORY.md 的读-改-写必须拿跨进程锁。
    return await enqueue(() => withFileLock(corePath(), async () => {
      let raw = null;
      try { raw = await readFile(corePath(), 'utf8'); } catch (e) {
        // 读失败 ≠ 没有记忆：只有 ENOENT 才从模板起步，其它错误直接报错，绝不覆盖原文件。
        if (!e || e.code !== 'ENOENT') throw e;
      }
      const parsed = parseCoreSections(raw !== null ? raw : TEMPLATE);
      const before = renderCore(parsed);
      const target = parsed.sections.find((s) => s.title.toLowerCase() === section.toLowerCase());
      const titles = parsed.sections.map((s) => s.title).join('、') || '（无）';
      if (action === 'remove') {
        if (!target) return failMessage('E_NOT_FOUND', '删除失败：找不到分节「' + section + '」。现有分节：' + titles);
        parsed.sections = parsed.sections.filter((s) => s !== target);
      } else if (action === 'append') {
        if (target) target.body = (target.body.replace(/\s+$/, '') ? target.body.replace(/\s+$/, '') + '\n' : '') + bodyText;
        else parsed.sections.push({ title: section, body: bodyText });
      } else {
        if (!target) return failMessage('E_NOT_FOUND', '替换失败：找不到分节「' + section + '」。现有分节：' + titles);
        target.body = bodyText;
      }
      const next = renderCore(parsed);
      const grown = next.length > before.length;
      // 删除永远允许；替换如果只是缩短，即使还没降到预算内也允许，否则超限文件没有办法一步步精简。
      if (action !== 'remove' && next.length > CORE_BUDGET && (action === 'append' || grown)) {
        const over = next.length - CORE_BUDGET;
        const sizes = parsed.sections.map((s) => s.title + ' ' + s.body.trim().length + ' 字').join('、') || '（无分节）';
        const head = '拒绝写入核心记忆：当前 ' + before.length + '/' + CORE_BUDGET + ' 字，这次写入会让它变成 ' + next.length + ' 字，超出 ' + over + ' 字。';
        const advice = action === 'append'
          ? '先 replace 精简某个分节（缩短不会被拦），或 remove 不再需要的分节，腾出至少 ' + over + ' 字后再 append；不要靠注入时截断，那会丢掉尾部内容。'
          : '把 text 改短，或先 replace/remove 其他分节腾出至少 ' + over + ' 字；只缩短现有分节的 replace 不会被拦。';
        return coreBudgetFailure(coreSession, head + advice + '\n分节占用：' + sizes);
      }
      await atomicWrite(corePath(), next);
      // 来源登记是旁路：写失败不回滚 MEMORY.md，但体检会把“来源未知”算出来。
      let sourceLine = '';
      try {
        const sources = readCoreSources();
        const seq = coreSession ? sessionSeqOf(coreSession) : null;
        if (action === 'remove') {
          for (const key of Object.keys(sources)) {
            if (key.toLowerCase() === section.toLowerCase()) delete sources[key];
          }
        } else {
          const written = parsed.sections.find((s) => s.title.toLowerCase() === section.toLowerCase());
          if (written) {
            sources[written.title] = {
              session: coreSession || null,
              seq: Number.isInteger(seq) ? seq : null,
              hash: coreSectionHash(written.body),
              at: Date.now(),
            };
            sourceLine = ' 来源：' + (coreSession || '未知会话') + (Number.isInteger(seq) ? '#' + seq : '');
          }
        }
        await writeCoreSources(sources);
      } catch { /* 来源登记失败不影响核心记忆本身 */ }
      const verb = action === 'append' ? '追加' : (action === 'replace' ? '替换' : '删除');
      const warn = next.length > CORE_BUDGET ? '（注意：核心记忆仍超 ' + CORE_BUDGET + ' 字（' + next.length + ' 字），注入时会截断尾部；继续用 replace 精简）' : '';
      return '已' + verb + '核心记忆分节「' + section + '」。当前核心记忆 ' + next.length + ' 字符。' + sourceLine + warn;
    }));
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

async function brief(graphStats, agent, bridge, graphNodes, questions = false, reviewSummary = null, checklists = false) {
  try {
    const core = readFileLoose(corePath());
    const notes = await loadIndex();
    const persona = readPersona();
    const lines = [];
    // 组件坏了不能只是少一行：读的人会把「省略」当成「没有」。这里记下谁没读成，末尾统一报。
    const degraded = [];
    const why = (e) => String(e && e.message ? e.message : e || '不可用').slice(0, 60);
    // 索引卡：只回答「记住了什么、在哪一条」，正文留给 memory_read。
    // 体检每次都可能被调，把整库正文灌进对话既贵又噪声大。
    lines.push('记忆索引（这是目录，不是正文：看内容用 memory_read <id>）');
    const session = agent?.session;
    const cwd = session?.header?.cwd;
    if (cwd) lines.push('- 当前项目：' + projectName(cwd) + '（' + projectScope(session) + '）');
    if (questions && session) {
      try {
        const open = await listQuestions(projectScope(session), { limit: 1000 });
        if (open.length) {
          let oldest = Infinity;
          for (const item of open) {
            const at = Date.parse(item.lastTouch);
            if (Number.isFinite(at) && at < oldest) oldest = at;
          }
          const idle = Number.isFinite(oldest) ? Math.max(0, Math.floor((Date.now() - oldest) / 86400000)) : 0;
          lines.push('- 未闭合问题：' + open.length + ' 条' + (idle > 0 ? '（最久 ' + idle + ' 天没动）' : '') + '（用 memory_question list 查看；不进入系统提示）');
        }
      } catch (e) { degraded.push('问题账本 ' + why(e)); }
    }
    if (checklists && session) {
      try {
        const spec = await checklistSummary(projectScope(session));
        if (spec.total) lines.push('- 交付规格：' + spec.done + '/' + spec.total + ' 已核（用 memory_checklist list 看未核项）');
      } catch (e) { degraded.push('交付规格清单 ' + why(e)); }
    }
    if (reviewSummary && session) {
      try {
        const review = await reviewSummary(agent);
        if (review && review.count > 0) {
          const at = Number(review.earliest);
          const day = at > 0 && at < 8.64e15 ? new Date(at).toISOString().slice(0, 10) : '';
          lines.push('- 待复核：' + review.count + ' 条约束可能已过期' + (day ? '（最早记录于 ' + day + '）' : '') + '；用 memory_search 查内容，memory_write 更新');
        }
      } catch (e) { degraded.push('复核清单 ' + why(e)); }
    }
    lines.push('- 核心 MEMORY.md：' + (core === null ? '缺失' : core.length + ' 字符 / ' + parseCoreSections(core).sections.length + ' 个分节') +
      (core && core.length > CORE_BUDGET ? '，已超建议的 ' + CORE_BUDGET + ' 字，注入时会被截断' : ''));
    const withTags = notes.filter((n) => n.tags && n.tags.length).length;
    const superseded = notes.filter((n) => n.supersededBy).length;
    const sensitiveCount = notes.filter((n) => n.sensitive).length;
    const missing = notes.filter((n) => n.missing).length;
    lines.push('- 归档记忆：' + notes.length + ' 条（' + withTags + ' 条带标签' +
      (superseded ? '，' + superseded + ' 条已被取代' : '') +
      (sensitiveCount ? '，' + sensitiveCount + ' 条敏感只留标题' : '') +
      (missing ? '，' + missing + ' 条文件缺失' : '') + '）');
    const recentNotes = notes.filter((n) => !n.missing).slice(0, 8);
    if (recentNotes.length) {
      lines.push('  最近写入（新→旧，最多 8 条）：');
      for (const n of recentNotes) {
        const tagText = (n.tags && n.tags.length) ? ' · #' + n.tags.slice(0, 4).join(' #') : '';
        const topicText = (n.topic && n.topic !== 'other') ? ' · ' + n.topic : '';
        const flagText = (n.supersededBy ? '（已被取代）' : '') + (n.sensitive ? '（敏感）' : '');
        lines.push('  - [' + n.id + '] ' + n.title + flagText + tagText + topicText + (n.created ? ' · ' + String(n.created).slice(0, 10) : ''));
      }
      if (notes.length > recentNotes.length) lines.push('  （更早的用 memory_list；按关键词或主题用 memory_search）');
    }
    lines.push('- 注入方式：只有最近 12 条标题常驻系统提示，正文从不自动注入。');
    lines.push('- 回复风格：' + (persona.enabled ? persona.preset : '（未启用）'));
    try {
      const snap = await latestSnapshot();
      lines.push(snap
        ? '- 快照：' + snap.count + ' 份（最近 ' + snap.name.slice(0, 10) + '）'
        : '- 快照：（尚未生成）');
    } catch (e) { degraded.push('快照 ' + why(e)); }
    if (graphStats && agent) {
      try {
        const stats = await graphStats(agent);
        if (stats) {
          const parts = [];
          if (stats.nodes != null) parts.push('节点 ' + stats.nodes);
          if (stats.edges != null) parts.push('边 ' + stats.edges);
          if (stats.bytes != null) parts.push('正文 ' + (stats.bytes / 1024).toFixed(1) + 'KB');
          if (parts.length) lines.push('- 会话图谱：' + parts.join('，'));
        }
      } catch (e) { degraded.push('图谱 ' + why(e)); }
    }
    if (graphNodes && agent) {
      try {
        const nodes = await graphNodes(agent);
        if (Array.isArray(nodes) && nodes.length) {
          const counts = tierCounts(nodes);
          const collectible = collectionCandidates(nodes).length;
          lines.push('- 分级：' + tierSummary(counts, collectible) + '（memory_tier 可查看与回收；30 天内可恢复，之后才清理）');
        }
      } catch (e) { degraded.push('分级 ' + why(e)); }
    }
    if (bridge && bridge.enabled !== false) {
      try {
        const st = await biliStatus({ sessionsDir: bridge.sessionsDir, maxSessions: bridge.maxSessions });
        if (st.found) {
          lines.push('- billion-context：' + st.sessions + ' 个会话 / ' + st.blocks + ' 个压缩块 / 摘要 ' + st.chars + ' 字符' +
            (st.latest ? '（最近 ' + st.latest.toISOString().slice(0, 10) + '）' : ''));
        } else {
          lines.push('- billion-context：桥接已开，未找到会话存档（' + st.dir + '）');
        }
      } catch (e) { degraded.push('桥接 ' + why(e)); }
    }
    lines.push('');
    lines.push(degraded.length
      ? '- 组件状态：' + degraded.join('；') + '（用 memory_doctor 看细节）'
      : '- 组件状态：快照/图谱/分级/桥接 本次读取未报错（深检用 memory_doctor）');
    lines.push('怎么往下查：memory_read <id> 看正文；memory_search 按关键词；memory_list 看完整目录；soul_recall 查会话过程；memory_core 改常驻；persona 改风格。');
    return lines.join('\n');
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

/**
 * 记忆体检：把「哪件事坏了没人会发现」变成可机械跑的检查。
 *
 * 只读、不调用模型。每项都回答三件事：覆盖哪个失败模式、现在是否健康、坏了怎么修。
 * 最后固定列出「这台机器测不到什么」——体检的边界比结论更重要，
 * 否则「全绿」很容易被当成「一切正常」。
 */
async function doctor(graphStats, agent, bridge, graphNodes, listRetiredNodes, retrievalStats = null) {
  const checks = [];
  const add = (id, ok, detail, fix) => checks.push({ id, ok, detail, ...(fix ? { fix } : {}) });
  try {
    // 1. 核心记忆预算：超了会被注入截断，文件本身仍完整——两者必须分开说。
    const core = readFileLoose(corePath());
    if (core === null) add('core.missing', false, 'MEMORY.md 缺失', '重启宿主会自动建模板；也可手动新建');
    else {
      const size = core.trim().length;
      const over = Math.max(0, size - CORE_BUDGET);
      add('core.budget', over === 0, `${size} 字符 / 预算 ${CORE_BUDGET}` + (over ? `，尾部 ${over} 字每轮不注入；文件没丢，全文在 ${corePath()}` : ''),
        over ? '用 memory_core 精简过期条目' : '');
      // 核心记忆是一句话结论，不是证据本身：没有来源的条目不是“错”，但不能当“已验证”。
      const sources = readCoreSources();
      const sections = parseCoreSections(core).sections;
      const unknown = sections.filter((s) => !sources[s.title]).map((s) => s.title);
      const stale = sections.filter((s) => {
        const source = sources[s.title];
        return source && source.hash && source.hash !== coreSectionHash(s.body);
      }).map((s) => s.title);
      add('core.sources', unknown.length === 0 && stale.length === 0,
        `${sections.length} 节；已登记 ${sections.length - unknown.length} 节` +
        (unknown.length ? `；来源未知 ${unknown.length} 节（${unknown.slice(0, 3).join('、')}${unknown.length > 3 ? '…' : ''}）` : '') +
        (stale.length ? `；登记后内容已变 ${stale.length} 节（${stale.slice(0, 3).join('、')}${stale.length > 3 ? '…' : ''}）` : ''),
        unknown.length || stale.length ? '用 memory_core 重写一次对应分节，会自动登记当前会话来源；旧内容没有来源，不能事后补造' : '');
    }
    // 1b. 打码自检：静态扫描只能证明源码里没有私钥字面量，证明不了打码函数真的会打码。
    // 0.4.17 的整块正则丢了一个反斜杠，全量测试仍全绿，只有端到端输出能发现。
    // 三种头都要验：`( BLOCK)?` 这类可选后缀一旦改坏，只测 RSA 的样例不会报警。
    const KEY_LABELS = ['RSA PRIVATE KEY', 'PGP PRIVATE KEY BLOCK', 'SSH2 ENCRYPTED PRIVATE KEY'];
    const keyBad = [];
    for (const label of KEY_LABELS) {
      const probe = '-----BEGIN ' + label + '-----\n' + 'MIIE' + 'probe'.repeat(4) + '\n-----END ' + label + '-----';
      const masked = redact(probe);
      if (masked.includes('MIIE') || !masked.includes('[REDACTED KEY]')) keyBad.push(label);
    }
    add('redact.privateKey', keyBad.length === 0,
      keyBad.length === 0 ? '三种私钥头（RSA / PGP BLOCK / SSH2 ENCRYPTED）都被整块打码' : '这些头打码失败：' + keyBad.join('、'),
      keyBad.length === 0 ? '' : '检查 src/memory/secrets.js 的 PRIVATE_KEY_BLOCK_RE，并跑 scripts/preflight.mjs');

    // 2. 索引 vs 目录：index.json 是衍生数据，条数不一致说明有人绕过了插件写 notes/。
    // 这里刻意不用 loadIndex()：索引坏掉时它会重建并落盘，而体检承诺只读。
    let notes = [];
    let indexBroken = false;
    const indexRaw = readFileLoose(indexPath());
    if (indexRaw !== null) {
      const parsed = safeJson(indexRaw, null);
      if (parsed && Array.isArray(parsed.notes)) notes = parsed.notes.filter((n) => n && typeof n.id === 'string');
      else indexBroken = true;
    }
    let files = [];
    try { files = (await readdir(notesDir())).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3)); } catch { files = []; }
    const indexIds = new Set(notes.map(n => n.id));
    const fileSet = new Set(files);
    const orphan = files.filter(id => !indexIds.has(id));
    const missing = notes.filter(n => !fileSet.has(n.id)).map(n => n.id);
    add('notes.index', !indexBroken && orphan.length === 0 && missing.length === 0,
      (indexBroken ? 'index.json 解析失败；' : '') + `索引 ${notes.length} 条 / notes/ ${files.length} 个文件` +
      (orphan.length ? `；未入索引 ${orphan.length} 条（${orphan.slice(0, 3).join('、')}${orphan.length > 3 ? '…' : ''}）` : '') +
      (missing.length ? `；索引指向缺失文件 ${missing.length} 条（${missing.slice(0, 3).join('、')}${missing.length > 3 ? '…' : ''}）` : ''),
      '下次宿主启动会对账；急用可先备份再删 index.json 让它从 notes/ 重建');
    // 3. 踩坑日志逐行可解析：坏一行只丢一行，但没人看就永远不知道坏了。
    const lessonsRaw = readFileLoose(lessonsPath());
    if (lessonsRaw === null) add('lessons.file', true, 'LESSONS.jsonl 尚未生成（还没有踩坑记录）');
    else {
      const lines = lessonsRaw.split('\n').filter(Boolean);
      let bad = 0;
      for (const line of lines) { try { JSON.parse(line); } catch { bad++; } }
      add('lessons.parse', bad === 0, `${lines.length} 行，无法解析 ${bad} 行`, bad ? '备份后删掉坏行（不影响加载，但会少一条线索）' : '');
    }
    // 4. 备份：最近一份要能打开；打不开等于没有备份。
    try {
      const list = await listBackups();
      if (!list.length) add('backup.exists', false, '还没有任何备份', '用 memory_backup action=export 导一份');
      else {
        let readable = true;
        try { await readBundle(list[0].name); } catch { readable = false; }
        add('backup.readable', readable, `${list.length} 份，最近 ${String(list[0].name).slice(0, 10)}` + (readable ? '' : '，但打不开'),
          readable ? '' : '删掉坏的那份，再重新 export 一份');
      }
    } catch (e) { add('backup.exists', false, '备份目录不可读：' + errText(e), '检查 <DSH home>/memory/backups 权限'); }
    // 5. 图谱与回收：回收必须能被 restore 找回，否则就是删除。
    if (graphStats && agent) {
      try {
        const st = await graphStats(agent);
        add('graph.open', !!st, st ? `节点 ${st.nodes ?? '?'}，边 ${st.edges ?? '?'}` : '图谱不可用（store 未打开）',
          st ? '' : '重启宿主；仍失败看日志里的图谱库错误');
      } catch (e) { add('graph.open', false, '图谱读取失败：' + errText(e), '图谱是衍生数据，可删库重建'); }
    } else add('graph.open', true, '未接入图谱（memory.enabled=false 或启动早期）');
    if (retrievalStats && agent) {
      try {
        const st = await retrievalStats(agent)
        if (!st) add('retrieval.coverage', true, '未接入检索层')
        else {
          const report = st.report
          const cov = report?.coverage
          const ratio = cov?.ratio
          const events = cov?.consideredEvents
          const missing = Array.isArray(cov?.missing) ? cov.missing : []
          const reachedCap = cov?.reachedCap === true
          const cap = cov?.cap ?? 60000
          const generated = cov?.generated
          const evicted = cov?.evicted ?? 0
          const evictedSessions = cov?.evictedSessionCount ?? 0
          const truncated = cov?.truncated === true
          const unprocessed = cov?.unprocessed ?? 0
          const systemPrompts = cov?.systemPrompts ?? 0
          const ok = truncated ? false : reachedCap ? missing.length === 0 : (typeof ratio === 'number' && ratio >= 80)
          let detail
          let fix
          if (!report) {
            detail = `账本 ${st.ledgerSessions ?? '?'} 个会话 / 已索引 ${st.indexedSessions} 个；还没跑过 memory_reindex，事件覆盖率未知` +
              (missing.length ? `；缺 ${missing.slice(0, 3).join('、')}` : '')
            fix = '用 memory_reindex 从账本重建；账本原文件不会被改动'
          } else if (truncated) {
            detail = `本次重建只处理 ${report.sessions ?? '?'} 个会话 / ${events ?? '?'} 条事件，账本还有 ${unprocessed} 个会话没读（达到本次上限）；索引保留 ${cov?.retained ?? '?'} / ${generated ?? '?'} 条`
            fix = '用更大的 maxSessions 与 maxEvents 再跑一次 memory_reindex；账本原文件不会被改动'
          } else if (reachedCap) {
            detail = `账本 ${st.ledgerSessions ?? '?'} 个会话；索引保留 ${cov?.retained ?? '?'} / ${generated ?? '?'} 条（上限 ${cap}），约 ${ratio ?? '?'}% 有效事件；${evicted} 条、${evictedSessions} 个会话被上限挤出，不是账本丢失` +
              (systemPrompts ? `；系统提示 ${systemPrompts} 条按设计不进索引（原文在账本）` : '')
            fix = missing.length ? '有会话没写进索引，可用 memory_reindex 再跑一次；上限仍会把较早会话留在账本里' : ''
          } else {
            detail = `账本 ${st.ledgerSessions ?? '?'} 个会话 / 已索引 ${st.indexedSessions} 个；有效事件 ${events ?? '?'}，覆盖率 ${ratio ?? '?'}%` +
              (missing.length ? `；缺 ${missing.slice(0, 3).join('、')}` : '') +
              (systemPrompts ? `；系统提示 ${systemPrompts} 条按设计不进索引（原文在账本）` : '')
            fix = ok ? '' : '用 memory_reindex 从账本重建；账本原文件不会被改动'
          }
          add('retrieval.coverage', ok, detail, fix);
          add('retrieval.sources', st.nodesWithoutSession === 0,
            st.nodesWithoutSession ? `${st.nodesWithoutSession} 个旧节点没有来源会话，不能当已验证` : '图谱节点都带来源会话',
            st.nodesWithoutSession ? '旧节点不能补造来源；新节点会自动记录，重要结论可用 memory_core 重写一次' : '');
        }
      } catch (e) { add('retrieval.coverage', false, '检索覆盖读取失败：' + errText(e), '检查 span 表与账本目录权限'); }
    }
    if (listRetiredNodes && agent) {
      try {
        const retired = await listRetiredNodes(agent);
        const n = Array.isArray(retired) ? retired.length : 0;
        add('graph.retired', true, n ? `${n} 个已回收节点（可 restore）` : '没有已回收节点');
      } catch (e) { add('graph.retired', false, '回收名单读取失败：' + errText(e), 'memory_dreaming action=retired 手动确认'); }
    }
    // 6. billion-context 桥接：只读别人的存档，找不到不算坏，但要说出来。
    if (bridge && bridge.enabled !== false) {
      try {
        const st = await biliStatus({ sessionsDir: bridge.sessionsDir, maxSessions: bridge.maxSessions });
        add('bridge.found', st.found, st.found ? `${st.sessions} 个会话 / ${st.blocks} 个块` : `未找到会话存档（${st.dir}）`,
          st.found ? '' : '没装 billion-context 时这层本来就没有，不影响其他记忆');
      } catch (e) { add('bridge.found', false, '桥接读取失败：' + errText(e), '检查 sessionsDir 配置'); }
    }
    const bad = checks.filter(c => !c.ok);
    const out = [];
    out.push('记忆体检：' + (bad.length ? bad.length + ' 项需要注意' : '全部通过') + '（只读，不调用模型）');
    for (const c of checks) out.push((c.ok ? '✅ ' : '⚠️ ') + c.id + '：' + c.detail + (!c.ok && c.fix ? ' → ' + c.fix : ''));
    out.push('');
    out.push('怎么修：核心超预算用 memory_core；索引不一致重启宿主让它对账；备份打不开就重新 export；图谱坏了删库重建（衍生数据）。');
    out.push('这台机器测不到：' + [
      '模型有没有真的按检索结果作答（召回质量只能人工看）',
      '宿主有没有把注入节拼进本轮提示（只能读文件，看不见宿主组装）',
      '设置页按钮与悬浮层在浏览器里的实际行为',
      '另一个进程/标签页此刻是否正在写（这里是单次读，不是锁）',
    ].join('；') + '。');
    return out.join('\n');
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}
const outputText = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };

/**
 * 注册核心记忆层。
 * @param {object} ctx 插件上下文
 * @param {object} hooks
 * @param {(agent: object, query: string) => Promise<Array<{kind: string, claim: string}>>} [hooks.graphSearch]
 * @param {(agent: object) => Promise<object>} [hooks.graphStats]
 */
/**
 * 执行一次闲时整理。默认 dry-run：只返回候选，不写盘。
 * 写盘只走 writeNote（同一套查重、锁与索引维护），且绝不删改既有记忆。
 */
let dreamingInFlight = null

export async function runDreaming(opts = {}) {
  // 同一进程只允许一轮整理：空闲定时器与手动 run 可能重叠，而冷却是在末尾才写的。
  if (dreamingInFlight) {
    return { ok: false, enabled: true, skipped: 'running', hint: '上一轮闲时整理仍在执行，稍后再试。' }
  }
  dreamingInFlight = (async () => {
    try {
      return await withDreamingRunLock(() => runDreamingLocked(opts))
    } catch (e) {
      if (e && (e.code === 'E_LOCK' || /占用|未释放/.test(String(e.message || '')))) {
        return { ok: false, enabled: true, skipped: 'running', hint: '另一个进程正在整理，稍后再试。' }
      }
      throw e
    }
  })()
  try { return await dreamingInFlight } finally { dreamingInFlight = null }
}

async function runDreamingLocked({ apply = false, force = false, trigger = 'manual', agent = null } = {}) {
  const state = await readDreamingState()
  if (state.corrupt) {
    return { ok: false, enabled: false, skipped: 'corrupt', hint: 'DREAMING.json 读不出或已损坏（已备份为 .bad-<时间戳>）；用 memory_dreaming action=on 重建配置后再试。' }
  }
  const enabled = state.configured ? state.enabled === true : dreamingCfg.enabled === true
  if (!enabled) {
    return { ok: false, enabled: false, skipped: 'disabled', hint: '闲时整理未开启：用 memory_dreaming action=on，或设置 dreaming.enabled=true。' }
  }
  const lastRunAt = Number.isFinite(Date.parse(state.lastRunAt)) ? Date.parse(state.lastRunAt) : 0
  const cooldownMs = Math.max(0, Number(dreamingCfg.minIntervalMinutes) || 0) * 60000
  if (!force && cooldownMs > 0 && lastRunAt && Date.now() - lastRunAt < cooldownMs) {
    return {
      ok: false, enabled: true, skipped: 'cooldown', lastRunAt: state.lastRunAt,
      remainMinutes: Math.ceil((cooldownMs - (Date.now() - lastRunAt)) / 60000),
    }
  }
  const nodes = await Promise.resolve(dreamingNodesOf(agent))
  const scanLimit = Math.max(1, Number(dreamingCfg.maxScanNodes) || 60)
  const scan = dreamCandidates(nodes).slice(0, scanLimit)
  const maxRetire = Math.max(1, Number(dreamingCfg.maxRetirePerRun) || 20)
  let cleanup = {
    ai: dreamingCfg.ai !== false,
    available: false,
    reason: dreamingCfg.ai === false ? 'disabled' : (scan.length ? null : 'no_candidates'),
    scanned: scan.length, planned: 0, retired: 0, keep: 0, invalid: 0, rejected: 0,
  }
  if (dreamingCfg.ai !== false && scan.length) {
    if (!dreamGenerate) {
      cleanup = { ...cleanup, available: false, reason: 'no_generator', hint: '未接线模型生成器，跳过 AI 清理（不会删除任何记忆）；由宿主 index.js 注入后才会启用。' }
    } else {
      const chunks = chunkItems(scan, 12)
      const merged = { retire: [], keep: 0, invalid: 0 }
      const errors = []
      let unavailable = false
      for (const chunk of chunks) {
        try {
          const result = await dreamGenerate(buildCleanupRequest(chunk), agent)
          if (result && result.unavailable) { unavailable = true; break }
          const v = parseCleanupVerdicts(result, chunk)
          merged.retire.push(...v.retire)
          merged.keep += v.keep
          merged.invalid += v.invalid
        } catch (e) {
          if (e && e.code === 'E_NO_ROUTE') { unavailable = true; break }
          errors.push(errText(e))
        }
      }
      if (unavailable) {
        cleanup = { ...cleanup, available: false, reason: 'no_llm', hint: '未配置模型路由（或宿主没有可用的 llm），跳过 AI 清理（不会删除任何记忆）；请设置 dreaming.provider/model。' }
      } else if (errors.length === chunks.length) {
        // 清理整体失败只降级：digest 照写、冷却照常推进，避免每轮空转烧模型。
        cleanup = { ...cleanup, available: false, reason: 'llm_failed', error: errors[0] }
      } else {
        const seenIds = new Set()
        const planned = merged.retire
          .filter(p => (seenIds.has(p.id) ? false : (seenIds.add(p.id), true)))
          .slice(0, maxRetire)
        const ids = planned.map(p => p.id)
        const retired = apply && dreamRetire && ids.length ? Number(dreamRetire(agent, ids)) || 0 : 0
        cleanup = {
          ...cleanup, available: true, reason: null, planned: planned.length, retired,
          keep: merged.keep, invalid: merged.invalid, details: planned,
          // dry-run 没调用 retire，不能用 planned - 0 冒充被拒绝；只有 apply 才有拒绝语义。
          rejected: apply ? Math.max(0, planned.length - retired) : 0,
          ...(errors.length ? { error: errors[0] } : {}),
        }
      }
    }
  }
  const drafts = pickDigests(nodes, {
    maxNotes: Math.max(1, Number(dreamingCfg.maxNotes) || 3),
    minCluster: Math.max(2, Number(dreamingCfg.minCluster) || 2),
  })
  const candidates = drafts.map(d => ({ title: d.title, events: d.events, tags: d.tags, seq: d.seq }))
  if (!apply) {
    return { ok: true, enabled: true, dryRun: true, trigger, cleanup, candidates: candidates.length, drafts: candidates }
  }
  const written = []
  const skipped = []
  for (const draft of drafts) {
    const res = await writeNote({
      title: draft.title,
      content: draft.content,
      tags: draft.tags,
      session: draft.session ?? undefined,
      seq: draft.seq ?? undefined,
    })
    const text = typeof res === 'string' ? res : (res && res.text) || ''
    if (/疑似重复/.test(text)) skipped.push(draft.title)
    else written.push({ title: draft.title, result: text.slice(0, 200) })
  }
  const at = new Date().toISOString()
  await writeDreamingState({
    lastRunAt: at,
    lastResult: { at, trigger, candidates: drafts.length, written: written.length, skipped: skipped.length, cleanup },
  })
  return {
    ok: true, enabled: true, dryRun: false, trigger, cleanup, candidates: drafts.length,
    written: written.length, skipped, at,
  }
}

async function dreamingTool(args = {}, exec = null) {
  const action = typeof args.action === 'string' ? args.action : 'status'
  try {
    if (action === 'status') {
      const state = await readDreamingState()
      const enabled = state.configured ? state.enabled === true : dreamingCfg.enabled === true
      const source = state.configured ? '运行态（memory_dreaming on/off 写入 DREAMING.json）' : '设置项 dreaming.enabled'
      const lastRunAt = Number.isFinite(Date.parse(state.lastRunAt)) ? Date.parse(state.lastRunAt) : 0
      const cooldownMs = Math.max(0, Number(dreamingCfg.minIntervalMinutes) || 0) * 60000
      const remain = lastRunAt && cooldownMs > 0 ? Math.max(0, cooldownMs - (Date.now() - lastRunAt)) : 0
      return [
        ...(state.corrupt ? ['⚠ DREAMING.json 读不出或已损坏（已备份为 .bad-<时间戳>）；当前按默认值（关闭）运行，用 action=on 重建。'] : []),
        '闲时整理（dreaming）：' + (enabled ? '已开启' : '已关闭'),
        '开关来源：' + source,
        '触发：每次 turn/end 后空闲 ' + dreamingCfg.idleDelaySeconds + ' 秒；冷却 ' + dreamingCfg.minIntervalMinutes + ' 分钟；单次最多 ' + dreamingCfg.maxNotes + ' 条',
        '清理：' + (dreamingCfg.ai === false ? '仅启发式（不做 AI 判断）' : (dreamGenerate ? 'AI 判断废话/断网重复/被纠正的错误结论后 retire（只动 pin=0、hits=0、未被取代、创建 ≥7 天的节点；action=retired 可看、restore 可恢复）' : 'AI 未就绪（未配置模型路由）')) + '；扫描上限 ' + (dreamingCfg.maxScanNodes ?? 60) + ' 条、单次最多 retire ' + (dreamingCfg.maxRetirePerRun ?? 20) + ' 条；retired 30 天后会被清理',
        '自动执行：' + (dreamingCfg.autoApply ? '开启（空闲到期自动 apply）' : '关闭（空闲不自动改库，只能手动 run）'),
        '上次整理：' + (state.lastRunAt || '从未') + (remain ? '（冷却中，约 ' + Math.ceil(remain / 60000) + ' 分钟后可再跑）' : ''),
        '上次结果：' + (state.lastResult ? JSON.stringify(state.lastResult) : '从未执行'),
        '只新增 digest 笔记，不删改既有记忆；action=run 默认 dry-run，apply=true 才写盘。',
      ].join('\n')
    }
    if (action === 'on' || action === 'off') {
      await writeDreamingState({ enabled: action === 'on' })
      return '闲时整理已' + (action === 'on' ? '开启' : '关闭') + '（已写入 DREAMING.json，立即生效）。' +
        (action === 'on' ? '\n开启后每次 turn/end 后空闲 ' + dreamingCfg.idleDelaySeconds + ' 秒触发一次；只新增 digest，不删改既有记忆。' : '')
    }
    if (action === 'run') {
      const out = await runDreaming({ apply: args.apply === true, force: args.force === true, trigger: 'manual', agent: exec?.agent ?? null })
      return JSON.stringify(out, null, 2)
    }
    if (action === 'retired') {
      // 以库里真实的 state=retired 为准（restore 之后不能再列出），历史记录只作兜底。
      if (dreamListRetired) {
        const listed = await dreamListRetired(exec?.agent ?? null)
        if (listed && listed.ok === false) return '列取失败：' + (listed.reason || '未知原因') + '\n[err:E_INTERNAL]'
        const rows = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.rows) ? listed.rows : [])
        if (!rows.length) return '当前没有 retired 节点。'
        return JSON.stringify({ retired: rows }, null, 2)
      }
      const state = await readDreamingState()
      const details = state.lastResult?.cleanup?.details ?? []
      if (!details.length) return '最近一次整理没有 retire 任何节点。'
      return JSON.stringify({ at: state.lastRunAt ?? null, retired: details }, null, 2)
    }
    if (action === 'restore') {
      if (dreamingInFlight) return '恢复失败：闲时整理正在运行，请稍后再试。\n[err:E_BUSY]'
      const ids = Array.isArray(args.ids) ? args.ids.map(String).filter(Boolean) : []
      if (!ids.length) return '恢复失败：请传 ids 数组（可用 action=retired 查看）。\n[err:E_ARG]'
      if (!dreamRestore) return '恢复失败：当前环境没有可用的图谱恢复器。\n[err:E_INTERNAL]'
      let changed = 0
      try {
        changed = Number(await withDreamingRunLock(() => dreamRestore(exec?.agent ?? null, ids))) || 0
      } catch (e) {
        if (e && e.code === 'E_LOCK') return '恢复失败：闲时整理正在运行，请稍后再试。\n[err:E_BUSY]'
        throw e
      }
      return '已恢复 ' + changed + ' 个节点（state=active）；未被恢复的 id 可能不存在、本来就不是 retired，或已被取代。'
    }
    return '未知 action：必须是 status / on / off / run / retired / restore。\n[err:E_ARG]'
  } catch (e) {
    return failMessage('E_INTERNAL', errText(e))
  }
}

/**
 * 分级与回收（tier + GC）。
 *
 * 只做两件事：把节点按 kind 分成高/中/低三层让人看见；把长期没人用的低层节点标为 retired。
 * 回收复用 dreaming 的可逆机制（state='retired'，soul_recall 仍能找回，restore 可恢复），
 * 与 dreaming 共用一把运行锁，避免两个 writer 同时改同一批节点。
 */
async function tierTool(args = {}, exec = null, hooks = {}) {
  const action = typeof args.action === 'string' ? args.action : 'status'
  const { graphNodes = null, retireNodes = null, restoreNodes = null } = hooks
  const agent = exec?.agent ?? null
  try {
    if (action === 'status' || action === 'collect') {
      if (!graphNodes) return failMessage('E_INTERNAL', '当前环境没有可用的会话图谱。')
      const nodes = await graphNodes(agent)
      if (!Array.isArray(nodes)) return failMessage('E_INTERNAL', '会话图谱不可用。')
      const counts = tierCounts(nodes)
      // The retire SQL also demands 7 days, so a lower override would preview candidates that
      // the collector then refuses to touch. Clamp both at the same floor.
      const minAgeDays = Number.isFinite(args.minAgeDays) ? Math.max(7, Math.floor(args.minAgeDays)) : null
      const candidates = collectionCandidates(nodes, minAgeDays == null ? {} : { minAgeDays })
      if (action === 'status') {
        const rows = candidates.slice(0, 20).map(n => '- [' + n.id + '] ' + n.kind + ' · ' + Math.floor(n.ageDays) + ' 天 · ' + n.claim)
        return [
          '记忆分级：' + tierSummary(counts, candidates.length),
          '判定：约束/钉住 → 🔴；决策/进度 → 🟡；产物/索引/其他 → 🟢',
          candidates.length
            ? '可回收（🟢 层、无人命中、≥' + (minAgeDays ?? 90) + ' 天）：' + candidates.length + ' 条\n' + rows.join('\n') + (candidates.length > 20 ? '\n…还有 ' + (candidates.length - 20) + ' 条' : '')
            : '当前没有可回收节点。',
          '回收只是标记 retired（可逆），不会删除；action=collect apply=true 才执行，action=restore 可恢复。',
        ].join('\n')
      }
      // collect：默认 dry-run，与 memory_dreaming 的 run 保持一致。
      if (args.apply !== true) {
        return [
          '回收预演（dry-run，未改动任何节点）：',
          '分级：' + tierSummary(counts, candidates.length),
          candidates.length
            ? candidates.slice(0, 50).map(n => '- [' + n.id + '] ' + n.kind + ' · ' + Math.floor(n.ageDays) + ' 天 · ' + n.claim).join('\n')
            : '没有候选。',
          '确认执行请传 apply=true。',
        ].join('\n')
      }
      if (!retireNodes) return failMessage('E_INTERNAL', '当前环境没有可用的图谱回收器。')
      if (!candidates.length) return '没有可回收的节点，未做任何改动。'
      if (dreamingInFlight) return '回收失败：闲时整理正在运行，请稍后再试。\n[err:E_BUSY]'
      let changed = 0
      try {
        changed = Number(await withDreamingRunLock(() => retireNodes(agent, candidates.map(n => n.id)))) || 0
      } catch (e) {
        if (e && e.code === 'E_LOCK') return '回收失败：闲时整理正在运行，请稍后再试。\n[err:E_BUSY]'
        throw e
      }
      return '已回收 ' + changed + ' 个节点（state=retired，可逆）。\naction=restore 可恢复；soul_recall 仍能找回这些节点。'
    }
    if (action === 'restore') {
      if (!restoreNodes) return failMessage('E_INTERNAL', '当前环境没有可用的图谱恢复器。')
      const ids = Array.isArray(args.ids) ? args.ids.map(String).filter(Boolean) : []
      if (!ids.length) return failMessage('E_ARG', '恢复失败：请传 ids 数组（可用 memory_tier action=status 或 memory_dreaming action=retired 查看）。')
      if (dreamingInFlight) return '恢复失败：闲时整理正在运行，请稍后再试。\n[err:E_BUSY]'
      let changed = 0
      try {
        changed = Number(await withDreamingRunLock(() => restoreNodes(agent, ids))) || 0
      } catch (e) {
        if (e && e.code === 'E_LOCK') return '恢复失败：闲时整理正在运行，请稍后再试。\n[err:E_BUSY]'
        throw e
      }
      return '已恢复 ' + changed + ' 个节点（state=active）。未被恢复的 id 可能不存在、本来就不是 retired，或已被取代。'
    }
    return '未知 action：必须是 status / collect / restore。\n[err:E_ARG]'
  } catch (e) { return failMessage('E_INTERNAL', errText(e)) }
}

async function questionTool(args = {}, exec = null) {
  const session = exec?.agent?.session;
  if (!session) return failMessage('E_ARG', '拿不到当前会话，问题账本需要在会话里用。');
  const scope = projectScope(session);
  const action = typeof args.action === 'string' ? args.action : 'list';
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  try {
    if (action === 'open') {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text) return failMessage('E_ARG', '开问题时 text 不能为空。');
      const event = await openQuestion({ scope, text, owner: typeof args.owner === 'string' ? args.owner : '' });
      return '已记下未闭合问题 [' + event.id + ']：' + event.text +
        '\n后面用 memory_question touch / close / abandon 更新状态；它不会进入普通记忆注入。';
    }
    if (action === 'list') {
      const all = args.all === true;
      const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : 20;
      const list = await listQuestions(scope, { all, limit });
      if (!list.length) return all ? '这个项目还没有记录过问题。' : '当前没有未闭合的问题。';
      return (all ? '问题账本（含已闭合/已放弃）：' : '未闭合问题（按最后触碰时间）：') + '\n' +
        list.map((q) => '- ' + questionLine(q)).join('\n');
    }
    if (!id) return failMessage('E_ARG', 'action=' + action + ' 需要提供 id。');
    if (action === 'touch') {
      await touchQuestion(scope, id);
      return '已更新 [' + id + '] 的最后触碰时间。';
    }
    if (action === 'close') {
      const conclusion = typeof args.conclusion === 'string' ? args.conclusion.trim() : '';
      if (!conclusion) return failMessage('E_ARG', '闭合问题时 conclusion 不能为空。');
      const target = (await listQuestions(scope, { all: true, limit: 100 })).find((q) => q.id === id);
      const event = await closeQuestion(scope, id, conclusion);
      let message = '已闭合 [' + id + ']：' + (target ? target.text : '') + '（' + event.at.slice(0, 10) + '）';
      if (args.remember !== false) {
        const title = '问题结论：' + String(target ? target.text : id).slice(0, 48);
        const note = await writeNote({
          title,
          content: '问题：' + String(target ? target.text : id) + '\n结论：' + conclusion + '\n问题 id：' + id + '\n闭合时间：' + event.at,
          tags: ['未闭合问题', '结论'],
        }, exec);
        const text = typeof note === 'string' ? note : (note && note.text) || '';
        message += text.includes('已保存归档记忆')
          ? '\n结论已写入归档：' + text
          : '\n账本已闭合，但结论没有写入归档：' + text;
      }
      return message;
    }
    if (action === 'abandon') {
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (!reason) return failMessage('E_ARG', '放弃问题时要写一句 reason。');
      await abandonQuestion(scope, id, reason);
      return '已放弃 [' + id + ']：' + reason + '\n不写归档，账本保留痕迹。';
    }
    return failMessage('E_ARG', 'action 只能是 open / list / touch / close / abandon。');
  } catch (e) { return failMessage('E_IO', '问题账本操作失败：' + errText(e)); }
}

async function checklistTool(args = {}, exec = null) {
  const session = exec?.agent?.session;
  if (!session) return failMessage('E_ARG', '拿不到当前会话，交付规格清单需要在会话里用。');
  const scope = projectScope(session);
  const action = typeof args.action === 'string' ? args.action : 'list';
  try {
    if (action === 'init') {
      const result = await initChecklist(scope, { reset: args.reset === true });
      return '已从模板初始化交付规格清单：共 ' + result.items.length + ' 项。用 memory_checklist check <id> 逐项核对。';
    }
    if (action === 'list') {
      const spec = await checklistSummary(scope);
      if (!spec.total) return '这个项目还没有清单。先 memory_checklist action=init 从模板初始化。';
      const all = args.all === true;
      const items = all ? spec.items : spec.items.filter((item) => !item.checked);
      if (!items.length) return '交付规格已全部核对（' + spec.done + '/' + spec.total + '）。';
      return (all ? '交付规格清单' : '未核交付规格') + '（已核 ' + spec.done + '/' + spec.total + '）：\n' +
        items.map((item) => '- [' + (item.checked ? 'x' : ' ') + '] [' + item.id + '] ' + item.text).join('\n');
    }
    if (action !== 'check' && action !== 'uncheck') return failMessage('E_ARG', 'action 只能是 init / list / check / uncheck。');
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return failMessage('E_ARG', 'action=' + action + ' 需要提供清单项 id。');
    await setChecklistItem(scope, id, action === 'check');
    const spec = await checklistSummary(scope);
    return (action === 'check' ? '已核 ' : '已取消 ') + '[' + id + ']（' + spec.done + '/' + spec.total + '）';
  } catch (e) { return failMessage('E_ARG', '交付规格清单操作失败：' + errText(e)); }
}
/**
 * 项目交接卡：显式工具，一次给出「做到哪 / 还差什么」。
 * 只返回标题、计数与摘要，不返回正文；不进每轮系统提示。
 */
async function handoffTool(args = {}, exec = null, { questions = false, checklists = false, reviewSummary = null } = {}) {
  const session = exec?.agent?.session;
  if (!session) return failMessage('E_ARG', '拿不到当前会话，交接卡需要在会话里用。');
  const scope = projectScope(session);
  const lines = ['项目交接卡（' + (session?.header?.cwd ? projectName(session.header.cwd) : '当前会话') + ' · ' + scope + '）'];
  const degraded = [];
  const why = (e) => String(e && e.message ? e.message : e || '不可用').slice(0, 60);

  try {
    // 新版笔记带 scope，只列本项目；老笔记没有 scope，按全局历史结论保留。
    const pick = (await loadIndex()).filter((n) => n && !n.missing && (!n.scope || n.scope === scope));
    const stamp = (n) => {
      const raw = n.updated || n.created || '';
      const num = typeof raw === 'number' ? raw : Date.parse(raw);
      return Number.isFinite(num) ? num : 0;
    };
    pick.sort((a, b) => stamp(b) - stamp(a) || String(b.id).localeCompare(String(a.id)));
    const notes = pick.slice(0, 3);
    if (notes.length) {
      const sensitiveOf = new Map();
      for (const n of notes) sensitiveOf.set(n.id, noteIsSensitive(n, (await readNoteCached(n.id)).meta));
      lines.push('- 最近结论：');
      for (const n of notes) lines.push('  - [' + n.id + '] ' + String(n.title || n.id).slice(0, 100) + (sensitiveOf.get(n.id) ? '（敏感）' : ''));
    }
  } catch (e) { degraded.push('归档索引 ' + why(e)); }

  try {
    const raw = readFileLoose(corePath());
    const sections = raw === null ? [] : parseCoreSections(raw).sections;
    if (sections.length) {
      lines.push('- 核心分节（末尾 3 个）：' + sections.slice(-3).map((s) => s.title).join(' / '));
    }
  } catch (e) { degraded.push('核心记忆 ' + why(e)); }

  if (questions) {
    try {
      const open = await listQuestions(scope, { limit: 1000 });
      if (open.length) {
        let oldest = Infinity;
        for (const item of open) {
          const at = Date.parse(item.lastTouch);
          if (Number.isFinite(at) && at < oldest) oldest = at;
        }
        const idle = Number.isFinite(oldest) ? Math.max(0, Math.floor((Date.now() - oldest) / 86400000)) : 0;
        lines.push('- 未闭合问题：' + open.length + ' 条' + (idle ? '（最久 ' + idle + ' 天没动；用 memory_question list 看）' : ''));
      }
    } catch (e) { degraded.push('问题账本 ' + why(e)); }
  }

  if (reviewSummary) {
    try {
      const review = await reviewSummary(exec?.agent ?? null);
      if (review && review.count > 0) {
        const at = Number(review.earliest);
        const date = at > 0 && at < 8.64e15 ? new Date(at).toISOString().slice(0, 10) : '';
        lines.push('- 待复核约束：' + review.count + ' 条' + (date ? '（最早记录于 ' + date + '）' : ''));
      }
    } catch (e) { degraded.push('复核清单 ' + why(e)); }
  }

  if (checklists) {
    try {
      const spec = await checklistSummary(scope);
      if (spec.total) {
        lines.push('- 交付规格：' + spec.done + '/' + spec.total + ' 已核' +
          (spec.done < spec.total ? '（用 memory_checklist list 看未核项）' : ''));
      }
    } catch (e) { degraded.push('交付规格清单 ' + why(e)); }
  }

  if (degraded.length) lines.push('- 读取不完整：' + degraded.join('；'));
  return lines.join('\n');
}

async function aliasesTool(args = {}) {
  const action = String(args.action || 'list');
  try {
    if (action === 'list') {
      const groups = await readAliases();
      if (!groups.length) return '别名表为空。用 memory_aliases action=add canonical=<规范词> aliases=<别名，逗号分隔> 添加。';
      return '别名表（' + groups.length + ' 组）：\n' + groups.map((g) => '- ' + g.canonical + ' ← ' + g.aliases.join('、')).join('\n') +
        '\n别名只用于一层检索扩展；命中会标注「别名命中」，不算原文证据。';
    }
    if (action === 'add') {
      const canonical = String(args.canonical || '').trim();
      const aliases = args.aliases;
      if (!canonical) return failMessage('E_ARG', 'add 需要 canonical。');
      if (!aliases) return failMessage('E_ARG', 'add 需要 aliases（字符串或数组）。');
      const groups = await addAlias(canonical, aliases);
      return '已保存别名组 ' + canonical + '（当前共 ' + groups.length + ' 组）。';
    }
    if (action === 'remove') {
      const canonical = String(args.canonical || '').trim();
      if (!canonical) return failMessage('E_ARG', 'remove 需要 canonical。');
      await removeAlias(canonical);
      return '已移除别名组 ' + canonical + '。';
    }
    return failMessage('E_ARG', 'action 只能是 list / add / remove。');
  } catch (e) { return failMessage('E_ARG', '别名表操作失败：' + errText(e)); }
}

async function conflictsTool(args = {}, exec = null, { conflictProvider = null } = {}) {
  if (!conflictProvider) return failMessage('E_UNAVAILABLE', '当前宿主没有提供图谱冲突扫描。');
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
  try {
    const pairs = (await conflictProvider(exec?.agent ?? null, { limit })) || [];
    if (!pairs.length) return '没有发现结构相近但数值或结论不同的活动记忆对。';
    return '疑似冲突（只提示，不自动取代；是否取代请用 memory_write supersedes 自己决定）：\n' + pairs.map((p) =>
      '- `' + p.a + '` ↔ `' + p.b + '`（' + p.kind + ' · ' + p.key + ' · ' + p.reason + '）').join('\n') +
      '\n候选按确定性规则生成，可能有误报；请用 memory_read 核对后再处理。';
  } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
}

export function registerCoreMemory(ctx, { graphSearch = null, graphStats = null, graphNodes = null, retrievalStats = null, coding = null, lessons = null, codegraph = null, bridge = null, dreaming = null, generate = null, retireNodes = null, restoreNodes = null, listRetiredNodes = null, sensitiveNodes = null, unsensitiveNode = null, auditSensitive = null, auditReview = null, conflictProvider = null, reviewSummary = null, questions = true, checklists = true, handoff = true, conflicts = true, aliases = true, core = true } = {}) {
  const bridgeCfg = bridge && typeof bridge === 'object' ? bridge : null
  dreamingCfg = { ...DREAMING_DEFAULTS, ...(dreaming && typeof dreaming === 'object' ? dreaming : {}) };
  setDreamGenerator(generate);
  setDreamRetireProvider(retireNodes);
  setDreamRestoreProvider(restoreNodes);
  setDreamRetiredListProvider(listRetiredNodes);
  // 核心记忆层可单独关闭（memory.enabled=false）：工具、注入节、风格路由、bootstrap 一起停，
  // 编码规范与踩坑记录层各有独立开关，不受影响。
  if (core) enqueue(async () => {
    await mkdir(notesDir(), { recursive: true });
    if (readFileSyncOrNull(corePath()) === null) {
      // 已经在 enqueue 队列里，不能再 enqueue（会自己等自己）；跨进程用文件锁即可。
      await withFileLock(corePath(), async () => {
        if (readFileSyncOrNull(corePath()) === null) await atomicWrite(corePath(), TEMPLATE);
      });
    }
    // 索引必须存在：没有索引时注入/检索都读不到归档。创建动作放进索引锁内，
    // 避免并发写被这份空索引覆盖。
    await withIndexLock(async () => {
      if (readFileSyncOrNull(indexPath()) === null) {
        await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: [] }, null, 2));
      }
    });
    // 索引与 notes/ 对账：补齐外部新增、标记文件缺失、收口墓碑。
    try { await reconcileIndex(); } catch { /* 对账失败不阻塞启动 */ }
    try { await snapshotMemory(); } catch (e) { console.error('dsh-soul-memory: 启动快照失败（不影响读写）：' + (e?.message ?? e)) }
  }).catch((e) => console.error('dsh-soul-memory: bootstrap failed', e));

  const defs = [
    {
      name: 'memory_mode',
      description: '会话级记忆开关（只影响当前这次对话，换新会话自动恢复）。三档：normal 正常读写；readonly 不写新记忆但仍能读到旧的；off 不写也不再主动带出旧记忆。用户说「这次别记」「关闭跨会话记忆」「临时聊聊」时调用 set off；说「恢复记忆」时调 set normal。',
      notes: '写 <DSH home>/memory/SESSION-MODES.json；只影响本会话；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['get', 'set'], description: 'get=查看；set=切换' },
          mode: { type: 'string', enum: ['normal', 'readonly', 'off'], description: 'set 时必填' },
          session: { type: 'string', description: '可选：会话 id' },
        },
        required: ['action'],
      },
      execute: (args, exec) => modeTool(args, exec),
    },
    {
      name: 'memory_write',
      description: '保存一条归档记忆（episodic note），跨所有会话持久。适用：用户偏好/纠正、项目决策、环境事实、重要结论等未来会话可能需要的内容。内容要自包含（未来会话看不到当前对话）；正文里 <private>…</private> 段会被整段摘掉再保存；需要写出处时用 evidence 绑定材料名/页码条款/短摘录。疑似重复时不会写入，会返回已有候选；确认要新增时带 force=true；若是修正某条旧记忆（而不是新增），带 supersedes=<旧 id>，旧条目会被标记为「已被取代」。',
      notes: '写入 <DSH home>/memory/notes/ 并更新索引；不调用模型、不花钱；来源会话与事件序号自动记录。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          title: { type: 'string', description: '简短标题（用于生成文件名与检索）' },
          content: { type: 'string', description: '记忆正文，自包含，可多行 Markdown' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选标签数组，便于检索' },
          topic: { type: 'string', enum: TOPICS, description: '可选主题：work/life/health/study/family/other；不传时按标题与正文自动判断' },
          force: { type: 'boolean', description: '已确认不是重复时传 true，跳过重复检查' },
          supersedes: { type: 'string', description: '可选：被这条新记忆取代的旧记忆 id（旧条目会被标记为已被取代，不删除）' },
          paths: { type: 'array', items: { type: 'string' }, description: '可选：这条记忆依据的文件路径；之后文件改了，memory_read 会提示「已过时」' },
          evidence: {
            type: 'array',
            description: '可选：1–8 条证据位置，只存文档名/页码条款/不超过 200 字的短摘录；绝对路径只留文件名',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                path: { type: 'string', description: '材料名或相对路径（必填）' },
                locator: { type: 'string', description: '页码/章节/条款，如“第 3 页 2.1 条”' },
                quote: { type: 'string', description: '短摘录，不超过 200 字；不要整段粘贴' },
                priority: { type: 'string', enum: EVIDENCE_PRIORITIES, description: 'confirmation=厂家确认函 / manual=说明书 / contract=合同 / negotiation=磋商文件 / other=其他' },
              },
              required: ['path'],
            },
          },
          session: { type: 'string', description: '可选：来源会话 id；不传时自动取当前会话' },
          seq: { type: 'integer', description: '可选：来源事件序号；不传时自动取当前会话最新序号' },
        },
        required: ['title', 'content'],
      },
      execute: (args, exec) => writeNote(args, exec),
    },
    {
      name: 'memory_core',
      description: '编辑核心记忆 MEMORY.md——它在每个会话的系统提示里常驻注入，务必保持精炼。action=append 在指定分节末尾追加要点；action=replace 用 text 整体替换指定分节；action=remove 删除指定分节。适合：用户画像/偏好、环境事实、项目约定这类需要"每次都记得"的长期信息。text 里的 <private>…</private> 段会被整段摘掉再写入。',
      notes: '直接改写 <DSH home>/memory/MEMORY.md，下一次模型组装即生效；内容常驻系统提示预算（建议 <3KB）；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['append', 'replace', 'remove'], description: 'append=追加到分节末尾；replace=整体替换分节；remove=删除分节' },
          section: { type: 'string', description: '分节名（MEMORY.md 里的 ## 标题），如：用户 / 环境 / 项目' },
          text: { type: 'string', description: '要写入的内容（append/replace 时必填）' },
        },
        required: ['action', 'section'],
      },
      execute: editCore,
    },
    {
      name: 'memory_search',
      description: '按关键词检索持久记忆：归档记忆（标题/标签/正文，按相关度+新鲜度排序），并在会话图谱里补一轮同类节点。需要回忆过往会话保存的细节时主动使用。',
      notes: '只读；先查归档索引，命中不足再补会话图谱；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          query: { type: 'string', description: '检索关键词，可多个（空格分隔）' },
          limit: { type: 'integer', description: '最多返回条数，默认 8' },
        },
        required: ['query'],
      },
      execute: (args, exec) => searchNotes(args, graphSearch, exec?.agent ?? null, bridgeCfg, aliases),
    },
    {
      name: 'memory_read',
      description: '按 id 读取一条归档记忆的完整内容。id 来自 memory_list / memory_search 的结果（或注入索引里的 [id]）。',
      notes: '只读；id 支持唯一前缀；依据的文件已被改动或缺失时，结果里会标注「已过时/缺失」。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string', description: '记忆 id（可带 .md 后缀；支持唯一前缀匹配）' } },
        required: ['id'],
      },
      execute: (args) => readNote(typeof args.id === 'string' ? args.id.trim() : ''),
    },
    {
      name: 'memory_list',
      description: '列出归档记忆（新→旧），可按标签过滤。用于浏览记忆库全貌。',
      notes: '只读；默认 15 条，只返回标题与元信息，不返回正文；不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          limit: { type: 'integer', description: '最多返回条数，默认 15' },
          tag: { type: 'string', description: '可选：只列带此标签的记忆' },
        },
        required: [],
      },
      execute: listNotes,
    },
    {
      name: 'memory_delete',
      description: '删除一条归档记忆：从索引移除并把文件改写为墓碑占位。用于清理过时或错误的记忆。',
      notes: '改写为墓碑占位，不物理删除（正文可能仍在备份/版本库里）；索引同步更新；不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string', description: '要删除的记忆 id' } },
        required: ['id'],
      },
      execute: (args) => deleteNote(typeof args.id === 'string' ? args.id.trim() : ''),
    },
    {
      name: 'memory_brief',
      description: '一次返回记忆索引与体检：核心记忆大小、归档目录（最近 8 条的标题/标签/日期/主题）、回复风格、快照、会话图谱规模与分级。判断"我记住了什么"时先调它，不要逐个工具试；它给的是目录，细节再用 memory_read。',
      notes: '只读；返回的是索引不是正文（正文从不自动注入）；不调用模型、不花钱。',
      parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      execute: (_args, exec) => brief(graphStats, exec?.agent ?? null, bridgeCfg, graphNodes, questions, reviewSummary, checklists),
    },
    {
      name: 'memory_doctor',
      description: '记忆体检：把「坏了谁会知道」变成能直接跑的检查——核心记忆预算、索引与 notes/ 对账、踩坑日志可解析、最近备份能打开、图谱可读、回收节点还在、billion-context 桥接；最后列出这台机器测不到的项。只读，不调用模型。',
      notes: '只读；只报告不修复、不写盘；不调用模型、不花钱；测不到的项会明说。',
      parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      execute: (_args, exec) => doctor(graphStats, exec?.agent ?? null, bridgeCfg, graphNodes, listRetiredNodes, retrievalStats),
    },
    {
      name: 'memory_tier',
      description: '记忆分级与回收：把会话图谱节点按 kind 分成 🔴 高（约束/钉住）、🟡 中（决策/进度）、🟢 低（产物/索引/其他），并列出长期无人命中的 🟢 节点。action=status 查看分级与可回收数；action=collect 预演（默认 dry-run，apply=true 才执行回收）；action=restore 恢复误回收的节点。回收只是标记 retired（可逆），不删除。',
      notes: '只读优先；collect 默认 dry-run，apply=true 才写库；回收后 30 天内可 restore 恢复，超过 30 天可能被清理（soul_recall 仍可找回）；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['status', 'collect', 'restore'], description: 'status=看分级与可回收候选；collect=执行/预演回收；restore=恢复误回收的节点' },
          apply: { type: 'boolean', description: 'action=collect 时是否真正回收；默认 false（只预演）' },
          minAgeDays: { type: 'integer', description: '回收门槛：节点至少存在多少天（最低 7，默认 90）' },
          ids: { type: 'array', items: { type: 'string' }, description: 'action=restore 时要恢复的节点 id（来自 status 或 memory_dreaming action=retired）' },
        },
        required: ['action'],
      },
      execute: (args, exec) => tierTool(args, exec, { graphNodes, retireNodes, restoreNodes }),
    },
    {
      name: 'memory_sensitive',
      description: '管理「敏感」标记：list 列出被标敏感的归档笔记与图谱节点（只给标题/类别，不露正文）；pending 列出带「请复核」原因的条目；confirm 确认保留（只记复核账，不改标记）；unsensitive 按 id 撤销一条，撤销后重新进入注入与检索，并写审计。',
      notes: 'list/pending 只读；confirm 追加复核账本并写审计；unsensitive 改写笔记 front-matter 或图谱节点位，并写 ledger；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'pending', 'confirm', 'unsensitive'], description: 'list=看被标记的条目；pending=看待复核；confirm=确认保留；unsensitive=撤销一条' },
          id: { type: 'string', description: 'action=confirm/unsensitive 的笔记 id 或图谱节点 id（unsensitive 支持唯一前缀）' },
        },
        required: ['action'],
      },
      execute: (args, exec) => sensitiveTool(args, exec, { sensitiveNodes, unsensitiveNode, auditSensitive, auditReview }),
    },
    {
      name: 'memory_backup',
      description: '记忆备份与搬家：把记忆目录里可读的那部分（核心记忆、编码规范与待批、风格、踩坑教训、设置、归档笔记）打成一个 JSON 带走，换电脑或误删时用 import 放回。action=export 生成备份；action=list 看已有备份；action=import 预演或真正写入（默认只预演，file 只认备份目录里的文件名，用 list 看有哪些）。不备份 SQLite 图谱库——它是派生数据，可从这些文件重建。',
      notes: 'export 只读已知文件、不遍历整个目录；import 默认 dry-run，apply=true 才写，写前自动快照；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['export', 'list', 'import'], description: 'export=生成备份；list=列出已有备份；import=从备份恢复' },
          file: { type: 'string', description: 'action=import 时的备份文件名（先 list 拿）' },
          apply: { type: 'boolean', description: 'action=import 时是否真正写入；默认 false 只预演' },
        },
        required: ['action'],
      },
      async execute(args) {
        try {
          if (args.action === 'export') {
            const result = await exportBundle()
            return `已导出 ${result.files} 个文件（${(result.bytes / 1024).toFixed(1)} KB）：\n${result.path}`
          }
          if (args.action === 'list') {
            const rows = await listBackups()
            if (!rows.length) return '还没有备份。用 memory_backup action=export 生成一份。'
            return '备份列表（新→旧）：\n' + rows.map(row =>
              `- ${row.name}（${(row.bytes / 1024).toFixed(1)} KB，${row.mtime.slice(0, 16).replace('T', ' ')}）`).join('\n')
          }
          if (args.action === 'import') {
            if (!args.file) return '缺少 file：先用 action=list 拿到文件名。\n[err:E_ARG]'
            const bundle = await readBundle(args.file)
            const result = await importBundle(bundle, { apply: args.apply === true })
            const head = result.apply
              ? `已导入 ${result.written} 个文件${result.snapshot ? `（导入前快照：${result.snapshot}）` : ''}`
              : '预演（没有写入；加 apply=true 才执行）'
            // 导入只写文件；索引是衍生缓存，不重建的话换机后「导入成功却搜不到」。
            let indexNote = ''
            if (result.apply && result.written) {
              try {
                const rebuilt = await rebuildIndex({ persist: true })
                indexNote = `\n索引已按 notes/ 重建：${rebuilt.length} 条`
              } catch (e) {
                indexNote = `\n注意：索引重建失败（${errText(e)}），新导入的笔记可能检索不到`
              }
            }
            return `${head}\n新增 ${result.added.length} 个、覆盖 ${result.changed.length} 个、未变 ${result.same} 个，共 ${result.total} 个。${indexNote}`
          }
          return 'action 只能是 export / list / import\n[err:E_ARG]'
        } catch (error) {
          return '备份操作失败：' + (error?.message ?? String(error)) + '\n[err:E_IO]'
        }
      },
    },
    {
      name: 'memory_journal',
      description: '回合日志：按天记下「这一轮用户要了什么、写了几个记忆节点、产物落在哪」。回答「前几天在做什么」时用它，比翻会话原文快。action=read 读最近几天；action=list 看有哪些天的记录。',
      notes: '纯规则拼接、零模型调用；只记有落点的轮次（闲聊不记）；不写进归档索引，不占提示预算。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['read', 'list'], description: 'read=读内容；list=列日期' },
          days: { type: 'integer', description: 'action=read 时读最近几天，默认 7，最多 60' },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = String(args.action || 'read')
        if (action !== 'read' && action !== 'list') return 'action 只能是 read / list\n[err:E_ARG]'
        try {
          if (action === 'list') {
            const names = await readTurns({ days: 60 })
            if (!names.length) return '还没有回合日志。完成一轮有写入的任务后才会产生。'
            return '回合日志：\n' + names.map(row => '- ' + row.name).join('\n')
          }
          const rows = await readTurns({ days: Math.min(60, Number(args.days) || 7) })
          if (!rows.length) return '还没有回合日志。完成一轮有写入的任务后才会产生。'
          return rows.map(row => `## ${row.name}\n${row.text}`).join('\n')
        } catch (error) {
          return '读回合日志失败：' + (error?.message ?? String(error)) + '\n[err:E_IO]'
        }
      },
    },
    {
      name: 'persona',
      description: '读取或设置 AI 的回复风格（与 MEMORY.md 并列的持久偏好，注入每个会话的系统提示）。action=get 查看当前风格与全部预设；action=set 切换到某个预设；action=custom 写入自定义风格文本；action=disable 停用风格注入。仅在用户明确要求改变回复风格、或表达长期语气偏好时调用。',
      notes: '写入 <DSH home>/memory/PERSONA.md，下一次模型组装生效；不调用模型、不花钱。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'custom', 'disable'], description: 'get=查看；set=切预设；custom=写自定义；disable=停用' },
          preset: { type: 'string', description: 'action=set 时的预设 id，如 warm / concise / rigorous / humorous / gentle / default' },
          text: { type: 'string', description: 'action=custom 时的风格正文（建议 200 字内，上限 ' + MAX_CUSTOM_TEXT + ' 字符）' },
          enabled: { type: 'boolean', description: '可选：显式启用/停用风格注入；不传则保留当前启用状态' },
        },
        required: ['action'],
      },
      async execute(args) {
        const action = args.action;
        try {
          if (action === 'get') {
            const state = readPersona();
            const current = state.enabled
              ? (state.preset === 'custom' ? '自定义' : ((PRESETS.find((p) => p.id === state.preset) || {}).name || state.preset))
              : '（已停用）';
            return '当前回复风格：' + current +
              (state.enabled && state.preset === 'custom' && state.custom ? '（正文 ' + state.custom.length + ' 字符）' : '') +
              '\n生效文本：' + (buildPersonaText() || '（默认：不注入风格指令）') +
              '\n\n可选预设：\n' + PRESETS.map((p) => '- ' + p.id + '（' + p.name + '）：' + p.summary).join('\n') +
              '\n\n提示：改动将在下一次模型组装时生效。';
          }
          if (action === 'disable' && typeof args.enabled === 'boolean' && args.enabled) {
            return failMessage('E_ARG', '设置失败：action=disable 与 enabled=true 冲突，请改用 action=set。');
          }
          if (action === 'disable') {
            return await enqueue(() => withFileLock(personaPath(), async () => {
              const cur = readPersona();
              await atomicWrite(personaPath(), renderPersonaFile({ enabled: false, preset: cur.preset, custom: cur.custom }));
              return '已停用回复风格注入（预设选择「' + cur.preset + '」已保留，重新启用即可恢复）。';
            }));
          }
          if (action !== 'set' && action !== 'custom') {
            return '设置失败：action 必须是 get / set / custom / disable。\n[err:E_ARG]';
          }
          const wantPreset = action === 'custom' ? 'custom' : (typeof args.preset === 'string' ? args.preset.trim() : '');
          // 显式传了 preset 却是空白：这是参数错误，不能当成「只改 enabled」静默成功。
          if (action === 'set' && typeof args.preset === 'string' && !wantPreset) {
            return failMessage('E_ARG', '设置失败：preset 不能为空。可用预设：' + PRESETS.map((p) => p.id).join(' / '));
          }
          // set 允许只改启用状态（preset 继承当前值）；既没 preset 也没 enabled 才是参数错误。
          if (action === 'set' && !wantPreset && typeof args.enabled !== 'boolean') {
            return failMessage('E_ARG', '设置失败：action=set 需要提供 preset 或 enabled。可用预设：' + PRESETS.map((p) => p.id).join(' / '));
          }
          const patch = { preset: wantPreset };
          if (action === 'custom') patch.custom = typeof args.text === 'string' ? args.text : '';
          return await enqueue(() => withFileLock(personaPath(), async () => {
            const cur = readPersona();
            // 只有 action=custom 才把 custom 当显式入参；切预设时继承的旧正文可能超过 4000 字，
            // 不能塞进 patch 让校验把它当新写入拒掉（否则 6000 字的用户永远切不了预设）。
            // enabled 显式优先；不传时保留当前状态（set 不再静默启用，custom 也不再硬编码 true）。
            const wantEnabled = typeof args.enabled === 'boolean' ? args.enabled : cur.enabled;
            const incoming = action === 'custom'
              ? { enabled: wantEnabled, preset: 'custom', custom: patch.custom }
              : patch.preset ? { enabled: wantEnabled, preset: patch.preset } : { enabled: wantEnabled };
            const check = normalizePersonaInput(incoming, cur);
            if (!check.ok) return '设置失败：' + check.error + '\n[err:E_ARG]';
            await atomicWrite(personaPath(), renderPersonaFile(check.value));
            const preset = PRESETS.find((p) => p.id === check.value.preset);
            const label = preset ? preset.name : check.value.preset;
            return check.value.enabled
              ? '已切换回复风格为「' + label + '」。已在后续模型组装中生效。'
              : '已保存预设「' + label + '」，但风格注入仍处于停用状态（enabled: false），当前不会注入；需要时传 enabled=true 或在设置页重新启用。';
          }));
        } catch (e) { return failMessage('E_INTERNAL', errText(e)); }
      },
    },
    {
      name: 'memory_dreaming',
      description: '闲时整理（dreaming）：可选开关。开启后把近期决策/约束/重复进度聚成 digest 笔记；配置了模型路由时，还会用 AI 判断哪些记忆是废话、断网重试造成的重复、已被纠正的错误结论，并把它们 retire（可逆，soul_recall 仍可找回；不删原始日志与笔记）。默认关闭；action=status 查看，on/off 切换，run 手动执行（默认只列候选，apply=true 才写盘，force=true 忽略冷却）。',
      notes: 'status/on/off/retired/restore 不花钱；run 默认 dry-run，apply=true 才写盘；仅当配置了 dreaming 或顶层模型路由时才调用模型（花钱）；retire 可逆，不删原始日志。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['status', 'on', 'off', 'run', 'retired', 'restore'], description: 'status=查看；on/off=开关；run=执行一次；retired=列出库里当前仍为 retired 的节点（restore 后消失）；restore=恢复误 retire 的节点' },
          apply: { type: 'boolean', description: 'action=run 时是否写盘；默认 false（dry-run）' },
          force: { type: 'boolean', description: 'action=run 时忽略冷却时间' },
          ids: { type: 'array', items: { type: 'string' }, description: 'action=restore 时要恢复的节点 id（来自 action=retired）' },
        },
        required: ['action'],
      },
      execute: (args, exec) => dreamingTool(args, exec),
    },
    ...(questions ? [{
      name: 'memory_question',
      description: '未闭合问题账本：管理「还没想完的事」（等厂家回函、待复核资质、等临床反馈），让它们有账可查，又不会被当成已成立的事实参与记忆注入。action=open 开一条；touch 表示还惦记着并更新最后触碰时间；close 附结论闭合，默认同时把结论写成归档笔记；abandon 附原因放弃（不写归档，账本留痕）；list 按最后触碰时间列未闭合问题，all=true 连已闭合/已放弃一起看。',
      notes: '写入 <DSH home>/memory/QUESTIONS.jsonl（追加事件、按 scope 隔离）；不进入系统提示；不调用模型、不花钱；memory.questions=false 时不注册本工具、也不建账本文件。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['open', 'list', 'touch', 'close', 'abandon'], description: 'open=开一条；list=看清单；touch=更新最后触碰；close=带结论闭合；abandon=带原因放弃' },
          text: { type: 'string', description: 'action=open：悬而未决的是什么' },
          owner: { type: 'string', description: 'action=open：可选，负责人或等待对象' },
          id: { type: 'string', description: 'action=touch/close/abandon：问题 id' },
          conclusion: { type: 'string', description: 'action=close：结论' },
          reason: { type: 'string', description: 'action=abandon：放弃原因' },
          remember: { type: 'boolean', description: 'action=close：是否把结论写成归档笔记，默认 true' },
          all: { type: 'boolean', description: 'action=list：true 时连已闭合/已放弃一起列，默认只看未闭合' },
          limit: { type: 'integer', description: 'action=list：最多几条，默认 20' },
        },
        required: ['action'],
      },
      execute: (args, exec) => questionTool(args, exec),
    }] : []),
    ...(checklists ? [{
      name: 'memory_checklist',
      description: '交付规格核对清单：按项目记下磋商文件的硬性交付要求（连续页码、胶装成册、一正二副等），逐项核对。action=init 从模板初始化；list 看全部与已核数；check/uncheck 按 id 勾选。它只记核对进度，不做自动合规判定。',
      notes: '写入 <DSH home>/memory/CHECKLISTS.jsonl（按 scope 隔离）；模板读 <DSH home>/memory/CHECKLISTS.template.json，没有模板时用内置 5 项；不进入系统提示；不调用模型、不花钱；memory.checklists=false 时不注册本工具、也不建文件。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['init', 'list', 'check', 'uncheck'], description: 'init=从模板初始化；list=看清单；check=标记已核；uncheck=取消已核' },
          id: { type: 'string', description: 'action=check/uncheck：清单项 id（如 c1）' },
          reset: { type: 'boolean', description: 'action=init：已有清单时是否按模板重建，默认 false' },
          all: { type: 'boolean', description: 'action=list：true 时连已核项一起列，默认只列未核项' },
        },
        required: ['action'],
      },
      execute: (args, exec) => checklistTool(args, exec),
    }] : []),
    ...(handoff ? [{
      name: 'memory_handoff',
      description: '项目交接卡：显式调用时一次性返回当前项目的最近结论标题、核心分节、未闭合问题、待复核约束与交付规格完成度。只给标题与计数，不给正文；不进入每轮系统提示，不调用模型、不花钱。',
      notes: '只读；按当前项目 scope 隔离；memory.handoff=false 时不注册本工具。',
      parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      execute: (_args, exec) => handoffTool({}, exec, { questions, checklists, reviewSummary }),
    }] : []),
    ...(conflicts ? [{
      name: 'memory_conflicts',
      description: '列出当前项目里结构相近、但数值或结论不同的活动记忆对。确定性规则，只列候选与原因，不自动取代、不删改任何记忆；是否取代由用户核对后决定。不进入每轮系统提示，不调用模型、不花钱。',
      notes: '只读；输出只有 id、类别、结构键与冲突规则名，不含正文；memory.conflicts=false 时不注册本工具。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { limit: { type: 'integer', description: '最多列几对，默认 20，上限 100' } },
        required: [],
      },
      execute: (args, exec) => conflictsTool(args, exec, { conflictProvider }),
    }] : []),
    ...(aliases ? [{
      name: 'memory_aliases',
      description: '维护领域别名表（术语/型号/厂商/英文名/俗称）：list 查看，add 增加一组，remove 删除一组。检索时只做一层扩展并标注「别名命中」，不参与证据等级判定；别名表损坏时自动回落空表。',
      notes: '写入 <DSH home>/memory/ALIASES.json；memory.aliases=false 时不注册本工具，检索行为与关闭时一致。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'list/add/remove' },
          canonical: { type: 'string', description: 'add/remove：规范词' },
          aliases: { type: 'string', description: 'add：逗号分隔的别名，如 patient monitor,ePM10M,监护仪' },
        },
        required: ['action'],
      },
      execute: (args) => aliasesTool(args),
    }] : []),
  ];

  if (core) for (const def of defs) {
    ctx.tools.register({
      name: def.name,
      description: withNotes(def.description, def.notes),
      parameters: def.parameters,
      output: outputText,
      execute: def.execute,
    });
  }

  if (core) ctx.systemPrompt.section({
    name: 'dsh-soul-memory:recall',
    order: 60,
    // 记忆正文可能包含 {{...}}；关掉模板插值，避免用户内容被当成提示模板执行。
    interpolate: false,
    text: () => buildSectionText(),
  });

  // 归档索引单独一节：写一条笔记只重建这一节，recall 的缓存前缀不受影响。
  if (core) ctx.systemPrompt.section({
    name: 'dsh-soul-memory:notes',
    order: 936,
    interpolate: false,
    text: () => buildNotesText(),
  });

  // 设置页读写接口：风格页经同源 fetch 调用。webServer 是可选依赖。
  if (core) ctx.inject(['webServer'], (c) => {
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-soul-memory/persona',
      async handler(req, res) {
        const sendJson = (code, payload) => {
          try {
            const body = JSON.stringify(payload);
            res.statusCode = code;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            // 风格设置属于个人数据，禁止任何缓存。
            res.setHeader('cache-control', 'no-store');
            res.end(body);
          } catch { /* 响应已发出时忽略 */ }
        };
        try {
          // 与设置页共用同一份守卫（src/memory/web-guard.js）：方法 → 回环 Host → 同源 Origin →
          // 自定义头 →（POST）JSON。以前这里是自己抄的一份，抄漏了写令牌，就成了唯一缺口。
          if (!guard(req, res, req.method === 'POST')) return;
          // 写操作要令牌：PERSONA.md 会注入每一个会话，不能只靠「本机」当前提。
          if (req.method === 'POST' && !requireToken(req, res)) return;
          if (req.method === 'POST') {
            const bodyRes = await readBody(req);
            if (bodyRes.tooLarge) { sendJson(413, { error: '请求体过大（上限 16KB）' }); return; }
            const patch = safeJson(bodyRes.body || '{}', null);
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
              sendJson(400, { error: '请求体必须是 JSON 对象' });
              return;
            }
            // 只接受已知字段且类型正确：拼错的字段名（presett）静默 200 会让调用方以为生效了。
            const ALLOWED_FIELDS = new Set(['preset', 'custom', 'enabled']);
            for (const [key, value] of Object.entries(patch)) {
              if (!ALLOWED_FIELDS.has(key)) { sendJson(400, { error: '不支持的字段：' + key }); return; }
              if (key === 'custom' && typeof value !== 'string') { sendJson(400, { error: 'custom 必须是字符串' }); return; }
              if (key === 'preset' && typeof value !== 'string') { sendJson(400, { error: 'preset 必须是字符串' }); return; }
              if (key === 'enabled' && typeof value !== 'boolean') { sendJson(400, { error: 'enabled 必须是布尔值' }); return; }
            }
            if (typeof patch.preset === 'string' && !patch.preset.trim()) {
              sendJson(400, { error: 'preset 不能为空' });
              return;
            }
            if (Object.keys(patch).length === 0) {
              res.setHeader('cache-control', 'no-store');
              res.statusCode = 204;
              res.end();
              return;
            }
            const result = await enqueue(() => withFileLock(personaPath(), async () => {
              const cur = readPersona();
              const check = normalizePersonaInput(patch, cur);
              if (!check.ok) return { ok: false, error: check.error };
              await atomicWrite(personaPath(), renderPersonaFile(check.value));
              return { ok: true, persona: readPersona() };
            }));
            if (!result.ok) { sendJson(400, { error: result.error }); return; }
            sendJson(200, { persona: result.persona, presets: listPresets(), maxCustom: MAX_CUSTOM_TEXT });
            return;
          }
          sendJson(200, { persona: readPersona(), presets: listPresets(), maxCustom: MAX_CUSTOM_TEXT });
        } catch (error) {
          // 校验失败是 400；写盘失败/内部异常必须 500，否则设置页会把"服务器写不进去"显示成"参数不对"。
          console.error('dsh-soul-memory: 风格接口内部错误', error);
          sendJson(500, { error: '服务器内部错误：' + ((error && error.message) ? error.message : String(error)) });
        }
      },
    }), 'dsh-soul-memory: persona settings route');
  });

  // 编码规范层：独立的 section（order 61），与 MEMORY.md 的预算互不挤占。
  try {
    registerCodingRules(ctx, coding ?? {});
  } catch (e) {
    console.error('dsh-soul-memory: 编码规范层注册失败', e);
  }

  // 自动踩坑记录：工具报错后同会话恢复时记一条，注入 order 62 的 section。
  try {
    registerLessons(ctx, lessons ?? {});
  } catch (e) {
    console.error('dsh-soul-memory: 踩坑记录层注册失败', e);
  }

  // 只读评审 brief：把「让新上下文挑毛病」固化成一段可直接派发的提示（review_brief）。
  try {
    registerReview(ctx);
  } catch (e) {
    console.error('dsh-soul-memory: 评审 brief 注册失败', e);
  }

  // 代码知识图谱：两个只读工具（code_explore / code_impact），按需调用，不进系统提示。
  // 没装 SDK 或仓库没索引时由工具自己说明怎么处理，不影响插件启动。
  try {
    registerCodeGraph(ctx, codegraph ?? {});
  } catch (e) {
    console.error('dsh-soul-memory: 代码图谱层注册失败', e);
  }

  console.log('dsh-soul-memory: 核心记忆层已激活，记忆库 ' + memoryPath());
}
