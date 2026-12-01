// dsh-soul-memory — 从账本重建 span 索引
//
// 索引是派生数据：删掉它不会丢历史，账本还在。以前没有重建入口，prune 掉旧 span
// 之后 watermark 不回退，ingest 从 watermark 往后走，于是“删除即永久缺失”。这个模块
// 先清空当前项目的派生索引，再逐会话重灌，并把覆盖率写进 meta 供体检读取。
//
// 只做本项目：ledger.js 会校验 header.cwd；外部 agent 的会话不在这里重灌。

import { listLedgerSessions, readSessionLedger } from './ledger.js'
import { MAX_SPANS_PER_SCOPE } from './store.js'
import { textOfEvent } from './session-search.js'
import { segment } from './span-index.js'
import { stripPrivate } from './memory/private.js'
import { detectPii } from './memory/pii.js'
import { hash, redact } from './util.js'

export const MAX_REINDEX_EVENTS = 200000

function rowsOf(ledger) {
  const rows = []
  let empty = 0
  for (const event of ledger.events) {
    const seq = Number(event.seq)
    if (!Number.isFinite(seq)) continue
    const text = redact(stripPrivate(textOfEvent(event)).text).trim()
    if (!text) { empty++; continue }
    const pii = detectPii(text)
    rows.push({
      seq,
      kind: String(event.type ?? ''),
      text,
      indexText: segment(text),
      hash: hash(text),
      sensitive: pii ? 1 : 0,
      sensitiveReason: pii ? pii.label : null,
      created: Number(event.time) || undefined,
    })
  }
  return { rows, empty }
}

/**
 * Rebuild one project's index from its session ledgers.
 * maxEvents is a guard for very large histories; the result says what was left out.
 */
export function reindexFromLedger(store, scope, { cwd = process.cwd(), maxSessions = 1000, maxEvents = MAX_REINDEX_EVENTS } = {}) {
  const sessions = listLedgerSessions({ cwd })
  const report = {
    sessions: 0,
    skipped: 0,
    events: 0,
    empty: 0,
    spans: 0,
    retained: 0,
    evicted: 0,
    evictedSessions: [],
    evictedSessionCount: 0,
    unprocessed: 0,
    cap: MAX_SPANS_PER_SCOPE,
    reachedCap: false,
    missing: [],
    truncated: false,
  }
  const seen = new Set()
  const written = new Set()
  store.clearSpans(scope)
  for (const item of sessions) {
    if (report.sessions >= maxSessions) { report.truncated = true; break }
    if (report.events >= maxEvents) { report.truncated = true; break }
    let ledger
    try { ledger = readSessionLedger(item.session, { cwd }) } catch { report.skipped++; report.missing.push(item.session); continue }
    seen.add(item.session)
    const { rows, empty } = rowsOf(ledger)
    let take = rows
    if (report.events + rows.length > maxEvents) {
      take = rows.slice(0, Math.max(0, maxEvents - report.events))
      report.truncated = true
    }
    for (let i = 0; i < take.length; i += 400) {
      report.spans += store.putSpans(scope, item.session, take.slice(i, i + 400), { prune: false })
    }
    if (take.length) written.add(item.session)
    const lastSeq = ledger.events.length ? Number(ledger.events[ledger.events.length - 1].seq) : -1
    if (lastSeq >= 0) store.setSpanWatermark(scope, item.session, lastSeq)
    report.sessions += 1
    report.events += take.length
    report.empty += empty
    if (take.length < rows.length) break
  }
  // 重灌时保留期临时关掉：旧事件按自己的时间写入，但“重建”本身不该因为保留期丢掉一半。
  // 条数上限仍保留，避免一个项目无限增长。
  store.pruneSpans(scope, undefined, { retentionDays: 0, externalRetentionDays: 0 })
  const coverage = store.spanCoverage(scope)
  const retainedSessions = new Set(store.spanSessions(scope).map(row => row.session))
  // 条数上限会把较早会话挤出索引；那是“已重建但没保留”，不是“没重建”。
  for (const session of written) if (!retainedSessions.has(session)) report.evictedSessions.push(session)
  report.unprocessed = Math.max(0, sessions.length - seen.size)
  report.retained = coverage.spans
  report.evicted = Math.max(0, report.spans - coverage.spans)
  report.reachedCap = report.retained >= MAX_SPANS_PER_SCOPE || report.evicted > 0
  report.missing = [...new Set(report.missing)].slice(0, 20)
  report.evictedSessionCount = report.evictedSessions.length
  report.evictedSessions = report.evictedSessions.slice(0, 20)
  const total = report.events + report.empty
  const out = {
    ...report,
    coverage: {
      ...coverage,
      ledgerSessions: sessions.length,
      consideredEvents: total,
      generated: report.spans,
      retained: coverage.spans,
      cap: MAX_SPANS_PER_SCOPE,
      reachedCap: report.reachedCap,
      evicted: report.evicted,
      evictedSessionCount: report.evictedSessionCount,
      evictedSessions: report.evictedSessions,
      unprocessed: report.unprocessed,
      ratio: total ? Math.round((coverage.spans / total) * 1000) / 10 : null,
      missing: report.missing,
    },
    at: Date.now(),
  }
  store.writeMeta('ledger:coverage:' + scope, JSON.stringify(out))
  return out
}

export function readReindexReport(store, scope) {
  const raw = store.readMeta('ledger:coverage:' + scope)
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}
