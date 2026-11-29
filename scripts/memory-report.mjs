// 离线记忆体检报告：只读、独立脚本、不注册工具、零固定 token。
//
// 输出人能读懂的 md 统计：规模、分级、孤儿、重复候选、冷记忆、过期约束、待复核敏感项。
// 只列 id / 标题 / 日期 / 原因，不写任何正文、摘录或 span；不修改数据库与索引。
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { projectScope } from '../src/util.js';
import { listQuestions } from '../src/questions.js';
import { noteIsSensitive } from '../src/note-sensitivity.js';
import { reviewedIds } from '../src/sensitive-review.js';
import { tierCounts } from '../src/tiering.js';
import { atomicWrite, memoryPath } from '../src/memory/util.js';

const DAY = 86400000;
const MAX_LINES = 20;

function parseArgs(argv) {
  const out = { db: null, scope: null, cwd: process.cwd(), out: null, label: '', staleDays: 90, questionsFile: null, notesFile: null, reviewsFile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--scope') out.scope = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--label') out.label = argv[++i];
    else if (a === '--stale-days') out.staleDays = Number(argv[++i]);
    else if (a === '--questions-file') out.questionsFile = argv[++i];
    else if (a === '--notes-file') out.notesFile = argv[++i];
    else if (a === '--reviews-file') out.reviewsFile = argv[++i];
    else throw new Error('不认识的参数：' + a);
  }
  if (!Number.isFinite(out.staleDays) || out.staleDays < 0) throw new Error('--stale-days 需要 ≥0 的数字');
  return out;
}

function filesFor(dbPath) {
  const normalized = String(dbPath ?? '').replace(/\\/g, '/');
  const match = /^(.*)\/dsh-soul\/[^/]+\/evolve\.sqlite$/.exec(normalized);
  if (!match) return { home: null, questions: null, notes: null, reviews: null };
  return {
    home: match[1],
    questions: join(match[1], 'memory', 'QUESTIONS.jsonl'),
    notes: join(match[1], 'memory', 'index.json'),
    reviews: join(match[1], 'memory', 'SENSITIVE_REVIEWS.jsonl'),
  };
}

function dateOf(ms, now) {
  const at = Number(ms);
  if (!(at > 0 && at < 8.64e15)) return '';
  return new Date(Math.min(at, now)).toISOString().slice(0, 10);
}

function shortList(items, max = MAX_LINES) {
  const shown = items.slice(0, max);
  const tail = items.length > shown.length ? `\n（还有 ${items.length - shown.length} 条，本报告只列前 ${max} 条）` : '';
  return shown.length ? shown.map((s) => '- ' + s).join('\n') + tail : '（无）';
}

function frontMatterReason(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!block) return '';
  const line = /^sensitiveReason:\s*(.+?)\s*$/m.exec(block[1]);
  return line ? line[1] : '';
}

async function readNotes(file) {
  if (!file || !existsSync(file)) return [];
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    const notes = Array.isArray(parsed?.notes) ? parsed.notes : [];
    const dir = join(dirname(file), 'notes');
    return await Promise.all(notes.map(async (note) => {
      if (!note || typeof note.id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(note.id)) return note;
      const mdPath = join(dir, note.id + '.md');
      if (!existsSync(mdPath)) return note;
      let text = '';
      try { text = await readFile(mdPath, 'utf8'); } catch { return note; }
      const reason = note.sensitiveReason || frontMatterReason(text);
      return { ...note, sensitive: noteIsSensitive(note, text), ...(reason ? { sensitiveReason: reason } : {}) };
    }));
  } catch { return []; }
}

