#!/usr/bin/env node
// dsh-soul-memory — 只读 MCP 出口（stdio）
//
// 让 Cursor / Claude Code 等外部工具读同一份记忆库。写入永远只走 DSH 里的插件：
// 这里用只读连接打开 SQLite，只注册查询类工具，没有任何写路径。
//
// 用法：dsh-soul-memory-mcp [--db <evolve.sqlite>] [--cwd <项目目录>] [--profile desktop] [--home <DSH_HOME>]
// db 默认与插件一致：<DSH_HOME 或 ~/.dsh>/dsh-soul/<profile>/evolve.sqlite
//
// 注意：stdout 只能输出 JSON-RPC 行。任何日志（包括依赖里的 console.log）一律转去 stderr，
// 否则协议流会错位，客户端表现为「一连就断」。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Store } from '../src/store.js'
import { projectScope } from '../src/util.js'
import { recall, standingConstraints } from '../src/memory.js'
import { searchIndex, grepSpans, looksLiteral } from '../src/span-index.js'

// 依赖里的 console.log 会直接写进 stdout。在加载任何会打印的模块之后、开始读 stdin 之前换掉。
for (const method of ['log', 'info', 'debug', 'warn', 'trace']) {
  console[method] = (...parts) => process.stderr.write(parts.map((p) => (typeof p === 'string' ? p : String(p))).join(' ') + '\n')
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) { out[key] = next; i += 1 } else { out[key] = true }
  }
  return out
}

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0' }
  catch { return '0.0.0' }
})()

const args = parseArgs(process.argv.slice(2))
// 核心记忆与库必须同源：子进程通常不继承 DSH_HOME，只给 --db 时也要能反推出 home。
// 库的布局是 <home>/dsh-soul/<profile>/evolve.sqlite，反推失败就退回默认 home。
const explicitDb = String(args.db || process.env.DSH_SOUL_DB || '').trim()
let home = String(args.home || process.env.DSH_HOME || '').trim()
if (!home && explicitDb) {
  const dbDir = dirname(resolve(explicitDb))
  if (basename(dirname(dbDir)) === 'dsh-soul') home = dirname(dirname(dbDir))
}
if (!home) home = join(homedir(), '.dsh')
const profile = String(args.profile || process.env.DSH_PROFILE || 'desktop')
const dbPath = explicitDb || join(home, 'dsh-soul', profile, 'evolve.sqlite')
// 记忆目录默认 <home>/memory；--memory-dir 可直接指到别的目录。
const memDir = args['memory-dir'] ? resolve(String(args['memory-dir'])) : join(home, 'memory')
// 某些模块会读 DSH_HOME；写回解析后的值，避免 --db 与核心记忆从两个地方取数。
process.env.DSH_HOME = home
const cwd = String(args.cwd || process.cwd())
const scope = projectScope({ header: { cwd } })

let store = null
function db() {
  if (!store) store = new Store(dbPath, { readOnly: true })
  return store
}

function scopeOf(input = {}) {
  const own = String(input.cwd || '').trim()
  return own ? projectScope({ header: { cwd: own } }) : scope
}

function dedupeConstraints(constraints, hits) {
  const taken = new Set((hits ?? []).map((row) => row.id))
  return (constraints ?? []).filter((row) => !taken.has(row.id))
}

function runRecall(input = {}) {
  const query = String(input.query ?? '')
  if (!query.trim()) throw new Error('query 不能为空')
  const callScope = scopeOf(input)
  const callCwd = String(input.cwd || '').trim() || cwd
  const source = ['auto', 'quote', 'graph'].includes(input.source) ? input.source : 'auto'
  const k = Math.max(1, Math.min(5, Number(input.k) || 3))
  // 约束保底槽位：三条来源都要有，否则 source=quote/graph 时它恒为空。
  const constraints = standingConstraints(db(), callScope)
  // source=graph 只查图谱；source=quote 跳过图谱直接翻原文。
  const graph = source === 'quote'
    ? { hits: [], neighbours: [] }
    : recall(db(), callScope, query, { limit: 6, constraints: false })
  let spans = []
  let searched = null
  const literal = looksLiteral(query)
  if (source !== 'graph' && (source === 'quote' || literal || graph.hits.length < 2)) {
    const found = searchIndex(db(), callScope, query, { limit: k, maxBytes: 4000 })
    searched = found.searched
    spans = found.spans.map((row) => ({ ...row, match: 'quote' }))
  }
  const nodes = [
    ...dedupeConstraints(constraints, graph.hits).map((row) => ({ ...row, evidence: '图谱摘要', label: '[约束]' })),
    ...(graph.hits ?? []).map((row) => ({ ...row, evidence: '图谱摘要', label: '[摘要]' })),
  ]
  const confidence = spans.some((row) => row.exact)
    ? 'strong'
    : (spans.length || graph.hits.length || constraints.length ? 'weak' : 'none')
  return {
    query,
    scope: callScope,
    cwd: callCwd,
    confidence,
    nodes,
    neighbours: (graph.neighbours ?? []).map((row) => ({ ...row, evidence: '关联推断', label: '[推断]' })),
    spans: spans.map((row) => ({ ...row, evidence: '原文副本', label: '[账本]' })),
    ...(searched ? { retrieval: searched } : {}),
    note: '只读出口：原文副本来自会话日志脱敏索引，可能不是逐字原话；写入请回到 DSH 会话。'
      + (spans.length || nodes.length ? '' : `范围是 cwd=${callCwd}（scope=${callScope}）；结果为空多半是这里没对上，传 cwd 指定项目目录再试。`),
  }
}

