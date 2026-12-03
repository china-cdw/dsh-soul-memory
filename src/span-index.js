import { bounded, hash, redact, terms as termSet } from './util.js'
import { densestWindow, textOfEvent } from './session-search.js'
import { stripPrivate } from './memory/private.js'
import { detectPii } from './memory/pii.js'
import { egressText } from './memory/egress.js'

/**
 * The addressable span index.
 *
 * Three properties matter and each is a fix for a measured failure:
 *  - incremental: only new events are ingested, so a turn costs what it appended, not the
 *    whole history (measured: 300 ms per turn at 9k events when re-harvested in full);
 *  - de-duplicated by content hash: a session repeats the same output dozens of times and
 *    those copies crowded the top of every result;
 *  - complete: 索引在磁盘上，旧的 12k 事件扫描上限不再存在。
 */

export const MAX_INGEST_PER_CALL = 4000

// 系统提示每轮重复整份注入（实测单条约 237KB，246 条占索引 58MB），而且内容与用户问题无关。
// 索引只做“定位”，原文仍在账本里，所以系统提示不进索引；需要时用 soul_expand 读。
const SYSTEM_KIND = 'system/message'
export const isSystemPrompt = event => String(event?.type ?? '') === SYSTEM_KIND

/**
 * 一条事件能否进索引，以及它的行内容。
 * 系统提示和空文本返回 null；其余仍走同一套脱敏、私密剥离与 PII 标记。
 */
export function spanDraft(event) {
  if (isSystemPrompt(event)) return null
  const text = redact(stripPrivate(textOfEvent(event)).text).trim()
  if (!text) return null
  const pii = detectPii(text)
  return {
    text, indexText: segment(text), hash: hash(text),
    sensitive: pii ? 1 : 0, sensitiveReason: pii ? pii.label : null,
  }
}

const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/g

/**
 * Split CJK into single characters for the index.
 *
 * FTS5's tokenizer treats a run of Han characters as one token, so "反作弊为什么失效" is a
 * single opaque word and a two-character query can never match it. Indexing it as
 * " 反 作 弊 …" turns every character into a token, and phrase queries then behave like
 * substring search.
 */
export const segment = text => String(text ?? '')
  .replace(CJK, ch => ` ${ch} `)
  .replace(/\s+/g, ' ')
  .trim()

/** A term as an FTS phrase, so a Chinese bigram requires adjacent characters. */
const phrase = term => `"${String(term).replace(CJK, ch => ` ${ch} `).replaceAll('"', '').replace(/\s+/g, ' ').trim()}"`

/**
 * 查询里是否带“字面量”特征：路径、扩展名、下划线、错误码、版本号、全大写标识。
 * 这类查询 FTS 分词后会被拆散，必须同时走 LIKE；只靠 BM25 会把精确行排到后面。
 */
const LITERAL_HINT = /[\/\\_.:@]|\d{2,}|\b[A-Z][A-Z0-9_]{2,}\b/
// 字面量落点用转义后的正则再算一次：toLowerCase() 对个别字符会改变长度，
// 用小写串的 index 去切原文会让 offset 和片段错位。
const escapeRe = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function looksLiteral(query) {
  return LITERAL_HINT.test(String(query ?? '').trim())
}

/**
 * Bring the index up to date, catching up in batches until done or the time budget runs out.
 *
 * A single bounded batch left a 37k-event session ten calls behind, which is indistinguishable
 * from the old scan cap: the earliest history simply was not there. Looping under a deadline
 * keeps one search bounded in time without leaving a permanent gap.
 */