/** 生成 Markdown，不写文件；now 可注入以保证两次输出一致。 */
export async function buildReport({
  dbPath, scope, now = Date.now(), label = '', staleDays = 90,
  questionsFile = null, notesFile = null, reviewsFile = null,
}) {
  if (!dbPath) throw new Error('缺少 dbPath');
  if (!scope) throw new Error('缺少 scope');
  const derived = filesFor(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let raw;
  try {
    // 只读打开不能迁移 schema：老库缺列时少读字段，不能因为报告把库弄坏。
    const columns = db.prepare('PRAGMA table_info(node)').all().map((c) => c.name);
    const hasSensitive = columns.includes('sensitive');
    const hasReason = columns.includes('sensitive_reason');
    const select = 'SELECT id, kind, state, pin, valid_to, recorded_at, seen, hits, hash' +
      (hasSensitive ? ', sensitive' : '') + (hasReason ? ', sensitive_reason AS sensitiveReason' : '') +
      ' FROM node WHERE scope=?';
    raw = {
      schema: db.prepare('PRAGMA user_version').get()?.user_version ?? null,
      nodes: db.prepare(select).all(scope).map((n) => ({ ...n, sensitive: hasSensitive ? Boolean(n.sensitive) : false })),
      edges: db.prepare('SELECT src, dst, rel FROM edge WHERE scope=?').all(scope),
    };
  } finally { db.close(); }

  const nodes = raw.nodes;
  const active = nodes.filter((n) => n.state === 'active' && n.valid_to == null);
  const edges = raw.edges;
  const linked = new Set();
  for (const edge of edges) { linked.add(edge.src); linked.add(edge.dst); }
  const orphans = active.filter((n) => !linked.has(n.id));

  const byHash = new Map();
  for (const node of active) {
    if (!node.hash) continue;
    if (!byHash.has(node.hash)) byHash.set(node.hash, []);
    byHash.get(node.hash).push(node.id);
  }
  const duplicates = [...byHash.values()].filter((ids) => ids.length > 1);

  const coldCutoff = now - 90 * DAY;
  const cold = active
    .filter((n) => !n.hits && (!Number(n.seen) || Number(n.seen) < coldCutoff))
    .sort((a, b) => Number(a.seen || 0) - Number(b.seen || 0));

  const staleCutoff = staleDays > 0 ? now - staleDays * DAY : Infinity;
  const stale = active
    .filter((n) => n.kind === 'constraint' && !n.sensitive && Number(n.recorded_at) > 0 && Number(n.recorded_at) < staleCutoff)
    .sort((a, b) => Number(a.recorded_at) - Number(b.recorded_at));

  const done = await reviewedIds(scope, reviewsFile || derived.reviews || memoryPath('SENSITIVE_REVIEWS.jsonl'));
  const needsReview = (reason) => String(reason || '').includes('请复核');
  const pendingNodes = nodes.filter((n) => n.sensitive && needsReview(n.sensitiveReason) && !done.has(n.id));
  const notes = await readNotes(notesFile || derived.notes);
  const pendingNotes = notes.filter((n) => n.sensitive && needsReview(n.sensitiveReason) &&
    (!n.scope || n.scope === scope) && !done.has(n.id));

  const openQuestions = await listQuestions(scope, {
    all: false, limit: 1000, file: questionsFile || derived.questions || memoryPath('QUESTIONS.jsonl'),
  });
  let oldestQuestion = Infinity;
  for (const q of openQuestions) {
    const at = Date.parse(q.lastTouch);
    if (Number.isFinite(at) && at < oldestQuestion) oldestQuestion = at;
  }

  const byKind = new Map();
  for (const node of nodes) byKind.set(node.kind, (byKind.get(node.kind) || 0) + 1);
  const tiers = tierCounts(active);

  const lines = [];
  lines.push('# 记忆体检报告');
  lines.push('');
  lines.push('- 生成时间：' + new Date(Math.min(now, 8.64e15)).toISOString());
  lines.push('- 项目：' + (label ? label + '（' + scope + '）' : scope));
  lines.push('- 数据库 schema：' + raw.schema);
  lines.push('- 节点：' + nodes.length + '（活跃 ' + active.length + '，已取代 ' + nodes.filter((n) => n.valid_to != null).length + '，已退役 ' + nodes.filter((n) => n.state === 'retired').length + '）');
  lines.push('- 边：' + edges.length + '；分级：高 ' + tiers.high + ' / 中 ' + tiers.medium + ' / 低 ' + tiers.low);
  lines.push('');
  lines.push('> 本报告只读且不修改数据库；只列 id、标题、日期与原因，不含正文、摘录或 span。');
  lines.push('');
  lines.push('## 分布');
  for (const [kind, count] of [...byKind.entries()].sort((a, b) => a[0].localeCompare(b[0]))) lines.push('- ' + kind + '：' + count);
  lines.push('');
  lines.push('## 孤儿节点（活跃但没有任何边）');
  lines.push(shortList(orphans.map((n) => '`' + n.id + '`（' + n.kind + '）')));
  lines.push('');
  lines.push('## 重复候选（hash 相同，未取代）');
  lines.push(shortList(duplicates.map((ids) => ids.length + ' 条：' + ids.slice(0, 6).map((id) => '`' + id + '`').join('、'))));
  lines.push('');
  lines.push('## 冷记忆（90 天未被命中且未被看到）');
  lines.push(shortList(cold.map((n) => '`' + n.id + '`（' + n.kind + '，最近 seen ' + (dateOf(n.seen, now) || '未知') + '）')));
  lines.push('');
  lines.push('## 过期约束（超过 ' + (staleDays > 0 ? staleDays + ' 天' : '关闭') + '）');
  lines.push(shortList(stale.map((n) => '`' + n.id + '`（记录于 ' + (dateOf(n.recorded_at, now) || '未知') + '）')));
  lines.push('');
  lines.push('## 待复核敏感');
  const pending = [
    ...pendingNodes.map((n) => '`' + n.id + '`（图谱节点，' + (n.sensitiveReason || '原因未记录') + '）'),
    ...pendingNotes.map((n) => '`' + n.id + '` ' + String(n.title || n.id).slice(0, 80) + '（笔记，' + (n.sensitiveReason || '原因未记录') + '）'),
  ];
  lines.push(shortList(pending));
  lines.push('');
  lines.push('## 未闭合问题');
  lines.push(openQuestions.length
    ? '- 共 ' + openQuestions.length + ' 条' + (Number.isFinite(oldestQuestion) ? '，最久 ' + Math.max(0, Math.floor((now - oldestQuestion) / DAY)) + ' 天没动' : '') + '；用 `memory_question list` 查看。'
    : '（无）');
  lines.push('');
  lines.push('> 统计口径：冷记忆与孤儿只是候选，不得据此自动删除或降级；敏感复核只列原因不列正文。');
  return lines.join('\n') + '\n';
}

export async function writeReport(opts) {
  const markdown = await buildReport(opts);
  await atomicWrite(opts.out, markdown);
  return { bytes: Buffer.byteLength(markdown), out: opts.out };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.db) throw new Error('缺少 --db');
  opts.scope = opts.scope || projectScope({ id: 'report', header: { cwd: resolve(opts.cwd) } });
  opts.out = opts.out || join(process.cwd(), 'memory-report.md');
  const result = await writeReport({
    dbPath: opts.db, scope: opts.scope, label: opts.label, staleDays: opts.staleDays,
    out: opts.out, questionsFile: opts.questionsFile, notesFile: opts.notesFile, reviewsFile: opts.reviewsFile,
  });
  console.log('体检报告已写入 ' + result.out + '（' + result.bytes + ' 字节）');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error('体检报告失败：' + (e && e.message ? e.message : String(e))); process.exitCode = 1; });
