// 结构化冲突候选：确定性规则，不用向量、不判断真伪、不修改取代链。
//
// 分组键只取 kind + 前三个词项（store 写入时算好的 terms），同一组再按两条明确规则比对：
// 1. 两边都有数字但数字集合不同 → 数值冲突；
// 2. 两边各出现一组相反枚举词 → 结论冲突。
// 输出只有 id / kind / 键 / 规则名，不带 claim 正文；是否取代由用户裁决。
const OPPOSITES = [
  ['支持', '不支持'],
  ['通过', '不通过'],
  ['有效', '无效'],
  ['有', '无'],
  ['是', '否'],
  ['启用', '禁用'],
];

function topTerms(node) {
  return (Array.isArray(node.terms) ? node.terms : [])
    .map((t) => String(t)).filter(Boolean).sort().slice(0, 3);
}

function keyOf(node) {
  return String(node.kind || 'node') + '|' + topTerms(node).join(',');
}

function numbersOf(text) {
  return [...new Set(String(text || '').match(/\d+(?:\.\d+)?/g) || [])].sort();
}

function reasonFor(a, b) {
  if (a.hash && b.hash && a.hash === b.hash) return '';
  const na = numbersOf(a.claim);
  const nb = numbersOf(b.claim);
  if (na.length && nb.length && na.join('|') !== nb.join('|')) return '数值不同';
  const ta = String(a.claim || '');
  const tb = String(b.claim || '');
  for (const [yes, no] of OPPOSITES) {
    if ((ta.includes(yes) && tb.includes(no)) || (ta.includes(no) && tb.includes(yes))) return '结论相反';
  }
  return '';
}

/** 只返回候选对；按 id 排序保证两次输出一致。 */
export function findConflicts(nodes, { limit = 20 } = {}) {
  const groups = new Map();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || !node.id || node.valid_to != null || node.state === 'retired') continue;
    const key = keyOf(node);
    if (topTerms(node).length < 2) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  const out = [];
  for (const [key, items] of groups) {
    if (items.length < 2) continue;
    for (let i = 0; i < items.length && out.length < limit; i++) {
      for (let j = i + 1; j < items.length && out.length < limit; j++) {
        const reason = reasonFor(items[i], items[j]);
        if (!reason) continue;
        const pair = [items[i].id, items[j].id].sort();
        out.push({ a: pair[0], b: pair[1], kind: String(items[i].kind || 'node'), key, reason });
      }
    }
  }
  return out.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b)).slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
}