function runGrep(input = {}) {
  const query = String(input.query ?? '')
  const found = grepSpans(db(), scopeOf(input), query, {
    limit: Math.max(1, Math.min(20, Number(input.limit) || 5)),
    regex: !!input.regex,
    maxBytes: 4000,
  })
  return { ...found, note: '只读出口；-1 表示没有命中，不等于没发生过。' }
}

function runBrief() {
  const read = (name) => { try { return readFileSync(join(memDir, name), 'utf8') } catch { return '' } }
  let notes = []
  try {
    const parsed = JSON.parse(read('index.json') || '{}')
    notes = (Array.isArray(parsed.notes) ? parsed.notes : [])
      .filter((note) => note && note.id && !note.sensitive && !note.missing)
      .slice(0, 12)
      .map((note) => ({ id: note.id, title: note.title, tags: note.tags ?? [] }))
  } catch { /* 索引坏了就当没有归档条目；正文仍可从 notes/ 读 */ }
  const core = read('MEMORY.md')
  return {
    core: core.length > 3000 ? core.slice(0, 3000) + '\n…（已截断）' : core,
    notes,
    codingChars: read('CODING.md').length,
    db: dbPath,
    memoryDir: memDir,
    note: '核心记忆 + 归档索引。要细节用 soul_recall / soul_grep。',
  }
}

const TOOLS = [
  {
    name: 'soul_recall',
    description: '只读检索本机跨会话记忆：图谱摘要 + 会话原文副本，并带约束保底槽位。source=auto（默认）/quote（只翻原文）/graph（只查图谱）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词：路径、错误码、人名或一句话' },
        k: { type: 'number', description: '原文条数 1-5，默认 3' },
        source: { type: 'string', enum: ['auto', 'quote', 'graph'], description: '检索层' },
        cwd: { type: 'string', description: '项目目录（决定 scope）；不传用进程 cwd' },
      },
      required: ['query'],
    },
  },
  {
    name: 'soul_grep',
    description: '只读精确检索会话原文：按字面量或正则找路径、错误码、命令、行号，只返回命中的位置与短片段。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '字面量或正则（regex=true 时）' },
        limit: { type: 'number', description: '最多几条，默认 5' },
        regex: { type: 'boolean', description: '把 query 当正则' },
        cwd: { type: 'string', description: '项目目录（决定 scope）；不传用进程 cwd' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_brief',
    description: '只读查看核心记忆（MEMORY.md）与最近归档记忆索引，用来判断“记住了什么”。',
    inputSchema: { type: 'object', properties: {} },
  },
]

function callTool(name, input) {
  if (name === 'soul_recall') return runRecall(input)
  if (name === 'soul_grep') return runGrep(input)
  if (name === 'memory_brief') return runBrief()
  throw new Error('未知工具：' + name)
}

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function handle(request) {
  const id = request.id
  const method = request.method
  if (method === 'initialize') {
    reply({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-soul-memory-readonly', version: VERSION },
      },
    })
    return
  }
  if (method === 'notifications/initialized') return
  if (method === 'ping') { reply({ jsonrpc: '2.0', id, result: {} }); return }
  if (method === 'tools/list') { reply({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return }
  if (method === 'tools/call') {
    const name = request.params?.name
    try {
      const value = callTool(name, request.params?.arguments ?? {})
      reply({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
    } catch (error) {
      reply({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '读取失败：' + (error?.message ?? error) }], isError: true } })
    }
    return
  }
  if (id !== undefined) reply({ jsonrpc: '2.0', id, error: { code: -32601, message: '不支持的方法：' + method } })
}

function closeStore() {
  try { store?.close() } catch { /* 关不掉也不影响退出 */ }
  store = null
}
function shutdown(code = 0) {
  closeStore()
  process.exit(code)
}
process.once('SIGTERM', () => shutdown(0))
process.once('SIGINT', () => shutdown(0))
// 未捕获的异常如果留在默认处理器里，Node 会打印到 stderr 后把进程带走；
// 客户端看到的是连接断开。这里明确关库再退，至少不留下半开的事务。
process.on('uncaughtException', (error) => { process.stderr.write('uncaught: ' + String(error?.stack ?? error) + '\n'); shutdown(1) })
process.on('unhandledRejection', (error) => { process.stderr.write('unhandled: ' + String(error?.stack ?? error) + '\n'); shutdown(1) })

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, at).trim()
    buffer = buffer.slice(at + 1)
    if (!line) continue
    let request
    try { request = JSON.parse(line) } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } })
      continue
    }
    try { handle(request) } catch (error) {
      reply({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32603, message: String(error?.message ?? error) } })
    }
  }
})
// stdin 结束表示客户端走了：关库后让事件循环自然退出。
// 这里不能直接 process.exit()：stdout 是异步管道，最后一条响应可能还没 flush 出去。
process.stdin.on('end', () => { closeStore(); process.exitCode = 0 })