export function ingest(store, scope, session, { max = MAX_INGEST_PER_CALL, budgetMs = 250 } = {}) {
  const sessionId = String(session?.id ?? 'default')
  const total = Number(session?.seq ?? 0)
  if (!(total > 0)) return { added: 0, watermark: store.spanWatermark(scope, sessionId), total: 0, remaining: 0, session: sessionId }

  const started = performance.now()
  let added = 0
  let watermark = store.spanWatermark(scope, sessionId)
  let remaining = 0

  for (;;) {
    const from = Math.max(0, watermark + 1)
    if (from >= total) break
    const to = Math.min(total - 1, from + max - 1)
    const rows = []
    for (let seq = from; seq <= to; seq++) {
      const event = session.eventAt(seq)
      if (!event) continue
      const draft = spanDraft(event)
      if (!draft) continue
      rows.push({ seq, kind: String(event.type ?? ''), ...draft })
    }
    added += store.putSpans(scope, sessionId, rows)
    store.setSpanWatermark(scope, sessionId, to)
    watermark = to
    remaining = Math.max(0, total - 1 - to)
    if (!remaining || performance.now() - started >= budgetMs) break
  }
  return { added, watermark, total, remaining, session: sessionId }
}

/** Rank a merged row: exact literal first, then term coverage, then BM25. */
function rankSpan(row, query, terms) {
  // 与 terms() 用同一套归一化：全角、带音标的写法在 FTS 侧能命中，这里不归一化就会算成 0 个词。
  const text = String(row.text ?? '').normalize('NFKC').toLowerCase()
  const needle = query.normalize('NFKC').toLowerCase()
  const exact = needle.length >= 2 && text.includes(needle)
  let hits = 0
  for (const term of terms) if (text.includes(String(term).normalize('NFKC').toLowerCase())) hits += 1
  const bm25 = -(Number(row.score) || 0)
  // 相关性：字面量命中，或沾到足够多的查询词。OR 模式下 FTS 会把只沾词根的行也带回来，
  // 那些行排进前 3 只会挤掉真正的答案，所以由调用方按覆盖率再筛一次（阈值见 searchIndex）。
  return { exact, hits, score: (exact ? 100 : 0) + hits * 2 + bm25 }
}

/**
 * Maximal Marginal Relevance over span text: 0.5 * 归一化相关度（按名次） - 0.5 * 与已选行的最大
 * Jaccard 重叠。同一段日志里相邻的两行往往字面不同、内容一样，前 3 条会变成同一件事说三遍；
 * 重排只改顺序，不改取数上限，字节预算仍然是硬闸门。
 */
function diversify(rows, { lambda = 0.5, textCap = 300, windows = 3 } = {}) {
  if (rows.length <= 1) return rows
  // termSet 返回词数组且内部只保留前 80 个词，而中文按 2-gram 切，80 个词只覆盖约 81 个字。
  // 长日志直接切前 600 字仍然只读到开头，两条前缀相同、正文不同的行会被判成几乎一样，
  // 真正的答案被挤到第 4 条。所以分头/中/尾三段各取一次再并集。
  const windowTerms = (text) => {
    const out = new Set()
    if (!text) return out
    const step = Math.max(textCap, Math.ceil(text.length / windows))
    for (let at = 0; at < text.length && at < step * windows; at += step) {
      for (const term of termSet(text.slice(at, at + textCap))) out.add(term)
    }
    return out
  }
  const terms = new Map(rows.map((entry) => [entry, windowTerms(String(entry.row.text ?? '').normalize('NFKC'))]))
  // 相关性按重排前的位置给：ranked 已按分数降序，用 1 - i/(n-1) 换算。
  // 直接用分数除以最大值会被 exact 的 +100 压平成 0.0x，-0.3*sim 一项就盖过它，
  // MMR 于是专挑「跟谁都不像」的行，把不相关的顶到第 2、3 条。
  const last = Math.max(1, rows.length - 1)
  const relevance = new Map(rows.map((entry, i) => [entry, 1 - i / last]))
  const left = rows.slice()
  const picked = []
  while (left.length) {
    let bestAt = 0
    let best = -Infinity
    for (let i = 0; i < left.length; i += 1) {
      const entry = left[i]
      const own = terms.get(entry)
      let sim = 0
      for (const chosen of picked) {
        const other = terms.get(chosen)
        let shared = 0
        for (const term of own) if (other.has(term)) shared += 1
        const union = own.size + other.size - shared
        if (union) sim = Math.max(sim, shared / union)
      }
      const score = lambda * relevance.get(entry) - (1 - lambda) * sim
      if (score > best) { best = score; bestAt = i }
    }
    picked.push(left.splice(bestAt, 1)[0])
  }
  return picked
}

