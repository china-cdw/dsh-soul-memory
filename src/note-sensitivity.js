// 笔记敏感判定的唯一入口。
//
// 同一个「敏感」状态有两处来源：index.json 里的 note.sensitive，和笔记文件
// front-matter 里的 sensitive: true。写入时两处同步，但用户手工改文件、或索引写失败
// 时会分叉，所以所有出口都必须取或值，不能只看一边。
//
// 出口：memory_read / memory_search / scripts/export-memory-md.mjs / /notes 路由。

function isTrue(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

/** 从 front-matter 文本或完整笔记文本里读 sensitive 行；没有则 false。 */
function metaSaysSensitive(text) {
  const raw = String(text ?? '');
  if (!raw) return false;
  // 完整笔记以 --- 开头时只认第一段 front-matter，避免正文里的同名行误判。
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  const meta = block ? block[1] : raw;
  for (const line of meta.split(/\r?\n/)) {
    const match = /^sensitive\s*:\s*(.+?)\s*$/.exec(line);
    if (match) return isTrue(match[1]);
  }
  return false;
}

/**
 * 一条笔记是否敏感。
 * note 是 index.json 条目（可为 null）；meta 可以是 parseNoteFile 的 meta 对象、
 * 路由拆出来的 front-matter 文本，或整份笔记原文。
 */
export function noteIsSensitive(note, meta) {
  if (note && isTrue(note.sensitive)) return true;
  if (meta === null || meta === undefined) return false;
  if (typeof meta === 'object') return isTrue(meta.sensitive);
  return metaSaysSensitive(meta);
}

export default noteIsSensitive;
