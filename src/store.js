import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hash, id, day, clean, bounded, redact, redactData, redactText, terms as termSet, sameTask } from './util.js'
import { segment } from './span-index.js'
import { piiKinds, PII_LABELS } from './memory/pii.js'
import { memoryPath } from './memory/util.js'

export const SCHEMA_VERSION = 13

/** Retention caps for the two append-only tables. Oldest rows go first. */
export const MAX_SPANS_PER_SCOPE = 60000
export const MAX_ACTIVATIONS_PER_SCOPE = 20000

const jsonText = value => value === null || value === undefined ? null : bounded(JSON.stringify(redactData(value)), 4000)
const parseJson = (value, fallback) => {
  if (!value) return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

/**
 * Storage for harness revision trees, episodes, evidence and the append-only ledger.
 *
 * Design notes:
 * - Content-addressed: `blob` holds component bodies by sha256, so identical edits across
 *   revisions cost nothing and diffs are exact.
 * - `rev.parent` forms the version chain, which is what makes rollback-to-any-point and
 *   two-version diff cheap.
 * - Budgets live in `budget` and are reserved inside a transaction *before* a request is
 *   dispatched, so a crash cannot refund spent capacity.
 * - `ledger` is append-only: every adoption must be explainable after the fact.
 */
export class Store {
  constructor(path, { now = Date.now, maxNodes = 500, maxSpans = MAX_SPANS_PER_SCOPE, spanRetentionDays = 0, externalRetentionDays = 0, readOnly = false } = {}) {
    this.path = path
    this.now = now
    this.spanRetentionDays = spanRetentionDays
    this.externalRetentionDays = externalRetentionDays
    // 索引条数上限：可配置，默认 6 万条（本机实测约 330MB）。
    // 这是派生索引的上限，不是账本上限；超出只会让更早的会话退回 soul_expand 读取。
    this.maxSpans = maxSpans
    // The configured cap, so the automatic prune after every write honours `memory.maxNodes`
    // instead of a hard-coded 500 that only `/mem prune` could override.
    this.maxNodes = maxNodes
    if (path !== ':memory:' && !readOnly) mkdirSync(dirname(path), { recursive: true })
    this.readOnly = readOnly
    if (readOnly && path !== ':memory:' && !existsSync(path)) {
      throw new Error('记忆库不存在（' + path + '）：先启动一次 DSH 让它建库，再连只读出口。')
    }
    // 只读出口给外部工具用（MCP 子进程）。
    // 注意：WAL 库在 -shm 不存在时（DSH 没在运行），SQLite 的只读打开会直接报 SQLITE_CANTOPEN。
    // 这里不回退到读写连接：那会建 -shm、必要时 checkpoint，文件层面就不再是只读，
    // 与「只读出口不写库」的承诺不符。宁可报错，让用户先打开一次 DSH。
    if (readOnly) {
      try {
        this.db = new DatabaseSync(path, { readOnly: true })
      } catch (error) {
        throw new Error('记忆库打不开（' + path + '）：WAL 的 -shm 可能缺失或库正被占用。先在 DSH 里打开一次，再连只读出口。原始错误：' + (error?.message ?? error))
      }
    } else {
      this.db = new DatabaseSync(path)
    }
    // 200ms 在单个 DSH 进程里够用（同一连接串行执行），但多开一个 DSH、或用外部工具
    // 连同一个库（sqlite3 CLI、备份脚本）时太短：写入会直接抛 SQLITE_BUSY。
    // 5s 是 SQLite 常用的等待上限，正常路径永远不会等这么久。
    // 只读连接上 journal_mode=WAL 需要写权限，会直接抛错，所以整条 PRAGMA 要分开：
    // 只读只设会话级的等待与约束，不碰 journal 模式、也不开自动覆盖删除。
    this.db.exec(readOnly
      ? 'PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;'
      : 'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;')
    // query_only 只加在只读路径上：readOnly 打不开会直接抛错，不再退回读写连接，没有第二条路径要拦。
    if (readOnly) this.db.exec('PRAGMA query_only=ON;')
    const version = this.db.prepare('PRAGMA user_version').get().user_version
    if (version > SCHEMA_VERSION) {
      this.db.close()
      throw new Error(`数据库版本 ${version} 高于插件支持的 ${SCHEMA_VERSION}（${path}）`)
    }
    // 只读连接不跑迁移，版本旧了就一直旧着：与其让每次查询各自报「no such column」，
    // 不如启动就说清楚要先去 DSH 里升级一次。
    if (readOnly && version !== SCHEMA_VERSION) {
      this.db.close()
      throw new Error(`记忆库版本 ${version} 与插件支持的 ${SCHEMA_VERSION} 不一致（${path}）：先在 DSH 里打开一次让它升级，再连只读出口。`)
    }
    // 只读连接到此为止：迁移、备份、建表、ALTER 全部跳过。外部进程一启动就抢写锁，
    // 最坏会让 DSH 那边卡 5 秒或直接 SQLITE_BUSY；版本落后就交给 DSH 下次启动升级。
    if (readOnly) return
    try {
      // 升级前先整库备份：schema 9 的自动回填已经证明「先改再想」不可逆，备份失败就不迁移。
      if (path !== ':memory:' && version > 0 && version < SCHEMA_VERSION) this.backupBeforeMigration(version)
      // The span index is derived data, so a shape change drops and rebuilds it. That rebuild
      // must happen exactly once, on migration — putting it in the CREATE block below wiped the
      // index on every process start, which silently destroyed cross-session memory.
      if (version > 0 && version < 6) {
        this.db.exec('DROP TABLE IF EXISTS span_fts; DROP TABLE IF EXISTS span; DROP TABLE IF EXISTS span_meta;')
      }
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT OR IGNORE INTO meta VALUES ('epoch','0');

        CREATE TABLE IF NOT EXISTS blob(
          hash TEXT PRIMARY KEY,
          body TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          created INTEGER NOT NULL);

        CREATE TABLE IF NOT EXISTS rev(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          parent TEXT REFERENCES rev(id) ON DELETE SET NULL,
          tree TEXT NOT NULL,
          state TEXT NOT NULL,
          taxes INTEGER NOT NULL,
          created INTEGER NOT NULL,
          reason TEXT);
        CREATE INDEX IF NOT EXISTS rev_scope ON rev(scope, created);
        CREATE INDEX IF NOT EXISTS rev_state ON rev(scope, state);

        CREATE TABLE IF NOT EXISTS episode(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          task_key TEXT NOT NULL,
          trigger TEXT NOT NULL,
          from_rev TEXT NOT NULL REFERENCES rev(id) ON DELETE CASCADE,
          to_rev TEXT REFERENCES rev(id) ON DELETE SET NULL,
          divergence TEXT,
          target TEXT,
          lesson TEXT,
          cost TEXT,
          state TEXT NOT NULL,
          reason TEXT,
          created INTEGER NOT NULL,
          finished INTEGER);
        CREATE INDEX IF NOT EXISTS episode_scope ON episode(scope, created);
        CREATE INDEX IF NOT EXISTS episode_task ON episode(scope, task_key, created);
        CREATE INDEX IF NOT EXISTS episode_target ON episode(scope, target, state);

        CREATE TABLE IF NOT EXISTS evidence(
          id TEXT PRIMARY KEY,
          episode TEXT NOT NULL REFERENCES episode(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          path TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS evidence_episode ON evidence(episode, kind);

        CREATE TABLE IF NOT EXISTS lesson(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          kind TEXT NOT NULL,
          terms TEXT NOT NULL,
          task_key TEXT NOT NULL,
          task TEXT,
          summary TEXT NOT NULL,
          detail TEXT,
          success TEXT,
          divergence TEXT,
          trajectory TEXT,
          support INTEGER NOT NULL DEFAULT 1,
          contradictions INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'observed',
          episode TEXT,
          rev TEXT,
          last_reason TEXT,
          last_attempt INTEGER,
          created INTEGER NOT NULL,
          seen INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS lesson_scope ON lesson(scope, state, seen);
        CREATE INDEX IF NOT EXISTS lesson_rev ON lesson(rev);

        CREATE TABLE IF NOT EXISTS watch(
          rev TEXT PRIMARY KEY REFERENCES rev(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          task_key TEXT NOT NULL,
          remaining INTEGER NOT NULL,
          baseline TEXT NOT NULL,
          verdict TEXT,
          decided INTEGER,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS watch_open ON watch(scope, verdict);

        CREATE TABLE IF NOT EXISTS ledger(
          id TEXT PRIMARY KEY,
          rev TEXT,
          scope TEXT NOT NULL,
          action TEXT NOT NULL,
          actor TEXT NOT NULL,
          gate TEXT,
          detail TEXT,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS ledger_scope ON ledger(scope, created);

        CREATE TABLE IF NOT EXISTS budget(
          key TEXT PRIMARY KEY,
          day TEXT NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          reserved INTEGER NOT NULL DEFAULT 0);

        CREATE TABLE IF NOT EXISTS call(
          id TEXT PRIMARY KEY,
          episode TEXT REFERENCES episode(id) ON DELETE CASCADE,
          phase TEXT NOT NULL,
          day TEXT NOT NULL,
          input_bytes INTEGER NOT NULL,
          outcome TEXT NOT NULL,
          usage TEXT,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS call_day ON call(day);
        CREATE INDEX IF NOT EXISTS call_episode ON call(episode);

        -- Memory skeleton (1.5). State, not policy: no revision tree, no gate, no model call.
        CREATE TABLE IF NOT EXISTS node(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          kind TEXT NOT NULL,
          claim TEXT NOT NULL,
          terms TEXT NOT NULL,
          anchor TEXT,
          hash TEXT,
          source TEXT,
          session TEXT,
          seq INTEGER NOT NULL DEFAULT 0,
          pin INTEGER NOT NULL DEFAULT 0,
          valid_from INTEGER NOT NULL,
          valid_to INTEGER,
          recorded_at INTEGER NOT NULL,
          weight REAL NOT NULL DEFAULT 1.0,
          support INTEGER NOT NULL DEFAULT 1,
          hits INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'active',
          created INTEGER NOT NULL,
          seen INTEGER NOT NULL,
          sensitive INTEGER NOT NULL DEFAULT 0,
          sensitive_reason TEXT);
        CREATE INDEX IF NOT EXISTS node_scope ON node(scope, state, kind, seen);
        CREATE INDEX IF NOT EXISTS node_anchor ON node(scope, anchor);

        CREATE TABLE IF NOT EXISTS edge(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          src TEXT NOT NULL,
          dst TEXT NOT NULL,
          rel TEXT NOT NULL,
          w REAL NOT NULL DEFAULT 1.0,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS edge_scope ON edge(scope, src);
        CREATE INDEX IF NOT EXISTS edge_dst ON edge(scope, dst);

        -- Addressable span index (1.10). Derived data: it is rebuilt from the logs, so schema
        -- changes drop and recreate rather than migrate.
        --
        -- session is part of the identity. Sequence numbers restart at zero in every session,
        -- so a project-wide index keyed only by (scope, seq) cannot tell two sessions apart —
        -- and a project-wide watermark silently skips every session after the first.
        CREATE TABLE IF NOT EXISTS span(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          session TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL DEFAULT '',
          hash TEXT NOT NULL,
          text TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          sensitive INTEGER NOT NULL DEFAULT 0,
          sensitive_reason TEXT,
          created INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS span_hash ON span(scope, hash);
        CREATE TABLE IF NOT EXISTS span_meta(
          scope TEXT NOT NULL,
          session TEXT NOT NULL,
          watermark INTEGER NOT NULL DEFAULT -1,
          PRIMARY KEY(scope, session));

        -- 外部内容表：正文只存一份（span.text），FTS 不再复制一份 span_fts_content。
        -- 60k 条索引实测可省约 165MB；中文分词仍在写入时用 segment() 做，查询不变。
        CREATE VIRTUAL TABLE IF NOT EXISTS span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED, content='span', content_rowid='id');

        CREATE TABLE IF NOT EXISTS activation(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          node TEXT NOT NULL,
          query TEXT,
          at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS activation_scope ON activation(scope, at);

        COMMIT;
      `)
      // ALTERs run inside the same write transaction as the data migrations, and the column
      // list is re-read *after* BEGIN IMMEDIATE. Two DSH processes opening one v8 file used to
      // both see "no sensitive column", then the loser hit "duplicate column" and closed the
      // whole graph; the write lock now serialises the check and the ALTER together.
      this.tx(() => {
        const columns = (table) => this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
        if (!columns('episode').includes('lesson')) this.db.exec('ALTER TABLE episode ADD COLUMN lesson TEXT')
        this.db.exec('CREATE INDEX IF NOT EXISTS episode_lesson ON episode(lesson)')
        if (!columns('node').includes('sensitive')) this.db.exec('ALTER TABLE node ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0')
        if (!columns('node').includes('sensitive_reason')) this.db.exec('ALTER TABLE node ADD COLUMN sensitive_reason TEXT')
        if (!columns('span').includes('sensitive')) this.db.exec('ALTER TABLE span ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0')
        if (!columns('span').includes('sensitive_reason')) this.db.exec('ALTER TABLE span ADD COLUMN sensitive_reason TEXT')
        if (!columns('node').includes('session')) this.db.exec('ALTER TABLE node ADD COLUMN session TEXT')
        this.db.exec('CREATE INDEX IF NOT EXISTS node_session ON node(scope, session)')
        // schema 12: 同一会话的同一 seq 只能有一条记录；旧库按 (scope,hash) 去重会把
        // 不同会话里的相同文本吞掉，重建索引时覆盖不全。先按新键去重，再换唯一索引。
        if (version < 12) {
          // 唯一索引必须在去重之后建：旧库允许 (scope,session,seq) 重复，先建索引会让整个迁移失败。
          this.db.exec('DELETE FROM span WHERE id NOT IN (SELECT MIN(id) FROM span GROUP BY scope, session, seq)')
          this.db.exec('DROP INDEX IF EXISTS span_hash')
        }
        this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS span_occurrence ON span(scope, session, seq)')
        this.db.exec('CREATE INDEX IF NOT EXISTS span_hash ON span(scope, hash)')
        const addedCreated = !columns('span').includes('created')
        if (addedCreated) this.db.exec('ALTER TABLE span ADD COLUMN created INTEGER NOT NULL DEFAULT 0')
        this.db.exec('CREATE INDEX IF NOT EXISTS span_created ON span(scope, created)')
        // 只在刚补列时回填：老行没有写入时间，按升级时点补齐，避免保留期把历史一次清空。
        if (addedCreated) this.db.prepare('UPDATE span SET created=? WHERE created=0').run(this.now())

        // schema 13: 旧 span_fts 自带一份正文副本（span_fts_content），改成外部内容表后不再复制。
        // 旧表必须整表换掉：FTS5 不能就地改 content 选项。中文分词在这里按 segment() 重灌，
        // 直接 SELECT text 会把汉字整段当一个词，中文检索会坏。
        if (version < 13) {
          this.db.exec('DROP TABLE IF EXISTS span_fts')
          this.db.exec("CREATE VIRTUAL TABLE span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED, content='span', content_rowid='id')")
          this.rebuildSpanFts()
        }

        if (version < 3) this.scrubObservationData()
        // v7: spans used to be stored verbatim. Redact them in place rather than dropping the
        // table, because spans from earlier sessions cannot be re-ingested.
        if (version < 8) {
          this.scrubSpans()
          const update = this.db.prepare('UPDATE node SET claim=?, terms=? WHERE id=?')
          for (const row of this.db.prepare('SELECT id, claim FROM node').all()) {
            const claim = redactText(row.claim)
            if (claim !== row.claim) update.run(claim, JSON.stringify(termSet(claim)), row.id)
          }
        }
        // v9 的自动回填已经写进库里的标记保留（删掉等于悄悄改用户数据），但把来源写清楚，
        // 并交给 memory_sensitive list/unsensitive 复核撤销；新库与未标记节点不再自动标。
        if (version < 10) {
          this.db.prepare("UPDATE node SET sensitive_reason='历史标记（0.4.20 自动标记，请复核）' WHERE sensitive=1 AND (sensitive_reason IS NULL OR sensitive_reason='')").run()
        }
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
      })
      if (version > 0 && version < 8) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch (error) {
      this.db.close()
      throw new Error(`打开记忆数据库失败（${path}，schema ${version}）：${error?.message ?? error}`)
    }
  }

  /** Copy the database to <DSH home>/memory/backups before any schema change. */
  backupBeforeMigration(version) {
    const dir = memoryPath('backups')
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(dir, `schema${version}-${stamp}-${Math.random().toString(36).slice(2, 6)}.db`)
    try {
      this.db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`)
    } catch (error) {
      throw new Error(`升级前备份失败，未迁移（${file}）：${error?.message ?? error}`)
    }
    return file
  }

  close() { try { this.db.close() } catch { /* already closed */ } }

  /** One-time cleanup of pre-v3 observation metadata; never rewrite harness blobs. */
  scrubObservationData() {
    for (const row of this.db.prepare('SELECT * FROM lesson').all()) {
      const task = row.task === null ? null : redact(row.task)
      // Old tokens have lost credential context. Rebuild from safe text, or drop them.
      const fields = ['summary', 'detail', 'success', 'divergence', 'trajectory', 'last_reason']
      this.db.prepare(`UPDATE lesson SET task=?, terms=?, ${fields.map(k => `${k}=?`).join(',')} WHERE id=?`)
        .run(task, JSON.stringify(termSet(task ?? '')), ...fields.map(k => row[k] === null ? null : redactText(row[k])), row.id)
    }
    for (const row of this.db.prepare("SELECT * FROM meta WHERE key LIKE 'last:%' OR key LIKE 'observations:%'").all()) {
      let value = parseJson(row.value, null)
      if (value === null) value = row.key.startsWith('observations:') ? [] : {}
      value = redactData(value)
      if (row.key.startsWith('observations:') && Array.isArray(value)) value = value.map(item => ({ ...item, terms: [] }))
      this.db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(value), row.key)
    }
    for (const row of this.db.prepare('SELECT rev,baseline FROM watch').all()) {
      const value = redactData(parseJson(row.baseline, {}))
      value.taskTerms = []
      this.db.prepare('UPDATE watch SET baseline=? WHERE rev=?').run(JSON.stringify(value), row.rev)
    }
    for (const row of this.db.prepare('SELECT id,divergence FROM episode WHERE divergence IS NOT NULL').all()) {
      this.db.prepare('UPDATE episode SET divergence=? WHERE id=?').run(redactText(row.divergence), row.id)
    }
    for (const row of this.db.prepare('SELECT id,detail,gate FROM ledger').all()) {
      this.db.prepare('UPDATE ledger SET detail=?,gate=? WHERE id=?')
        .run(row.detail === null ? null : redactText(row.detail), row.gate === null ? null : redactText(row.gate), row.id)
    }
  }

  /** One-time redaction of spans written before v7. Only rows that actually change are rewritten. */
  scrubSpans() {
    const update = this.db.prepare('UPDATE span SET text=?, bytes=? WHERE id=?')
    for (const row of this.db.prepare('SELECT id, text FROM span').all()) {
      const text = redact(row.text)
      if (text === row.text) continue
      // The hash column stays as written: it only de-duplicates, and rehashing could collide
      // two spans that differed only in a secret.
      update.run(text, Buffer.byteLength(text), row.id)
    }
    // 外部内容 FTS 不支持逐行 UPDATE（它按 rowid 从 span 读正文）；改完正文整表重灌一次。
    this.rebuildSpanFts()
  }

  /** Rebuild span_fts from span.text, segmenting CJK the same way incremental ingest does. */
  rebuildSpanFts() {
    // 外部内容 FTS 上 DELETE FROM span_fts 会触发 malformed（FTS5 会去扫内容表）；
    // delete-all 是 FTS5 官方清空命令，只清索引、不动 span。
    this.db.exec("INSERT INTO span_fts(span_fts) VALUES('delete-all')")
    const insert = this.db.prepare('INSERT INTO span_fts(rowid, text, scope, session, seq) VALUES (?,?,?,?,?)')
    let last = 0
    for (;;) {
      const rows = this.db.prepare('SELECT id, text, scope, session, seq FROM span WHERE id>? ORDER BY id LIMIT 500').all(last)
      if (!rows.length) break
      for (const row of rows) insert.run(row.id, segment(row.text), row.scope, row.session, row.seq)
      last = Number(rows[rows.length - 1].id)
    }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const value = fn(); this.db.exec('COMMIT'); return value }
    catch (error) { try { this.db.exec('ROLLBACK') } catch { /* nested */ } throw error }
  }

  epoch() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key='epoch'").get()
    return row ? Number(row.value) : 0
  }

  bump() { this.db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='epoch'").run() }

  readMeta(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null
  }

  writeMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key, String(value))
  }

  /** Newest node of one kind, used to carry a session's last known position forward. */
  latestNode(scope, kind) {
    return this.parseNode(this.db.prepare(
      "SELECT * FROM node WHERE scope=? AND kind=? AND state='active' ORDER BY seen DESC, rowid DESC LIMIT 1").get(scope, kind))
  }

  // -- blobs ---------------------------------------------------------------

  put(text) {
    const key = hash(text)
    this.db.prepare('INSERT OR IGNORE INTO blob VALUES (?,?,?,?)').run(key, text, Buffer.byteLength(text), this.now())
    return key
  }

  get(key) {
    return this.db.prepare('SELECT body FROM blob WHERE hash=?').get(key)?.body ?? null
  }

  /** Materialise a tree ref into {path: text}. */
  materialize(revId) {
    const row = this.db.prepare('SELECT tree FROM rev WHERE id=?').get(revId)
    if (!row) throw new Error(`版本不存在: ${revId}`)
    const files = {}
    for (const [path, key] of Object.entries(JSON.parse(row.tree))) {
      const body = this.get(key)
      if (body === null) throw new Error(`组件正文缺失: ${path} (${key})`)
      files[path] = body
    }
    return files
  }

  // -- revisions -----------------------------------------------------------

  /** Persist a tree and return its revision id. Idempotent on identical content. */
  putRev(scope, files, { parent = null, state = 'draft', reason = null, taxes = 0 } = {}) {
    const refs = {}
    for (const [path, text] of Object.entries(files)) refs[path] = this.put(text)
    const canonical = JSON.stringify(Object.keys(refs).sort().map(p => [p, refs[p]]))
    // Blobs deduplicate globally; revisions must retain project and lineage identity.
    // Identical default trees in two projects must never share a rev row/watch state.
    const key = hash(JSON.stringify({ scope, parent, canonical }))
    const existing = this.db.prepare('SELECT id,state FROM rev WHERE id=?').get(key)
    if (existing) {
      if (existing.state === 'retired' && state !== 'retired') throw Object.assign(new Error('此版本已被回滚，不能自动重新激活'), {code:'retired_revision'})
      return key
    }
    this.db.prepare('INSERT INTO rev(id,scope,parent,tree,state,taxes,created,reason) VALUES (?,?,?,?,?,?,?,?)')
      .run(key, scope, parent, JSON.stringify(refs), state, taxes, this.now(), reason)
    return key
  }

  rev(key, scope) {
    const row = this.db.prepare('SELECT * FROM rev WHERE id=? AND scope=?').get(key, scope)
    return row ? { ...row, tree: JSON.parse(row.tree) } : null
  }

  latest(scope, states = ['stable', 'shadow']) {
    const slots = states.map(() => '?').join(',')
    return this.db.prepare(`SELECT * FROM rev WHERE scope=? AND state IN (${slots}) ORDER BY created DESC, rowid DESC LIMIT 1`)
      .get(scope, ...states) ?? null
  }

  setRevState(key, state) {
    this.db.prepare('UPDATE rev SET state=? WHERE id=?').run(state, key)
  }

  chain(scope, limit = 50) {
    return this.db.prepare('SELECT * FROM rev WHERE scope=? ORDER BY created DESC, rowid DESC LIMIT ?').all(scope, limit)
  }

  // -- episodes ------------------------------------------------------------

  createEpisode({ scope, taskKey, trigger, fromRev, divergence = null, target = null, lesson = null }) {
    const key = id()
    this.db.prepare('INSERT INTO episode(id,scope,task_key,trigger,from_rev,state,created) VALUES (?,?,?,?,?,?,?)')
      .run(key, scope, taskKey, trigger, fromRev, 'running', this.now())
    if (divergence) this.db.prepare('UPDATE episode SET divergence=? WHERE id=?').run(JSON.stringify(redactData(divergence)), key)
    if (target) this.db.prepare('UPDATE episode SET target=? WHERE id=?').run(target, key)
    if (lesson) this.db.prepare('UPDATE episode SET lesson=? WHERE id=?').run(lesson, key)
    return key
  }

  finishEpisode(key, { toRev = null, cost = null, state, reason = null }) {
    this.db.prepare('UPDATE episode SET to_rev=?, cost=?, state=?, reason=?, finished=? WHERE id=?')
      .run(toRev, cost ? JSON.stringify(cost) : null, state, reason, this.now(), key)
  }

  episode(key, scope) {
    const row = this.db.prepare('SELECT * FROM episode WHERE id=? AND scope=?').get(key, scope)
    if (!row) return null
    return {
      ...row,
      divergence: row.divergence ? JSON.parse(row.divergence) : null,
      cost: row.cost ? JSON.parse(row.cost) : null,
      evidence: this.db.prepare('SELECT id,kind,path,bytes FROM evidence WHERE episode=? ORDER BY created').all(key),
    }
  }

  recentEpisodes(scope, limit = 20) {
    return this.db.prepare('SELECT id,scope,task_key,trigger,target,lesson,state,reason,created,finished FROM episode WHERE scope=? ORDER BY created DESC, rowid DESC LIMIT ?')
      .all(scope, limit)
  }

  /** Newest finished episode for a target component, used for the 20-turn cooldown. */
  lastAdoption(scope) {
    return this.db.prepare("SELECT created FROM rev WHERE scope=? AND state IN ('stable','shadow') ORDER BY created DESC LIMIT 1").get(scope)?.created ?? 0
  }

  /** True when an unfinished episode exists for the same scope; only one runs at a time. */
  running(scope) {
    return this.db.prepare("SELECT id FROM episode WHERE scope=? AND state='running' LIMIT 1").get(scope)?.id ?? null
  }

  // -- evidence ------------------------------------------------------------

  addEvidence(episode, kind, text) {
    const key = id()
    const body = bounded(redactText(text), 24000)
    const path = `${kind}-${key}.txt`
    this.db.prepare('INSERT INTO evidence(id,episode,kind,path,bytes,created) VALUES (?,?,?,?,?,?)')
      .run(key, episode, kind, path, Buffer.byteLength(body), this.now())
    this.evidenceBody = this.evidenceBody ?? new Map()
    this.evidenceBody.set(key, body)
    this.db.prepare('INSERT OR REPLACE INTO blob VALUES (?,?,?,?)').run(`ev:${key}`, body, Buffer.byteLength(body), this.now())
    return { id: key, kind, path, bytes: Buffer.byteLength(body) }
  }

  readEvidence(key) { return this.get(`ev:${key}`) }

  // -- lessons -------------------------------------------------------------

  parseLesson(row) {
    return row ? {
      ...row,
      terms: parseJson(row.terms, []),
      detail: parseJson(row.detail, null),
      success: parseJson(row.success, null),
      divergence: parseJson(row.divergence, null),
    } : null
  }

  lesson(key) {
    return this.parseLesson(this.db.prepare('SELECT * FROM lesson WHERE id=?').get(key))
  }

  /**
   * Record one observed pattern. Matching is by kind plus task-term overlap, so a rephrased
   * request increments the same cluster instead of creating a new one. This is free: no model
   * call, no prompt injection, and the trajectory body is bounded before it is stored.
   */
  recordLesson({ scope, kind, taskKey, terms, task = null, summary, detail = null, success = null,
    divergence = null, trajectory = null }) {
    if (!scope || !kind || !taskKey) throw new Error('lesson 需要 scope/kind/taskKey')
    const now = this.now()
    const taskTerms = task != null ? termSet(task) : []
    const rows = this.db.prepare("SELECT * FROM lesson WHERE scope=? AND kind=? ORDER BY CASE state WHEN 'retired' THEN 0 WHEN 'compiled' THEN 1 ELSE 2 END, seen DESC")
      .all(scope, kind)
    const match = rows.find(row => sameTask(
      { taskKey: row.task_key, terms: parseJson(row.terms, []) },
      { taskKey, terms: taskTerms },
    ))
    const label = bounded(redact(String(task ?? '')), 600)
    const text = bounded(redact(String(summary ?? kind)), 600)
    if (match) {
      // Recurrence adds support but never reopens the lesson by itself. A compiled lesson is
      // already in the current version; a retired one has failed its paired gate twice. Only
      // an explicit rollback reverses a compiled lesson, otherwise retirement would mean
      // nothing and a pattern that fails validation forever would keep buying episodes.
      this.db.prepare(`UPDATE lesson SET
        support=support+1, seen=?, task=COALESCE(?,task), summary=?, detail=COALESCE(?,detail),
        success=COALESCE(?,success), divergence=COALESCE(?,divergence), trajectory=COALESCE(?,trajectory)
        WHERE id=?`)
        .run(now, label, text, jsonText(detail), jsonText(success), jsonText(divergence),
          trajectory === null ? null : bounded(redactText(String(trajectory)), 8000), match.id)
      return this.lesson(match.id)
    }
    const key = id()
    this.db.prepare(`INSERT INTO lesson(
      id,scope,kind,terms,task_key,task,summary,detail,success,divergence,trajectory,
      support,contradictions,attempts,state,episode,rev,last_reason,last_attempt,created,seen)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(key, scope, kind, JSON.stringify(taskTerms), taskKey, label, text,
        jsonText(detail), jsonText(success), jsonText(divergence),
        trajectory === null ? null : bounded(redactText(String(trajectory)), 8000),
        1, 0, 0, 'observed', null, null, null, null, now, now)
    this.pruneLessons(scope)
    return this.lesson(key)
  }

  /** Support threshold reached: visible as a candidate, still not a version or a prompt. */
  markLessonCandidate(key) {
    this.db.prepare("UPDATE lesson SET state='candidate' WHERE id=? AND state='observed'").run(key)
    return this.lesson(key)
  }

  pruneLessons(scope, limit = 200) {
    this.db.prepare(`DELETE FROM lesson WHERE scope=? AND state IN ('observed','candidate')
      AND id NOT IN (SELECT id FROM lesson WHERE scope=? AND state IN ('observed','candidate')
      ORDER BY seen DESC LIMIT ?)`).run(scope, scope, limit)
  }

  lessons(scope, { state = null, limit = 20 } = {}) {
    const rows = state
      ? this.db.prepare('SELECT * FROM lesson WHERE scope=? AND state=? ORDER BY seen DESC LIMIT ?').all(scope, state, limit)
      : this.db.prepare('SELECT * FROM lesson WHERE scope=? ORDER BY seen DESC LIMIT ?').all(scope, limit)
    return rows.map(row => this.parseLesson(row))
  }

  /** All matching trigger clusters, including durable retirement/compilation records. */
  matchingLessons(scope, reference, kinds) {
    const slots = kinds.map(() => '?').join(',')
    // No state/recency limit: retirement also applies to direct session runs.
    return this.db.prepare(`SELECT * FROM lesson WHERE scope=? AND kind IN (${slots}) ORDER BY seen DESC`)
      .all(scope, ...kinds).map(row => this.parseLesson(row))
      .filter(row => sameTask({ taskKey: row.task_key, terms: row.terms }, reference))
  }

  /** Supported clusters that may justify a paid compilation episode. */
  lessonCandidates(scope, threshold, { kinds = ['user_correction', 'tool_error', 'incomplete', 'recovery'], limit = 10, windowMs = null } = {}) {
    const slots = kinds.map(() => '?').join(',')
    // A stale cluster is not a recurring pattern. The window is optional so callers/tests can
    // inspect the whole pool, but the paid path only sees what was observed recently.
    const cutoff = windowMs === null ? 0 : this.now() - windowMs
    return this.db.prepare(`SELECT * FROM lesson
      WHERE scope=? AND state IN ('observed','candidate') AND kind IN (${slots})
        AND support>=? AND contradictions<2 AND seen>=?
      ORDER BY support DESC, seen DESC LIMIT ?`)
      .all(scope, ...kinds, threshold, cutoff, limit)
      .map(row => this.parseLesson(row))
  }

  /** Latest successful sample for the same task family, used as contrast evidence. */
  relatedLesson(scope, { taskKey, terms = [], kinds = ['resolved', 'recovery', 'verified_success'], limit = 100 } = {}) {
    const slots = kinds.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT * FROM lesson
      WHERE scope=? AND state!='retired' AND kind IN (${slots})
      ORDER BY seen DESC LIMIT ?`).all(scope, ...kinds, limit)
    for (const row of rows) {
      const lesson = this.parseLesson(row)
      if (sameTask({ taskKey: lesson.task_key, terms: lesson.terms }, { taskKey, terms })) return lesson
    }
    return null
  }

  /** Link an episode outcome back to its lesson. Rejections retire a cluster after two tries. */
  settleLesson(key, { state, rev = null, episode = null, reason = null }) {
    const row = this.db.prepare('SELECT * FROM lesson WHERE id=?').get(key)
    if (!row) return null
    const now = this.now()
    const attempts = row.attempts + 1
    const note = bounded(redact(String(reason ?? '')), 300)
    if (state === 'shadow') {
      this.db.prepare(`UPDATE lesson SET state='compiled', rev=?, episode=?, attempts=?, last_reason=?,
        last_attempt=?, seen=? WHERE id=?`).run(rev, episode, attempts, note, now, now, key)
    } else if (state === 'rejected') {
      const contradictions = row.contradictions + 1
      this.db.prepare(`UPDATE lesson SET state=?, rev=NULL, episode=?, contradictions=?, attempts=?,
        last_reason=?, last_attempt=?, seen=? WHERE id=?`)
        .run(contradictions >= 2 ? 'retired' : 'observed', episode, contradictions, attempts, note, now, now, key)
    } else {
      // Provider failure/interruption is not evidence against the experience; keep its status
      // (compiled/candidate/observed) but record the attempt so the next run can explain it.
      const keep = row.state === 'compiled' ? 'compiled' : row.state === 'candidate' ? 'candidate' : 'observed'
      this.db.prepare(`UPDATE lesson SET state=?, attempts=?, last_reason=?, last_attempt=?, seen=? WHERE id=?`)
        .run(keep, attempts, note, now, now, key)
    }
    return this.lesson(key)
  }

  /** A rolled-back revision invalidates the lessons it compiled. */
  reopenLessonsForRev(rev, scope) {
    const rows = this.db.prepare('SELECT id,contradictions FROM lesson WHERE rev=? AND scope=?').all(rev, scope)
    const now = this.now()
    for (const row of rows) {
      const contradictions = row.contradictions + 1
      this.db.prepare(`UPDATE lesson SET state=?, rev=NULL, contradictions=?, last_reason='revision_rolled_back',
        seen=? WHERE id=?`).run(contradictions >= 2 ? 'retired' : 'observed', contradictions, now, row.id)
    }
    return rows.length
  }

  lessonStats(scope) {
    const counts = { observed: 0, candidate: 0, compiled: 0, retired: 0 }
    for (const row of this.db.prepare('SELECT state, COUNT(*) n FROM lesson WHERE scope=? GROUP BY state').all(scope)) {
      counts[row.state] = row.n
    }
    const top = this.db.prepare(`SELECT id,kind,summary,support,contradictions,state,last_reason,seen
      FROM lesson WHERE scope=? AND state IN ('observed','candidate')
      ORDER BY support DESC, seen DESC LIMIT 5`).all(scope)
    return { counts, top }
  }

  callStatsForScope(scope) {
    return this.db.prepare(`SELECT c.phase, c.outcome, COUNT(*) n, COALESCE(SUM(c.input_bytes),0) bytes
      FROM call c JOIN episode e ON e.id=c.episode WHERE e.scope=?
      GROUP BY c.phase, c.outcome`).all(scope)
  }

  // -- memory skeleton -----------------------------------------------------

  /**
   * Persist extracted nodes and edges. Repeating the same node only raises its support:
   * recurrence is evidence, but it must never create a second copy of the same claim.
   */
  recordNodes(scope, { nodes = [], edges = [], close = null } = {}) {
    if (!scope || (!nodes.length && !edges.length)) return 0
    const now = this.now()
    this.tx(() => {
      // Claims this batch replaces are closed inside the same transaction: closing before
      // writing meant a crash in between lost the old row without gaining the new one.
      if (close && close.size) {
        const closing = this.db.prepare('UPDATE node SET valid_to=?, seen=? WHERE id=? AND valid_to IS NULL')
        for (const id of close) closing.run(now, now, id)
      }
      // retired 的节点不在这里复活：否则重放同一批抽取会静默撤销 retire / merge 去重。
      // 恢复只走显式的 dreaming restore。
      const insert = this.db.prepare(`INSERT INTO node(
        id,scope,kind,claim,terms,anchor,hash,source,session,seq,pin,valid_from,valid_to,recorded_at,
        weight,support,hits,state,created,seen,sensitive,sensitive_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET support=support+1, claim=excluded.claim,
        session=COALESCE(excluded.session, node.session),
        sensitive=MAX(node.sensitive, excluded.sensitive),
        sensitive_reason=COALESCE(excluded.sensitive_reason, node.sensitive_reason),
        seen=CASE WHEN node.state='active' THEN excluded.seen ELSE node.seen END`)
      for (const node of nodes) {
        const claim = bounded(redactText(String(node.claim ?? '')), 400)
        const kinds = piiKinds(claim)
        const sensitive = node.sensitive || kinds.length ? 1 : 0
        // 没有原因位的敏感标记等于不可复核：记下命中的类别，manual 标记也写清楚。
        const reason = node.sensitive_reason
          || (kinds.length ? kinds.map(kind => PII_LABELS[kind]).filter(Boolean).join('、') : '')
          || (node.sensitive ? '手动标记' : null)
        insert.run(node.id, scope, String(node.kind), claim, JSON.stringify(termSet(claim)),
          node.anchor ?? null, node.hash ?? null, node.source ?? null, node.session ?? null,
          Number(node.seq) || 0, node.pin ? 1 : 0, now, null, now, 1, 1, 0, 'active', now, now,
          sensitive, reason)
      }
      const link = this.db.prepare('INSERT OR IGNORE INTO edge(id,scope,src,dst,rel,w,created) VALUES (?,?,?,?,?,?,?)')
      for (const edge of edges) {
        if (!edge?.src || !edge?.dst) continue
        link.run(hash(`${scope}\u0000${edge.src}\u0000${edge.dst}\u0000${edge.rel}`),
          scope, edge.src, edge.dst, String(edge.rel), Number(edge.w) || 1, now)
      }
      this.pruneNodes(scope, this.maxNodes)
    })
    return nodes.length
  }

  /**
   * Keep the graph bounded, and prefer to let go of what was already let go of.
   *
   * The old rule kept the newest 500 by `seen` and deleted the rest, which is a recency policy
   * wearing a capacity policy's clothes: a decision that had been reused for weeks lost to a
   * progress line written thirty seconds ago. Deleting on age is the one thing this project
   * says it does not do.
   *
   * Two stages, and the order is the point:
   *   1. delete only nodes that were already retired *and* are old. Retirement is the reversible
   *      step; by the time a node reaches here a person has had a chance to `restore` it.
   *   2. if that was not enough, fall back to the old recency rule, but never touch a pinned
   *      node or one that was actually retrieved.
   *
   * The second stage keeps the table bounded even on a project that never calls `/mem sleep`.
   */
  pruneNodes(scope, limit = this.maxNodes) {
    // Stage 1: retired and settled. Nothing load-bearing, nothing recently reachable. With the
    // new switches off there are no retired nodes, so this deletes nothing and the default path
    // is unchanged.
    this.db.prepare(`DELETE FROM node WHERE scope=? AND pin=0 AND state='retired'
      AND seen < ?`).run(scope, this.now() - 30 * 24 * 3600 * 1000)
    // Stage 2: still over the cap. Oldest-first ranking, but retrieved nodes rank ahead of
    // equally old ones. This used to DELETE outright — `secure_delete=ON` then overwrote the
    // pages, so an "over the cap" project silently lost memories that had actually been
    // retrieved. Retirement is the reversible step: pin/restore still work, soul_recall still
    // finds them, and stage 1 reaps them 30 days later if nobody wants them back.
    const active = this.db.prepare(
      "SELECT COUNT(*) n FROM node WHERE scope=? AND pin=0 AND state='active'").get(scope)?.n ?? 0
    if (active > limit) {
      this.db.prepare(`UPDATE node SET state='retired' WHERE scope=? AND pin=0 AND state='active' AND id NOT IN (
        SELECT id FROM node WHERE scope=? AND pin=0 AND state='active'
        ORDER BY hits DESC, seen DESC LIMIT ?)`).run(scope, scope, limit)
    }
  }

  parseNode(row) {
    return row ? { ...row, terms: parseJson(row.terms, []), sensitive: Boolean(row.sensitive) } : null
  }

  activeNodes(scope, limit = 400, { includeSuperseded = false, kindFirst = false, includeSensitive = false } = {}) {
    // `kindFirst` 是给投影用的：先按 kind 优先级取，再按最近。否则十几轮之后，
    // 每轮十几条 progress 会把更早的 decision/artifact/reference 挤出 LIMIT 窗口，
    // 而 project() 的 kind 排序只作用于**已经取回来的**那部分 —— 卡片会永久看不到决策。
    // 默认 false，保持 recall / spread 等旧路径的顺序不变。
    const order = kindFirst
      ? `ORDER BY pin DESC, CASE kind
           WHEN 'constraint' THEN 0 WHEN 'reference' THEN 1 WHEN 'decision' THEN 2
           WHEN 'artifact' THEN 3 ELSE 4 END, seen DESC`
      : 'ORDER BY pin DESC, seen DESC'
    return this.db.prepare(`SELECT * FROM node WHERE scope=? AND state='active'
      ${includeSuperseded ? '' : 'AND valid_to IS NULL'}
      ${includeSensitive ? '' : 'AND sensitive=0'}
      ${order} LIMIT ?`).all(scope, limit).map(row => this.parseNode(row))
  }

  /** Close a node's validity interval. The row stays; only its claim on the present ends. */
  supersede(nodeId, at = this.now()) {
    return this.db.prepare('UPDATE node SET valid_to=?, seen=? WHERE id=? AND valid_to IS NULL')
      .run(at, at, nodeId).changes ?? 0
  }

  nodeRow(id) {
    return this.parseNode(this.db.prepare('SELECT * FROM node WHERE id=?').get(id))
  }

  /**
   * Term-overlap lookup. Deliberately lexical: an embedding would need a model at write time
   * and would make every recall unauditable.
   */
  searchNodes(scope, queryTerms, limit = 12, { includeSuperseded = false } = {}) {
    const wanted = new Set(queryTerms ?? [])
    if (!wanted.size) return []
    // 窗口必须跟 maxNodes 一致：固定 400 会在超过 400 个活跃节点的项目里，
    // 让最早的 constraint/decision 永远进不了词面打分（节点还在库里，但检索不到）。
    return this.activeNodes(scope, this.maxNodes, { includeSuperseded })
      .map(node => {
        const own = new Set(node.terms)
        let shared = 0
        for (const term of wanted) if (own.has(term)) shared++
        return { node, score: shared / Math.max(1, own.size + wanted.size - shared) }
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.node.seen - a.node.seen)
      .slice(0, limit)
      .map(entry => entry.node)
  }

  /** One hop out from the given nodes, in either direction. */
  neighbours(scope, ids) {
    if (!ids.length) return []
    const slots = ids.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT * FROM edge WHERE scope=? AND (src IN (${slots}) OR dst IN (${slots}))`)
      .all(scope, ...ids, ...ids)
    const other = new Set()
    for (const row of rows) other.add(ids.includes(row.src) ? row.dst : row.src)
    return [...other]
      .filter(id => !ids.includes(id))
      .map(id => this.nodeRow(id))
      // retired 节点不参与联想扩散：否则被清理的垃圾会从邻居那条路重新漏回上下文。
      .filter(node => node && node.state === 'active' && !node.sensitive)
  }

  /** Record that a node was surfaced. The log is the Hebbian signal and the GC evidence. */
  activate(scope, { node, query = null }) {
    this.db.prepare('INSERT INTO activation VALUES (?,?,?,?,?)').run(id(), scope, node, query, this.now())
    this.db.prepare('UPDATE node SET hits=hits+1, weight=MIN(3.0, weight+0.1), seen=? WHERE id=?').run(this.now(), node)
    this.pruneActivations(scope)
  }

  /**
   * Bound the activation log. Rows for deleted nodes go first — they can no longer move any
   * score — then the oldest rows past the cap, which contribute least to a power-law sum.
   */
  pruneActivations(scope, limit = MAX_ACTIVATIONS_PER_SCOPE) {
    const n = this.db.prepare('SELECT COUNT(*) n FROM activation WHERE scope=?').get(scope)?.n ?? 0
    if (n <= limit) return 0
    let removed = this.db.prepare('DELETE FROM activation WHERE scope=? AND node NOT IN (SELECT id FROM node WHERE scope=?)')
      .run(scope, scope).changes ?? 0
    if (n - removed > limit) {
      removed += this.db.prepare(`DELETE FROM activation WHERE scope=? AND rowid NOT IN (
        SELECT rowid FROM activation WHERE scope=? ORDER BY at DESC, rowid DESC LIMIT ?)`).run(scope, scope, limit).changes ?? 0
    }
    return removed
  }

  /** Evidence invalidated by a later state change: withheld from every projection. */
  markStale(nodeId, reason = null) {
    this.db.prepare("UPDATE node SET state='stale', valid_to=?, seen=? WHERE id=?").run(this.now(), this.now(), nodeId)
    return reason
  }

  memoryStats(scope) {
    const byKind = Object.fromEntries(this.db.prepare(
      "SELECT kind, COUNT(*) n FROM node WHERE scope=? AND state='active' GROUP BY kind").all(scope)
      .map(row => [row.kind, row.n]))
    const byState = Object.fromEntries(this.db.prepare(
      'SELECT state, COUNT(*) n FROM node WHERE scope=? GROUP BY state').all(scope)
      .map(row => [row.state, row.n]))
    const edges = this.db.prepare(`SELECT COUNT(*) n FROM edge WHERE scope=? AND
      src IN (SELECT id FROM node WHERE scope=? AND state='active')
      AND dst IN (SELECT id FROM node WHERE scope=? AND state='active')`).get(scope, scope, scope)?.n ?? 0
    const bytes = this.db.prepare("SELECT COALESCE(SUM(LENGTH(claim)),0) b FROM node WHERE scope=? AND state='active'")
      .get(scope)?.b ?? 0
    const pinned = this.db.prepare("SELECT COUNT(*) n FROM node WHERE scope=? AND pin=1 AND state='active'")
      .get(scope)?.n ?? 0
    const hits = this.db.prepare('SELECT COUNT(*) n FROM activation WHERE scope=?').get(scope)?.n ?? 0
    return { byKind, byState, edges, bytes, pinned, activations: hits }
  }

  // -- knowledge graph -----------------------------------------------------

  /**
   * Upsert one typed edge, accumulating weight.
   *
   * Weight is the point: an edge that keeps firing gets stronger, one that never does decays
   * away. That is the only mechanism here that makes the graph learn instead of merely record.
   */
  link(scope, { src, dst, rel, delta = 0.1, cap = 5, mode = 'add' }) {
    if (!scope || !src || !dst || src === dst) return null
    const id = hash(`${scope}\u0000${src}\u0000${dst}\u0000${rel}`)
    const existing = this.db.prepare('SELECT w FROM edge WHERE id=?').get(id)
    if (existing) {
      // Usage accumulates; similarity is a property and only ever takes its best value.
      if (mode === 'max') this.db.prepare('UPDATE edge SET w=MAX(w, MIN(?, ?)) WHERE id=?').run(cap, delta, id)
      else this.db.prepare('UPDATE edge SET w=MIN(?, w+?) WHERE id=?').run(cap, delta, id)
    }
    else {
      this.db.prepare('INSERT INTO edge(id,scope,src,dst,rel,w,created) VALUES (?,?,?,?,?,?,?)')
        .run(id, scope, src, dst, String(rel), Math.min(cap, delta), this.now())
    }
    return id
  }

  /** Every edge touching a node, strongest first. */
  edgesOf(scope, id) {
    return this.db.prepare('SELECT * FROM edge WHERE scope=? AND (src=? OR dst=?) ORDER BY w DESC')
      .all(scope, id, id)
  }

  /** Decay every edge and drop what has faded below noise. Returns how many were removed. */
  decayEdges(scope, { factor = 0.97, floor = 0.05 } = {}) {
    this.db.prepare('UPDATE edge SET w=w*? WHERE scope=?').run(factor, scope)
    return this.db.prepare('DELETE FROM edge WHERE scope=? AND w < ?').run(scope, floor).changes ?? 0
  }

  /** Every edge weight in a scope, for callers that score nodes by connectivity. */
  edgeWeights(scope) {
    return this.db.prepare('SELECT src, dst, w FROM edge WHERE scope=?').all(scope)
  }

  graphStats(scope) {
    const byRel = Object.fromEntries(this.db.prepare(
      `SELECT rel, COUNT(*) n, ROUND(AVG(w),2) avg FROM edge WHERE scope=? AND
       src IN (SELECT id FROM node WHERE scope=? AND state='active')
       AND dst IN (SELECT id FROM node WHERE scope=? AND state='active') GROUP BY rel`).all(scope, scope, scope)
      .map(row => [row.rel, { n: row.n, avg: row.avg }]))
    const hubs = this.db.prepare(`SELECT n.id, n.kind, n.claim, n.sensitive, COUNT(e.id) degree, ROUND(MAX(e.w),2) peak
      FROM node n JOIN edge e ON (e.src = n.id OR e.dst = n.id)
      JOIN node o ON o.id = CASE WHEN e.src = n.id THEN e.dst ELSE e.src END
      WHERE n.scope=? AND n.state='active' AND o.state='active' GROUP BY n.id ORDER BY degree DESC, peak DESC LIMIT 5`)
      .all(scope)
      // 度数照算，正文不能出库：/mem stats 与 /mem graph 原来把 claim 原样 JSON 返回。
      .map(row => ({ ...row, claim: row.sensitive ? '〔敏感内容已隐藏〕' : row.claim }))
    const edges = this.db.prepare(`SELECT COUNT(*) n FROM edge WHERE scope=? AND
      src IN (SELECT id FROM node WHERE scope=? AND state='active')
      AND dst IN (SELECT id FROM node WHERE scope=? AND state='active')`).get(scope, scope, scope)?.n ?? 0
    return { edges, byRel, hubs }
  }

  /** Nodes a person may need to review and un-mark, newest first. */
  sensitiveNodes(scope, limit = 50) {
    return this.db.prepare("SELECT * FROM node WHERE scope=? AND state='active' AND sensitive=1 ORDER BY seen DESC LIMIT ?")
      .all(scope, limit).map(row => this.parseNode(row))
  }

  /** Clear a node's sensitive bit so it can enter the injection pool again. */
  clearNodeSensitive(scope, nodeId) {
    return this.db.prepare('UPDATE node SET sensitive=0, sensitive_reason=NULL WHERE scope=? AND id=? AND sensitive=1')
      .run(scope, nodeId).changes ?? 0
  }

  // -- span index ----------------------------------------------------------

  /**
   * Store addressable spans, skipping duplicates by content hash.
   *
   * De-duplication is not an optimisation here: a long session repeats the same tool output
   * and the same error dozens of times, and without it those copies crowd the top of every
   * result list while the rest of the history stays invisible.
   */
  putSpans(scope, session, rows, { prune = true } = {}) {
    if (!rows?.length) return 0
    let added = 0
    this.tx(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO span(scope,session,seq,kind,hash,text,bytes,sensitive,sensitive_reason,created) VALUES (?,?,?,?,?,?,?,?,?,?)')
      const index = this.db.prepare('INSERT INTO span_fts(rowid, text, scope, session, seq) VALUES (?,?,?,?,?)')
      for (const row of rows) {
        const result = insert.run(scope, session, row.seq, String(row.kind ?? ''), row.hash, row.text, Buffer.byteLength(row.text),
          row.sensitive ? 1 : 0, row.sensitiveReason ?? null, Number(row.created ?? this.now()))
        if (!result.changes) continue
        // rowid ties the FTS row to the span row, so a result can carry its session and seq
        // without a second lookup — and without the seq collision two sessions would cause.
        index.run(Number(result.lastInsertRowid), segment(row.text), scope, session, row.seq)
        added++
      }
      if (added && prune) this.pruneSpans(scope)
    })
    return added
  }

  /**
   * Delete indexed rows through FTS5's delete command.
   *
   * span_fts is an external-content table: DELETE FROM span_fts is not supported and
   * surfaces as "database disk image is malformed". The delete command needs the same
   * segmented text that was indexed, which is segment(span.text) by construction.
   */
  deleteSpanFts(where, ...params) {
    const rows = this.db.prepare(`SELECT id, text, scope, session, seq FROM span WHERE ${where}`).all(...params)
    if (!rows.length) return 0
    const drop = this.db.prepare("INSERT INTO span_fts(span_fts, rowid, text, scope, session, seq) VALUES('delete', ?, ?, ?, ?, ?)")
    for (const row of rows) drop.run(row.id, segment(row.text), row.scope, row.session, row.seq)
    return rows.length
  }

  /**
   * Keep the span index bounded per project. Oldest rows go first (id is insertion order);
   * watermarks are left alone, so a pruned span is gone for good rather than re-ingested.
   */
  pruneSpans(scope, limit = null, options = {}) {
    const cap = Number(limit ?? this.maxSpans ?? MAX_SPANS_PER_SCOPE)
    const retentionDays = options.retentionDays ?? this.spanRetentionDays ?? 0
    const externalRetentionDays = options.externalRetentionDays ?? this.externalRetentionDays ?? 0
    const now = options.now ?? this.now()
    let removed = 0
    const drop = (days, external) => {
      if (!(days > 0)) return
      const cutoff = now - Math.max(0, Number(days)) * 86400000
      const shape = external ? "session LIKE '%:%'" : "session NOT LIKE '%:%'"
      const where = `scope=? AND created>0 AND created<? AND ${shape}`
      this.deleteSpanFts(where, scope, cutoff)
      removed += this.db.prepare(`DELETE FROM span WHERE ${where}`).run(scope, cutoff).changes ?? 0
    }
    drop(retentionDays, false)
    drop(externalRetentionDays, true)
    const n = this.db.prepare('SELECT COUNT(*) n FROM span WHERE scope=?').get(scope)?.n ?? 0
    if (n <= cap) return removed
    const cutoff = this.db.prepare('SELECT id FROM span WHERE scope=? ORDER BY id DESC LIMIT 1 OFFSET ?').get(scope, cap)?.id
    if (cutoff === undefined) return removed
    this.deleteSpanFts('scope=? AND id<=?', scope, cutoff)
    removed += this.db.prepare('DELETE FROM span WHERE scope=? AND id<=?').run(scope, cutoff).changes ?? 0
    return removed
  }

  spanWatermark(scope, session) {
    return this.db.prepare('SELECT watermark FROM span_meta WHERE scope=? AND session=?').get(scope, session)?.watermark ?? -1
  }

  setSpanWatermark(scope, session, seq) {
    this.db.prepare(`INSERT INTO span_meta(scope,session,watermark) VALUES (?,?,?)
      ON CONFLICT(scope,session) DO UPDATE SET watermark=MAX(watermark, excluded.watermark)`).run(scope, session, seq)
  }

  spanCoverage(scope) {
    const row = this.db.prepare('SELECT COUNT(*) n, MIN(seq) a, MAX(seq) b, COUNT(DISTINCT session) s FROM span WHERE scope=?').get(scope)
    return { spans: row?.n ?? 0, from: row?.a ?? null, to: row?.b ?? null, sessions: row?.s ?? 0 }
  }

  /** Per-session indexed shape, for coverage reports against the real session ledger. */
  spanSessions(scope) {
    return this.db.prepare(`SELECT s.session, COUNT(*) n, MIN(s.seq) a, MAX(s.seq) b,
      COALESCE(m.watermark, -1) watermark FROM span s
      LEFT JOIN span_meta m ON m.scope=s.scope AND m.session=s.session
      WHERE s.scope=? GROUP BY s.session ORDER BY s.session`).all(scope)
  }

  /** Nodes written before schema 12 have no session pointer; doctor reports the gap. */
  countNodesWithoutSession(scope) {
    return this.db.prepare("SELECT COUNT(*) n FROM node WHERE scope=? AND (session IS NULL OR session='')").get(scope)?.n ?? 0
  }

  /** Drop the derived index for one project. The ledger is untouched and memory_reindex rebuilds. */
  clearSpans(scope) {
    this.tx(() => {
      // delete-all clears the whole external-content index; rebuild then re-adds every
      // remaining scope from its span rows. Per-row delete commands would be slower here
      // because a reindex clears tens of thousands of rows at once.
      this.db.exec("INSERT INTO span_fts(span_fts) VALUES('delete-all')")
      this.db.prepare('DELETE FROM span WHERE scope=?').run(scope)
      this.db.prepare('DELETE FROM span_meta WHERE scope=?').run(scope)
      this.rebuildSpanFts()
    })
  }

  /**
   * Full-text search over stored spans. bm25 is lower-is-better.
   *
   * `external` filters by session shape *inside* the query: another agent's transcript
   * carries a `agent:session` id. Filtering after LIMIT would let local rows push external
   * hits out of the window, which reads to the caller as "that store has nothing".
   */
  searchSpans(scope, match, limit, { external = null } = {}) {
    const filter = external === true ? " AND s.session LIKE '%:%'"
      : external === false ? " AND s.session NOT LIKE '%:%'" : ''
    return this.db.prepare(`SELECT s.seq, s.session, s.text, s.sensitive, s.sensitive_reason, bm25(span_fts) score
      FROM span_fts JOIN span s ON s.id = span_fts.rowid
      WHERE span_fts MATCH ? AND span_fts.scope=?${filter}
      ORDER BY score LIMIT ?`).all(match, scope, limit)
  }

  /** Substring fallback for queries the tokenizer cannot express (paths, mixed scripts). */
  findSpans(scope, needle, limit, { external = null, session = null, offset = 0 } = {}) {
    const text = String(needle ?? '')
    // 空串会匹配全表；`_` 是 LIKE 的单字符通配符，不转义会捞回一堆不相干的行。
    if (!text.trim()) return []
    const escaped = text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
    const filter = external === true ? " AND session LIKE '%:%'"
      : external === false ? " AND session NOT LIKE '%:%'" : ''
    const scoped = session ? ' AND session=?' : ''
    const params = [scope, `%${escaped}%`]
    if (session) params.push(session)
    params.push(Math.max(0, Math.floor(Number(limit) || 0)), Math.max(0, Math.floor(Number(offset) || 0)))
    return this.db.prepare(`SELECT seq, session, text, sensitive, sensitive_reason FROM span WHERE scope=? AND text LIKE ? ESCAPE '\\'${filter}${scoped} ORDER BY seq DESC LIMIT ? OFFSET ?`)
      .all(...params)
  }

  /** Count substring hits without materialising rows (grep countOnly / pagination). */
  countSpans(scope, needle, { external = null, session = null } = {}) {
    const text = String(needle ?? '')
    if (!text.trim()) return 0
    const escaped = text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
    const filter = external === true ? " AND session LIKE '%:%'"
      : external === false ? " AND session NOT LIKE '%:%'" : ''
    const scoped = session ? ' AND session=?' : ''
    const params = [scope, `%${escaped}%`]
    if (session) params.push(session)
    return this.db.prepare(`SELECT COUNT(*) n FROM span WHERE scope=? AND text LIKE ? ESCAPE '\\'${filter}${scoped}`)
      .get(...params)?.n ?? 0
  }

  /** Recent span rows for regex grep; the cap keeps one query bounded. */
  scanSpans(scope, { external = null, session = null, limit = 5000 } = {}) {
    const filter = external === true ? " AND session LIKE '%:%'"
      : external === false ? " AND session NOT LIKE '%:%'" : ''
    const scoped = session ? ' AND session=?' : ''
    const params = [scope]
    if (session) params.push(session)
    params.push(Math.max(1, Math.floor(Number(limit) || 5000)))
    return this.db.prepare(`SELECT seq, session, text, sensitive, sensitive_reason FROM span WHERE scope=?${filter}${scoped} ORDER BY id DESC LIMIT ?`)
      .all(...params)
  }

  // -- watch ---------------------------------------------------------------

  openWatch(rev, scope, taskKey, baseline, window) {
    this.db.prepare("INSERT OR REPLACE INTO watch(rev,scope,task_key,remaining,baseline,verdict,decided,created) VALUES (?,?,?,?,?,NULL,NULL,?)")
      .run(rev, scope, taskKey, window, JSON.stringify(baseline), this.now())
  }

  openWatches(scope) {
    return this.db.prepare('SELECT * FROM watch WHERE scope=? AND verdict IS NULL ORDER BY created').all(scope)
      .map(r => ({ ...r, baseline: JSON.parse(r.baseline) }))
  }

  decideWatch(rev, verdict) {
    this.db.prepare('UPDATE watch SET verdict=?, decided=? WHERE rev=?').run(verdict, this.now(), rev)
  }

  /** Decrement remaining tasks; returns the updated row. */
  consumeWatch(rev) {
    this.db.prepare('UPDATE watch SET remaining=MAX(0,remaining-1) WHERE rev=?').run(rev)
    const row = this.db.prepare('SELECT * FROM watch WHERE rev=?').get(rev)
    return row ? { ...row, baseline: JSON.parse(row.baseline) } : null
  }

  // -- ledger --------------------------------------------------------------

  log({ rev = null, scope, action, actor, gate = null, detail = null }) {
    const key = id()
    this.db.prepare('INSERT INTO ledger VALUES (?,?,?,?,?,?,?,?)')
      .run(key, rev, scope, action, actor, gate ? JSON.stringify(redactData(gate)) : null,
        detail === null ? null : bounded(typeof detail === 'string' ? redactText(detail) : JSON.stringify(redactData(detail)), 4000), this.now())
    return key
  }

  ledger(scope, limit = 30) {
    return this.db.prepare('SELECT * FROM ledger WHERE scope=? ORDER BY rowid DESC LIMIT ?').all(scope, limit)
      .map(r => ({ ...r, gate: r.gate ? JSON.parse(r.gate) : null }))
  }

  // -- budget --------------------------------------------------------------

  /**
   * Reserve capacity across several independent dimensions at once.
   * All-or-nothing: if any dimension would exceed its limit, nothing is taken.
   * Reserved capacity is never refunded, matching the "no retry of paid work" rule.
   */
  reserve({ day: dayKey, dims, episode = null, phase = 'edit', inputBytes = 0 }) {
    return this.tx(() => {
      // All-or-nothing across dimensions: a partial reservation would let one dimension
      // starve while another over-spends.
      for (const [key, { limit, amount, lifetime = false }] of Object.entries(dims)) {
        const row = this.db.prepare('SELECT * FROM budget WHERE key=?').get(key)
        const used = row && (lifetime || row.day === dayKey) ? row.used : 0
        if (used + amount > limit) return { ok: false, key, used, limit, amount }
      }
      // Capacity is spent immediately, not held: this plugin never retries paid work, so
      // there is no window in which a reservation should be released.
      for (const [key, { amount, lifetime = false }] of Object.entries(dims)) {
        this.db.prepare(`INSERT INTO budget(key,day,used,reserved) VALUES (?,?,?,0)
          ON CONFLICT(key) DO UPDATE SET
            used=CASE WHEN ? OR budget.day=excluded.day THEN budget.used+excluded.used ELSE excluded.used END,
            reserved=0, day=excluded.day`)
          .run(key, lifetime ? '*' : dayKey, amount, lifetime ? 1 : 0)
      }
      const callId = id()
      this.db.prepare('INSERT INTO call(id,episode,phase,day,input_bytes,outcome,created) VALUES (?,?,?,?,?,?,?)')
        .run(callId, episode, phase, dayKey, inputBytes, 'reserved', this.now())
      return { ok: true, callId }
    })
  }

  /** Record the outcome of an already-reserved call. Usage may stay unknown, never zero. */
  settle(callId, outcome, usage = null) {
    this.db.prepare('UPDATE call SET outcome=?, usage=? WHERE id=?')
      .run(outcome, usage ? JSON.stringify(usage) : null, callId)
  }

  budgetState(dayKey, keys, lifetimeKeys = []) {
    const out = {}
    for (const key of keys) {
      const row = this.db.prepare('SELECT * FROM budget WHERE key=?').get(key)
      out[key] = row && (lifetimeKeys.includes(key) || row.day === dayKey) ? { used: row.used, reserved: row.reserved } : { used: 0, reserved: 0 }
    }
    return out
  }

  callStats(dayKey) {
    return this.db.prepare('SELECT phase, outcome, COUNT(*) AS n FROM call WHERE day=? GROUP BY phase, outcome').all(dayKey)
  }

  integrity() {
    return {
      integrity: this.db.prepare('PRAGMA integrity_check').get().integrity_check,
      foreignKeys: this.db.prepare('PRAGMA foreign_key_check').all().length,
      epoch: this.epoch(),
    }
  }
}

export { day, clean }