/**
 * Search the index and return a bounded set of spans.
 *
 * FTS and LIKE run together. FTS handles wording; LIKE handles paths, versions and error
 * codes the tokenizer cannot express. The old code only fell back to LIKE when FTS returned
 * nothing, so one irrelevant FTS row could hide the exact literal line.
 */
export function searchIndex(store, scope, query, { limit = 3, maxBytes = 4000, maxSpanBytes = 1200, currentSession = null, externalOnly = false } = {}) {
  const rawQuery = String(query ?? '').trim()
  const coverage = store.spanCoverage(scope)
  const terms = termSet(rawQuery)
  const searched = { terms: terms.length, fts: 0, like: 0, mode: 'none', literal: looksLiteral(rawQuery) }
  if (!rawQuery || !coverage.spans || (!terms.length && rawQuery.length < 2)) {
    return { spans: [], bytes: 0, coverage, searched, note: coverage.spans ? '查询太短，未检索原文。' : '原文索引还是空的。' }
  }

  // External spans carry an `agent:session` id. The filter has to run inside the query,
  // not after LIMIT: otherwise local rows fill the window and an external-only search
  // reports "nothing" while hits exist.
  const external = externalOnly ? true : null
  const want = externalOnly ? Math.max(limit * 8, 16) : Math.max(limit * 4, 8)

  const andMode = terms.length >= 3
  const primary = terms.slice(0, 12).map(phrase).join(andMode ? ' AND ' : ' OR ')
  let mode = andMode ? 'and' : 'or'
  let ftsRows = []
  if (primary) {
    try { ftsRows = store.searchSpans(scope, primary, want, { external }) } catch { ftsRows = [] }
    // 三个词以上先 AND；中文 bigram 常常 AND 不到，再退 OR，避免把整句当硬条件。
    // 但字面量查询（路径、错误码、带连字符的标识）不能退 OR：SYS-MARKER-UNIQUE 会被拆成
    // 三个词，OR 会命中只含 UNIQUE 的无关行，读起来就像“系统提示被索引了”。
    if (!ftsRows.length && andMode && !searched.literal) {
      mode = 'or'
      try { ftsRows = store.searchSpans(scope, terms.slice(0, 12).map(phrase).join(' OR '), want, { external }) } catch { ftsRows = [] }
    }
  }
  let likeRows = []
  if (rawQuery.length >= 2) {
    try { likeRows = store.findSpans(scope, rawQuery, want, { external }) } catch { likeRows = [] }
  }
  searched.fts = ftsRows.length
  searched.like = likeRows.length
  searched.mode = mode

  // 合并两路结果。FTS 行带 bm25，LIKE 行没有；同一 (session,seq) 只留一次。
  const merged = new Map()
  for (const row of [...likeRows, ...ftsRows]) {
    const key = `${row.session ?? ''}\u0000${row.seq}`
    const previous = merged.get(key)
    if (!previous || (previous.score === undefined && row.score !== undefined)) merged.set(key, row)
  }
  const ranked = [...merged.values()]
    .map(row => ({ row, rank: rankSpan(row, rawQuery, terms) }))
    .sort((a, b) => b.rank.score - a.rank.score || b.rank.hits - a.rank.hits || Number(b.row.seq) - Number(a.row.seq))

  // 相关性阈值：exact 直接过；其余要求沾到足够多的查询词。
  // 「沾到一个词就算相关」在中文 bigram 下几乎恒真（一个 bigram 就是一个词），等于没筛。
  const need = terms.length >= 3 ? Math.max(2, Math.ceil(terms.length * 0.5)) : 1
  const relevant = ranked.filter((entry) => entry.rank.exact || entry.rank.hits >= need)
  // 候选本来就凑不满几条时（库里少），弱命中比「没找到」有用；候选很多时宁可返回空，
  // 让调用方明说没找到，也不拿噪音充数。
  // 候选多但阈值把相关集筛空时，不能返回空：那等于「词都沾到、但都不够多」的真实命中被丢掉。
  // 这时退回前 limit 条，至少让调用方有东西可判断；有相关集时仍只取相关集。
  const pool = searched.literal ? ranked : (ranked.length <= limit || !relevant.length ? ranked.slice(0, limit) : relevant)
  // 字面量查询要的就是「同一串出现在哪几处」，跳过重排，否则会藏掉重复位置。
  const ordered = searched.literal ? pool : diversify(pool)
  // 钉住 top1：MMR 偶尔会把「最相关的那条」判成和已选太像而挤出名额；
  // 检索第一诉求是答案在场，其次才是不重复。
  if (!searched.literal && ranked.length > 1 && ordered[0] !== ranked[0]) {
    const at = ordered.indexOf(ranked[0])
    if (at > 0) { ordered.splice(at, 1); ordered.unshift(ranked[0]) }
  }
  searched.candidates = ranked.length
  searched.relevant = relevant.length
  searched.filtered = ranked.length - pool.length

  const needles = rawQuery.toLowerCase().split(/\s+/).filter(token => token.length >= 2)
  const spans = []
  let bytes = 0
  for (const { row, rank } of ordered) {
    if (spans.length >= limit || bytes >= maxBytes) break
    const raw = String(row.text ?? '')
    let text
    if (row.sensitive) {
      text = `〔含${row.sensitive_reason || '敏感内容'}，已隐藏〕`
    } else {
      // 出口再脱敏一次：旧 span、手工写入、以及私密段跨事件的残留都从这里挡住。
      const full = egressText(raw)
      if (full.hidden) {
        text = full.text
      } else {
        const room = maxBytes - bytes
        const window = densestWindow(full.text, Math.min(maxSpanBytes, Math.max(room, 80)), needles)
        const safe = egressText(window)
        text = safe.text
      }
    }
    if (!text) continue
    let price = Buffer.byteLength(text)
    if (bytes + price > maxBytes) {
      const room = maxBytes - bytes
      if (room < 80) break
      text = bounded(text, room)
      price = Buffer.byteLength(text)
    }
    spans.push({
      seq: row.seq,
      // A hit from an earlier session is labelled as such: the model must know it cannot
      // expand it, only read what is quoted here. An external hit is never "current".
      session: row.session ?? null,
      current: externalOnly ? false : (currentSession !== null && row.session === currentSession),
      exact: rank.exact,
      score: Math.round(rank.score * 1000) / 1000,
      text,
    })
    bytes += price
  }

  const note = spans.length
    ? undefined
    : `已检索 ${coverage.spans} 条原文，命中 0 条；这不等于没发生过，可以换字面量或放宽查询再试。`
  return { spans, bytes, coverage, searched, note }
}

