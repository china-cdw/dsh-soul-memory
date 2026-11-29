// 领域别名表：术语 ↔ 型号 ↔ 厂商 ↔ 英文名 ↔ 俗称。
// 默认空表、零回归；只做一层扩展，不参与证据等级判定，也不影响取代链。
import { readFile } from 'node:fs/promises';
import { memoryPath, atomicWrite, withFileLock } from './util.js';
import { stripPrivate } from './private.js';
import { redact } from '../util.js';

const MAX_GROUPS = 200;
const MAX_ALIASES = 40;
const MAX_TEXT = 120;

export function aliasesPath() {
  return memoryPath('ALIASES.json');
}

function clean(value, max = MAX_TEXT) {
  return redact(stripPrivate(String(value ?? '')).text).replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalize(raw) {
  const source = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.groups) ? raw.groups : null);
  if (!source) throw new Error('别名表必须是数组或 { "groups": [...] }');
  const out = [];
  for (const entry of source.slice(0, MAX_GROUPS)) {
    const canonical = clean(entry?.canonical ?? entry?.term ?? entry?.name);
    const list = Array.isArray(entry?.aliases) ? entry.aliases : String(entry?.aliases || '').split(/[,，;；]/);
    const aliases = [];
    for (const value of list.slice(0, MAX_ALIASES)) {
      const text = clean(value);
      if (text && !aliases.includes(text) && text !== canonical) aliases.push(text);
    }
    if (!canonical || !aliases.length) continue;
    if (out.some((g) => g.canonical === canonical)) continue;
    out.push({ canonical, aliases });
  }
  return out;
}

/** 坏 JSON 只告警回落空表，不影响启动和检索。 */
export async function readAliases() {
  let text;
  try { text = await readFile(aliasesPath(), 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return [];
    console.error('dsh-soul-memory: 别名表读取失败，已按空表处理：' + (e?.message || e));
    return [];
  }
  try { return normalize(JSON.parse(text)); }
  catch (e) {
    console.error('dsh-soul-memory: 别名表不是合法 JSON，已按空表处理：' + (e?.message || e));
    return [];
  }
}

export async function writeAliases(groups) {
  const normalized = normalize(groups);
  await withFileLock(aliasesPath(), async () => {
    await atomicWrite(aliasesPath(), JSON.stringify({ version: 1, groups: normalized }, null, 2));
  });
  return normalized;
}

export async function addAlias(canonical, aliases) {
  const groups = await readAliases();
  const name = clean(canonical);
  if (!name) throw new Error('canonical 不能为空');
  const values = Array.isArray(aliases) ? aliases : String(aliases || '').split(/[,，;；]/);
  const next = groups.filter((g) => g.canonical !== name);
  const target = groups.find((g) => g.canonical === name);
  const merged = [...(target?.aliases || []), ...values];
  next.push({ canonical: name, aliases: merged });
  return writeAliases(next);
}

export async function removeAlias(canonical) {
  const name = clean(canonical);
  if (!name) throw new Error('canonical 不能为空');
  return writeAliases((await readAliases()).filter((g) => g.canonical !== name));
}

/** 一层扩展：只把查询词命中的别名换成规范词，不反向递归。 */
export async function expandAliases(query, { groups = null } = {}) {
  const list = groups || await readAliases();
  const words = String(query || '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
  if (!words.length || !list.length) return { terms: [], hits: [] };
  const terms = [];
  const hits = [];
  for (const group of list) {
    const canonical = String(group.canonical).toLowerCase();
    for (const alias of group.aliases) {
      const a = String(alias).toLowerCase();
      if (!a || a === canonical) continue;
      if (words.some((w) => w === a || w === canonical || w.includes(a) || a.includes(w))) {
        if (!terms.includes(group.canonical)) terms.push(group.canonical);
        hits.push({ alias, canonical: group.canonical });
        break;
      }
    }
  }
  return { terms, hits };
}
