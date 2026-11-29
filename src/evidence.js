// 证据位置：只记「哪份材料、哪一处、短摘录」，不存整份文件。
//
// 这是归档笔记（notes/）的元数据，不是图谱节点的 source 字段。source 表示来源类型
// （correction / compaction），语义不能混；证据是结构化的出处，挂在 memory_write 的
// evidence 参数上，memory_read / memory_search / 导出都能带出来。

import { stripPrivate } from './memory/private.js';
import { redact } from './util.js';

export const EVIDENCE_PRIORITIES = ['confirmation', 'manual', 'contract', 'negotiation', 'other'];

export const EVIDENCE_PRIORITY_LABELS = {
  confirmation: '厂家确认函',
  manual: '说明书',
  contract: '合同',
  negotiation: '磋商文件',
  other: '其他',
};

const PRIORITY_ALIASES = new Map([
  ['确认函', 'confirmation'],
  ['厂家确认函', 'confirmation'],
  ['说明书', 'manual'],
  ['说明书节选', 'manual'],
  ['合同', 'contract'],
  ['磋商文件', 'negotiation'],
  ['磋商', 'negotiation'],
  ['其他', 'other'],
]);

const MAX_PATH = 240;
const MAX_LOCATOR = 120;
const MAX_QUOTE = 200;
const MAX_ITEMS = 8;

function clean(value) {
  return redact(stripPrivate(String(value ?? '')).text);
}

/** 绝对路径只留文件名；相对路径去掉 . / .. 段，避免把本机目录结构带进可提交文件。 */
export function safeEvidencePath(value) {
  let path = clean(value).replace(/\\/g, '/').trim();
  if (!path) return '';
  if (path.startsWith('file://')) path = path.slice(7);
  if (path.includes('..')) {
    const parts = path.split('/').filter(Boolean);
    path = parts[parts.length - 1] || '';
  }
  if (/^[A-Za-z]:\//.test(path) || path.startsWith('/')) {
    const parts = path.split('/').filter(Boolean);
    path = parts[parts.length - 1] || '';
  }
  path = path.split('/').filter((part) => part && part !== '.' && part !== '..').join('/');
  return path.slice(0, MAX_PATH);
}

export function normalizePriority(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (EVIDENCE_PRIORITIES.includes(raw)) return raw;
  return PRIORITY_ALIASES.get(raw) || 'other';
}

/**
 * 一条证据：path 必填，locator/quote/priority 可选。
 * quote 先摘 <private> 再打码，长度封顶 200，避免把原文件搬进记忆库。
 */
export function normalizeEvidence(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const path = safeEvidencePath(raw.path);
  if (!path) return null;
  const locator = clean(raw.locator).replace(/\s+/g, ' ').trim().slice(0, MAX_LOCATOR);
  const quote = clean(raw.quote).replace(/\s+/g, ' ').trim().slice(0, MAX_QUOTE);
  return {
    path,
    ...(locator ? { locator } : {}),
    ...(quote ? { quote } : {}),
    priority: normalizePriority(raw.priority),
  };
}

export function normalizeEvidenceList(raw, { max = MAX_ITEMS } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const evidence = normalizeEvidence(item);
    if (!evidence) continue;
    const key = [evidence.path, evidence.locator || '', evidence.priority].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(evidence);
    if (out.length >= max) break;
  }
  return out;
}

export function evidenceLabel(item) {
  return EVIDENCE_PRIORITY_LABELS[item?.priority] || EVIDENCE_PRIORITY_LABELS.other;
}

/** 给 memory_read 用：敏感笔记的摘录不出现在任何文本出口，只留位置。 */
export function evidenceLines(raw, { sensitive = false } = {}) {
  const items = normalizeEvidenceList(raw);
  const lines = [];
  for (const item of items) {
    const where = item.locator ? item.path + '（' + item.locator + '）' : item.path;
    lines.push('- 证据：' + where + ' · ' + evidenceLabel(item));
    if (item.quote) {
      lines.push('  摘录：' + (sensitive ? '〔摘录已隐藏（敏感）〕' : item.quote));
    }
  }
  return lines;
}

/** 给 memory_search 用：只给位置，不重复正文摘录。 */
export function evidenceBrief(raw, { sensitive = false } = {}) {
  const items = normalizeEvidenceList(raw);
  if (!items.length) return '';
  return items.slice(0, 3).map((item) => {
    const where = item.locator ? item.path + '（' + item.locator + '）' : item.path;
    return where + ' · ' + evidenceLabel(item) + (item.quote && !sensitive ? '：' + item.quote : '');
  }).join('；');
}

/** 从 /notes 路由的原始 front-matter 文本里摘掉敏感摘录，避免 quote 旁路。 */
export function redactEvidenceMeta(metaText) {
  return String(metaText ?? '').replace(/^evidence:\s*(.+)$/m, (line, json) => {
    try {
      const items = JSON.parse(json);
      const next = (Array.isArray(items) ? items : []).map((item) => {
        const copy = { ...item };
        delete copy.quote;
        return copy;
      });
      return 'evidence: ' + JSON.stringify(next);
    } catch {
      return 'evidence: []';
    }
  });
}
