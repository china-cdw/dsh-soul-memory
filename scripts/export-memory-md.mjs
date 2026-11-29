#!/usr/bin/env node
// 把当前项目的记忆图谱导出成一份可读、可提交 git 的 Markdown。
//
// 设计边界：
// - 只读打开 SQLite，不迁移、不写入、不碰 span 原文；
// - 不注册任何工具，因此不增加每轮固定 token；
// - 敏感节点只导出「〔敏感内容已隐藏〕」和原因，不导出正文；
// - 输出顺序由本文件自己保证稳定，不依赖 SQLite 的返回顺序。
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { projectScope } from '../src/util.js';
import { listQuestions, questionLine } from '../src/questions.js';
import { evidenceLines } from '../src/evidence.js';
import { noteIsSensitive } from '../src/note-sensitivity.js';
import { atomicWrite } from '../src/memory/util.js';

const KIND_ORDER = ['constraint', 'decision', 'artifact', 'reference', 'progress'];
const STATE_ORDER = { open: 0, closed: 1, abandoned: 2 };

function kindRank(kind) {
  const index = KIND_ORDER.indexOf(kind);
  return index === -1 ? KIND_ORDER.length : index;
}

function isoDay(value) {
  const at = Number(value);
  return at > 0 && at < 8.64e15 ? new Date(at).toISOString().slice(0, 10) : '';
}

function oneLine(value) {
  return String(value ?? '').replace(/\s*\r?\n\s*/g, ' ').trim();
}

function defaultDbPath() {
  if (process.env.DSH_SOUL_DATABASE) return process.env.DSH_SOUL_DATABASE;
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const profile = process.env.DSH_PROFILE || 'desktop';
  const direct = join(home, 'dsh-soul', profile, 'evolve.sqlite');
  if (existsSync(direct)) return direct;
  const root = join(home, 'dsh-soul');
  let candidates = [];
  try {
    candidates = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, 'evolve.sqlite'))
      .filter((file) => existsSync(file));
  } catch { /* 没有 dsh-soul 目录时下面统一报错 */ }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error('找到多个记忆数据库，请用 --db 指定：' + candidates.join('、'));
  }
  throw new Error('找不到记忆数据库（试过 ' + direct + '）；请用 --db 指定 evolve.sqlite。');
}

function questionsFileFor(dbPath) {
  const normalized = String(dbPath ?? '').replace(/\\/g, '/');
  const match = /^(.*)\/dsh-soul\/[^/]+\/evolve\.sqlite$/.exec(normalized);
  return match ? join(match[1], 'memory', 'QUESTIONS.jsonl') : null;
}

function notesFileFor(dbPath) {
  const normalized = String(dbPath ?? '').replace(/\\/g, '/');
  const match = /^(.*)\/dsh-soul\/[^/]+\/evolve\.sqlite$/.exec(normalized);
  return match ? join(match[1], 'memory', 'index.json') : null;
}

