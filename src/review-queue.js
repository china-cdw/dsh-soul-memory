// 设置页的复核数据：敏感待复核与冲突候选，都按“只给标题/原因/ID”口径。
//
// 设置页没有会话，不能走 projectScope；这里按库里已有的 scope 分段扫描，
// 每条结果带上自己的 scope，确认时再写回对应 scope 的复核账本。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryPath } from './memory/util.js';
import { noteIsSensitive } from './note-sensitivity.js';
import { reviewedIds } from './sensitive-review.js';
import { findConflicts } from './memory/conflicts.js';

const ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_SENSITIVE = 100;
const MAX_CONFLICTS = 30;

/** 项目 scope 是哈希，不把原始 cwd 带出来；只给一个短标签。 */
export function scopeLabel(scope) {
  const text = String(scope || '');
  if (!text) return '历史笔记';
  if (text.startsWith('project:')) return '项目 ' + text.slice(8, 14);
  if (text.startsWith('session:')) return '会话记忆';
  return text.length > 24 ? text.slice(0, 24) + '…' : text;
}

function indexNotes(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw new Error('记忆索引读取失败');
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('记忆索引不是合法 JSON'); }
  return parsed && Array.isArray(parsed.notes) ? parsed.notes : [];
}

function headField(text, key) {
  const head = (String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || '';
  for (const line of head.split(/\r?\n/)) {
    if (!line.startsWith(key + ':')) continue;
    return line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

function needsReview(reason) {
  return String(reason || '').includes('请复核');
}

/**
 * 所有项目里待复核的敏感笔记。
 * 判定与 memory_sensitive pending 一致：索引或 front-matter 任一说敏感，原因里带“请复核”，
 * 且没在当前 scope 的复核账本里确认过。只返回标题与原因，不读正文以外的内容。
 */
export async function pendingSensitiveNotes({ indexPath = memoryPath('index.json'), notesDir = memoryPath('notes'), reviewsFile } = {}) {
  const notes = indexNotes(indexPath);
  const doneByScope = new Map();
  const out = [];
  for (const note of notes) {
    if (!note || typeof note.id !== 'string' || note.missing || !ID_RE.test(note.id) || note.id.includes('..')) continue;
    let text;
    try { text = readFileSync(join(notesDir, note.id + '.md'), 'utf8'); }
    catch { continue; }
    if (headField(text, 'deleted') === 'true') continue;
    if (!noteIsSensitive(note, text)) continue;
    const reason = note.sensitiveReason || headField(text, 'sensitiveReason') || '';
    if (!needsReview(reason)) continue;
    const scope = typeof note.scope === 'string' ? note.scope : '';
    if (!doneByScope.has(scope)) doneByScope.set(scope, await reviewedIds(scope, reviewsFile));
    if (doneByScope.get(scope).has(note.id)) continue;
    out.push({
      id: note.id,
      kind: 'note',
      label: String(note.title || note.id),
      reason,
      scope,
      scopeLabel: scopeLabel(scope),
      updated: String(note.updated || note.created || ''),
    });
    if (out.length >= MAX_SENSITIVE) break;
  }
  return out.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
}

/** 所有项目里待复核的敏感图谱节点；只给 kind 作为标签，不带 claim。 */
export async function pendingSensitiveNodes(store, { reviewsFile } = {}) {
  if (!store || !store.db) return [];
  let scopes = [];
  try {
    scopes = store.db.prepare("SELECT DISTINCT scope FROM node WHERE scope IS NOT NULL AND scope <> ''").all().map((row) => row.scope);
  } catch { return []; }
  const doneByScope = new Map();
  const out = [];
  for (const scope of scopes) {
    let nodes = [];
    try { nodes = store.sensitiveNodes(scope, MAX_SENSITIVE) || []; } catch { continue; }
    if (!doneByScope.has(scope)) doneByScope.set(scope, await reviewedIds(scope, reviewsFile));
    for (const node of nodes) {
      const reason = node.sensitive_reason || node.sensitiveReason || '';
      if (!needsReview(reason) || doneByScope.get(scope).has(node.id)) continue;
      out.push({
        id: node.id,
        kind: 'node',
        label: String(node.kind || 'node'),
        reason,
        scope,
        scopeLabel: scopeLabel(scope),
        updated: '',
      });
      if (out.length >= MAX_SENSITIVE) break;
    }
    if (out.length >= MAX_SENSITIVE) break;
  }
  return out.sort((a, b) => a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id));
}

/** 同一项目内、同一结构化键下疑似冲突的节点对；不跨 scope 混算。 */
export function conflictCandidates(store, { limit = MAX_CONFLICTS } = {}) {
  const max = Math.max(1, Math.min(MAX_SENSITIVE, Number(limit) || MAX_CONFLICTS));
  if (!store || !store.db) return [];
  let scopes = [];
  try {
    scopes = store.db.prepare("SELECT DISTINCT scope FROM node WHERE scope IS NOT NULL AND scope <> ''").all().map((row) => row.scope);
  } catch { return []; }
  const out = [];
  for (const scope of scopes) {
    if (out.length >= max) break;
    let nodes = [];
    try { nodes = store.activeNodes(scope, 400, { kindFirst: true }) || []; } catch { continue; }
    for (const item of findConflicts(nodes, { limit: max - out.length })) {
      out.push({ ...item, scope, scopeLabel: scopeLabel(scope) });
      if (out.length >= max) break;
    }
  }
  return out.sort((a, b) => a.scope.localeCompare(b.scope) || a.a.localeCompare(b.a) || a.b.localeCompare(b.b));
}

export async function reviewSnapshot(store, { reviewsFile } = {}) {
  const [notes, nodes] = await Promise.all([
    pendingSensitiveNotes({ reviewsFile }),
    pendingSensitiveNodes(store, { reviewsFile }),
  ]);
  const sensitive = [...notes, ...nodes].sort((a, b) =>
    (a.kind === b.kind ? 0 : a.kind === 'note' ? -1 : 1) ||
    b.updated.localeCompare(a.updated) ||
    a.id.localeCompare(b.id));
  return { sensitive, conflicts: conflictCandidates(store) };
}