/** 一段命中行前后保留 context 个字符；offset 是原文中的字节位置，供 soul_expand 定位。 */
function snippetAround(text, at, length, context) {
  const start = Math.max(0, at - context)
  const end = Math.min(text.length, at + length + context)
  const body = bounded(text.slice(start, end), 600)
  return {
    text: (start > 0 ? '…' : '') + body + (end < text.length ? '…' : ''),
    offset: Buffer.byteLength(text.slice(0, start)),
  }
}

/**
 * 精确检索：只返回 seq/session/命中行片段，不返回大段正文。正文用 soul_expand 再取。
 *
 * - 字面量走 LIKE + countSpans，适合路径、错误码、版本号；
 * - regex=true 时扫描最近 5000 条 span（scanSpans 有上限），并明确报告 truncated；
 * - countOnly 只数总数，仍然消耗调用预算（否则可以无限探测存在性）。
 */
export function grepSpans(store, scope, query, {
  target = 'project', session = null, currentSession = null, regex = false, limit = 3, context = 80,
  countOnly = false, cursor = 0, externalOnly = false, maxBytes = 2000,
} = {}) {
  const rawQuery = String(query ?? '').trim()
  if (rawQuery.length < 2) return { error: 'query_too_short', note: '查询至少需要 2 个字符。' }
  if (rawQuery.length > 200) return { error: 'query_too_long', note: '查询最多 200 个字符，请缩小范围。' }

  const external = externalOnly || target === 'external' ? true : (target === 'session' ? false : null)
  const onlySession = target === 'session' ? String(session ?? '') : null
  if (target === 'session' && !onlySession) return { error: 'no_session', note: 'session 范围缺少会话 id。' }
  const coverage = store.spanCoverage(scope)

  let re = null
  if (regex) {
    try { re = new RegExp(rawQuery, 'i') } catch (error) {
      return { error: 'invalid_regex', note: String(error?.message ?? error) }
    }
  }

  const lowered = rawQuery.toLowerCase()
  let total = 0
  let scanned = 0
  let scanTruncated = false
  let hits = []
  if (re) {
    const rows = store.scanSpans(scope, { external, session: onlySession, limit: 5000 })
    scanned = rows.length
    scanTruncated = rows.length >= 5000
    for (const row of rows) {
      const match = re.exec(String(row.text ?? ''))
      if (match) hits.push({ row, index: match.index, length: Math.max(1, match[0].length) })
    }
    total = hits.length
  } else {
    total = store.countSpans(scope, rawQuery, { external, session: onlySession })
    const rows = store.findSpans(scope, rawQuery, limit + 1, { external, session: onlySession, offset: cursor })
    hits = rows.map(row => {
      const at = String(row.text ?? '').toLowerCase().indexOf(lowered)
      return { row, index: at >= 0 ? at : 0, length: rawQuery.length }
    })
  }

  const page = re ? hits.slice(cursor, cursor + limit + 1) : hits
  const matches = []
  let bytes = 0
  for (const hit of page) {
    if (matches.length >= limit) break
    const raw = String(hit.row.text ?? '')
    let snippet
    let offset = 0
    if (hit.row.sensitive) {
      snippet = `〔含${hit.row.sensitive_reason || '敏感内容'}，已隐藏〕`
    } else {
      const safe = egressText(raw)
      if (safe.hidden) {
        snippet = safe.text
      } else {
        // 命中下标必须在脱敏后的文本上重算：private 段被摘掉后，原文下标会错位。
        let at = hit.index
        let span = hit.length
        if (re) {
          const match = re.exec(safe.text)
          if (!match) snippet = '〔命中位于私密段，已隐藏〕'
          else { at = match.index; span = Math.max(1, match[0].length) }
        } else {
          const literalHit = new RegExp(escapeRe(rawQuery), 'i').exec(safe.text)
          at = literalHit ? literalHit.index : -1
          if (at < 0) snippet = '〔命中位于私密段，已隐藏〕'
        }
        if (!snippet) {
          const part = snippetAround(safe.text, at, span, context)
          snippet = part.text
          offset = part.offset
        }
      }
    }
    if (!snippet) continue
    let price = Buffer.byteLength(snippet)
    if (bytes + price > maxBytes && matches.length) break
    if (bytes + price > maxBytes) {
      snippet = bounded(snippet, maxBytes)
      price = Buffer.byteLength(snippet)
    }
    matches.push({
      seq: hit.row.seq,
      session: hit.row.session ?? null,
      current: currentSession !== null && hit.row.session === currentSession,
      offset,
      snippet,
    })
    bytes += price
  }

  const next = !countOnly && total > cursor + matches.length ? cursor + matches.length : null
  const note = total
    ? undefined
    : `已检索 ${scanned || coverage.spans} 条原文，命中 0 条；这不等于没发生过。`
  return {
    query: rawQuery,
    mode: re ? 'regex' : 'literal',
    scope: target,
    count: countOnly ? total : matches.length,
    total,
    scanned: re ? scanned : undefined,
    truncated: scanTruncated || undefined,
    matches: countOnly ? undefined : matches,
    bytes: countOnly ? 0 : bytes,
    next,
    coverage,
    note,
  }
}