async function readScopedNotes(file, scope) {
  if (!file) return [];
  let raw;
  try { raw = await readFile(file, 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const notes = Array.isArray(parsed?.notes) ? parsed.notes : [];
  const noteDir = join(dirname(file), 'notes');
  const out = [];
  for (const note of notes) {
    if (!note || typeof note.id !== 'string' || note.missing) continue;
    // 没有 scope 的旧笔记、以及会话没有绝对 cwd 时回退的 session:<id>，
    // 都归不到具体项目；按未归属导出，不能静默丢掉。
    const historical = !note.scope || String(note.scope).startsWith('session:');
    if (!historical && note.scope !== scope) continue;
    if (!/^[A-Za-z0-9._-]+$/.test(note.id)) continue;
    // 索引与 front-matter 取或值：写入后手工标敏感也要挡住摘录。
    let text = '';
    try { text = await readFile(join(noteDir, note.id + '.md'), 'utf8'); } catch { text = ''; }
    out.push({ ...note, historical, sensitive: noteIsSensitive(note, text) });
  }
  return out;
}

function parseArgs(argv) {
  const options = { db: null, scope: null, cwd: process.cwd(), out: null, label: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--db') { options.db = argv[++i]; continue; }
    if (arg === '--scope') { options.scope = argv[++i]; continue; }
    if (arg === '--cwd') { options.cwd = argv[++i]; continue; }
    if (arg === '--out') { options.out = argv[++i]; continue; }
    if (arg === '--label') { options.label = argv[++i] ?? ''; continue; }
    throw new Error('不认识的参数：' + arg);
  }
  return options;
}

/** 生成 Markdown；不写文件。now 可注入，测试用它保证两次输出一致。 */
export async function buildMarkdown({ dbPath, scope, now = Date.now(), label = '', questionsFile = null, notesFile = null }) {
  if (!dbPath) throw new Error('缺少 dbPath');
  if (!scope) throw new Error('缺少 scope');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const schema = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    const nodes = db.prepare('SELECT * FROM node WHERE scope=?').all(scope);
    const edges = db.prepare('SELECT * FROM edge WHERE scope=?').all(scope);
    const nodeIds = new Set(nodes.map((node) => node.id));
    // 账本是独立 JSONL；没有文件时 listQuestions 返回空数组，不报错。
    const questionList = listQuestions;
    const ledger = questionsFile || questionsFileFor(dbPath);
    const notes = await readScopedNotes(notesFile || notesFileFor(dbPath), scope);
    return await buildFromRows({ schema, nodes, edges, nodeIds, questionList, ledger, notes, scope, now, label });
  } finally {
    db.close();
  }
}

async function buildFromRows({ schema, nodes, edges, nodeIds, questionList, ledger, notes = [], scope, now, label }) {
  const questions = ledger ? await questionList(scope, { all: true, limit: 1000, file: ledger }) : [];
  const sortedNodes = nodes.slice().sort((a, b) =>
    kindRank(a.kind) - kindRank(b.kind) ||
    String(a.kind).localeCompare(String(b.kind)) ||
    String(a.id).localeCompare(String(b.id)));
  const sortedEdges = edges
    .filter((edge) => nodeIds.has(edge.src) && nodeIds.has(edge.dst))
    .slice()
    .sort((a, b) =>
      String(a.src).localeCompare(String(b.src)) ||
      String(a.dst).localeCompare(String(b.dst)) ||
      String(a.rel).localeCompare(String(b.rel)) ||
      String(a.id).localeCompare(String(b.id)));
  const sortedQuestions = questions.slice().sort((a, b) =>
    (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9) ||
    String(b.lastTouch).localeCompare(String(a.lastTouch)) ||
    String(a.id).localeCompare(String(b.id)));
  const active = nodes.filter((node) => node.state === 'active').length;
  const superseded = nodes.filter((node) => node.valid_to != null).length;
  const retired = nodes.filter((node) => node.state === 'retired').length;
  const historicalNotes = notes.filter((note) => note.historical).length;
  const sortedNotes = notes.slice().sort((a, b) =>
    String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')) ||
    String(a.id).localeCompare(String(b.id)));
  const lines = [];
  lines.push('# 记忆导出');
  lines.push('');
  lines.push('- 生成时间：' + new Date(now).toISOString());
  lines.push('- 数据库 schema：' + schema);
  lines.push('- 项目：' + (label ? label + '（' + scope + '）' : scope));
  lines.push('- 节点：' + nodes.length + '（活跃 ' + active + '，被取代 ' + superseded + '，已退役 ' + retired + '）');
  lines.push('- 边：' + sortedEdges.length + '；归档笔记：' + sortedNotes.length + '（其中历史未归属 ' + historicalNotes + '）；问题：' + sortedQuestions.length);
  lines.push('');
  lines.push('> 本文件不含原文 span、私钥或凭据；敏感节点的正文已隐藏。');
  lines.push('');
  lines.push('## 节点');
  if (!sortedNodes.length) lines.push('（没有节点）');
  let lastKind = '';
  for (const node of sortedNodes) {
    if (node.kind !== lastKind) {
      lastKind = node.kind;
      lines.push('');
      lines.push('### ' + node.kind);
    }
    lines.push('');
    lines.push('#### `' + node.id + '`');
    lines.push('- 状态：' + node.state);
    if (node.valid_from) lines.push('- 生效时间：' + isoDay(node.valid_from));
    if (node.valid_to) lines.push('- 被取代时间：' + isoDay(node.valid_to));
    if (node.recorded_at) lines.push('- 记录时间：' + isoDay(node.recorded_at));
    lines.push('- 固定：' + (node.pin ? '是' : '否'));
    lines.push('- 命中：' + Number(node.hits ?? 0));
    if (node.sensitive) {
      lines.push('- 正文：〔敏感内容已隐藏〕');
      lines.push('- 敏感原因：' + oneLine(node.sensitive_reason || '个人信息或凭据'));
    } else {
      lines.push('- 正文：' + oneLine(node.claim));
    }
  }
  lines.push('');
  lines.push('## 关系');
  if (!sortedEdges.length) lines.push('（没有边）');
  for (const edge of sortedEdges) {
    lines.push('- `' + edge.src + '` —' + edge.rel + '（' + Number(edge.w) + '）→ `' + edge.dst + '`');
  }
  lines.push('');
  lines.push('## 归档笔记');
  if (!sortedNotes.length) lines.push('（没有可导出的归档笔记）');
  for (const note of sortedNotes) {
    lines.push('');
    lines.push('### `' + note.id + '` ' + oneLine(note.title || note.id));
    if (note.historical) lines.push('- 归属：未归属项目（历史笔记）');
    if (note.created) lines.push('- 创建：' + String(note.created).slice(0, 10));
    if (note.updated) lines.push('- 更新：' + String(note.updated).slice(0, 10));
    if (Array.isArray(note.tags) && note.tags.length) lines.push('- 标签：' + note.tags.join('、'));
    if (note.sensitive) {
      lines.push('- 敏感：是（' + oneLine(note.sensitiveReason || '个人信息或凭据') + '）');
      lines.push('- 正文：〔敏感内容已隐藏〕');
    }
    for (const line of evidenceLines(note.evidence, { sensitive: Boolean(note.sensitive) })) lines.push(line);
  }
  lines.push('');
  lines.push('## 问题账本');
  if (!sortedQuestions.length) lines.push('（没有记录）');
  for (const question of sortedQuestions) {
    lines.push('- ' + questionLine(question));
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('由 `scripts/export-memory-md.mjs` 生成；只读导出，可直接提交 git。');
  lines.push('');
  return lines.join('\n');
}

/** 生成并原子写入文件；返回统计，不把正文打到 stdout。 */
export async function writeExport({ dbPath, scope, out, now = Date.now(), label = '', questionsFile = null, notesFile = null }) {
  const markdown = await buildMarkdown({ dbPath, scope, now, label, questionsFile, notesFile });
  await atomicWrite(out, markdown);
  const counts = {
    nodes: (markdown.match(/^#### `/gm) || []).length,
    edges: (markdown.match(/^- `[^`]+` —/gm) || []).length,
    notes: (markdown.match(/^### `/gm) || []).length,
    notesHistorical: (markdown.match(/^- 归属：未归属项目（历史笔记）$/gm) || []).length,
    questions: (markdown.match(/^- \[q-/gm) || []).length,
    bytes: Buffer.byteLength(markdown),
  };
  return { out, markdown, ...counts };
}

function usage() {
  return [
    '用法：node scripts/export-memory-md.mjs [选项]',
    '',
    '  --db <文件>      记忆数据库；默认用 DSH_SOUL_DATABASE / DSH_HOME 下的 evolve.sqlite',
    '  --scope <scope>  项目 scope；默认按 --cwd 计算',
    '  --cwd <目录>     计算 scope 用的目录；默认当前目录',
    '  --out <文件>     输出 Markdown；默认当前目录的 memory-export.md',
    '  --label <名字>   项目显示名；只影响标题，不影响 scope',
    '  --help           显示本帮助',
  ].join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(usage()); return; }
  const dbPath = options.db || defaultDbPath();
  const scope = options.scope || projectScope({ id: 'export', header: { cwd: resolve(options.cwd) } });
  const out = options.out || join(process.cwd(), 'memory-export.md');
  const result = await writeExport({ dbPath, scope, out, label: options.label });
  console.log('已导出 ' + result.nodes + ' 个节点、' + result.edges + ' 条边、' + result.notes + ' 条归档笔记' +
    (result.notesHistorical ? '（其中历史未归属 ' + result.notesHistorical + '）' : '') +
    '、' + result.questions + ' 个问题 -> ' + result.out);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error('导出失败：' + (error && error.message ? error.message : String(error)));
    process.exitCode = 1;
  });
}
