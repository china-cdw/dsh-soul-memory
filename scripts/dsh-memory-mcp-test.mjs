// MCP 只读出口的协议级测试：真的把 JSON-RPC 打进 stdin，再逐行解析 stdout。
// 这些错误（stdout 混入日志、source=graph 不查图谱、--db 与核心记忆不同源）
// 只靠读代码看不出来，必须跑一次子进程。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { Store } from '../src/store.js'
import { projectScope } from '../src/util.js'

const bin = fileURLToPath(new URL('../bin/mcp.js', import.meta.url))
const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
const home = mkdtempSync(join(tmpdir(), 'dsh-soul-mcp-'))
const dbPath = join(home, 'dsh-soul', 'desktop', 'evolve.sqlite')
const cwd = join(home, 'work')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(home, 'memory'), { recursive: true })
writeFileSync(join(home, 'memory', 'MEMORY.md'), '# 核心\nMCP 测试核心记忆')

const scope = projectScope({ header: { cwd } })
const writer = new Store(dbPath)
try {
  writer.putSpans(scope, 's-mcp', [{ seq: 1, kind: 'x', text: 'SynapseVault 只读出口测试行', hash: 'mcp-1' }])
  writer.recordNodes(scope, {
    nodes: [{ id: 'n-mcp-1', kind: 'decision', claim: 'SynapseVault 用 Python 守护进程共享记忆库' }],
  })
} finally { writer.close() }

function rpc() {
  const child = spawn(process.execPath, [bin, '--db', dbPath, '--cwd', cwd], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: '' },
  })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { err += chunk })
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'soul_recall', arguments: { query: 'SynapseVault', source: 'graph' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'soul_recall', arguments: { query: 'SynapseVault', source: 'quote' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_brief', arguments: {} } },
  ]
  child.stdin.write(requests.map((r) => JSON.stringify(r)).join('\n') + '\n')
  // 主动关 stdin：真实客户端就是这么收尾的。服务端要在读完最后一行后把响应写完再退出，
  // 用 SIGTERM 杀掉测不出「退出时截断 stdout」这类问题。
  child.stdin.end()
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程 15s 内没有自然退出；stderr=' + err)), 15000)
    child.once('close', (code) => { clearTimeout(timer); resolve(code) })
  })
  return done.then((code) => {
    const responses = out.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    return { child, responses, err, code }
  })
}

const { child, responses, err, code } = await rpc()
const byId = new Map(responses.map((r) => [r.id, r]))

await test('stdout 每行都是 JSON-RPC，没有日志混入', () => {
  assert.equal(responses.length, 5, '应有 5 条响应：' + JSON.stringify(responses) + ' stderr=' + err)
})

await test('stdin 关闭后自然退出，退出码 0，响应不丢', () => {
  assert.equal(code, 0, '退出码应为 0，实际 ' + code + ' stderr=' + err)
})

await test('initialize 版本来自 package.json，tools/list 只有三个只读工具', () => {
  assert.equal(byId.get(1).result.serverInfo.version, pkg.version)
  assert.deepEqual(byId.get(2).result.tools.map((t) => t.name).sort(), ['memory_brief', 'soul_grep', 'soul_recall'])
})

await test('source=graph 真的查图谱：节点带 [摘要]', () => {
  const value = JSON.parse(byId.get(3).result.content[0].text)
  assert.ok(value.nodes.some((row) => row.label === '[摘要]' && /SynapseVault/.test(row.claim)), '没有图谱命中：' + JSON.stringify(value.nodes))
})

await test('source=quote 不查图谱，也不返回图谱摘要', () => {
  const value = JSON.parse(byId.get(4).result.content[0].text)
  assert.ok(value.spans.length > 0, '原文应命中：' + JSON.stringify(value))
  assert.ok(!value.nodes.some((row) => row.label === '[摘要]'), 'quote 不该带图谱摘要：' + JSON.stringify(value.nodes))
})

await test('只给 --db 时 memory_brief 也能读到同一 home 的核心记忆', () => {
  const value = JSON.parse(byId.get(5).result.content[0].text)
  assert.match(value.core, /MCP 测试核心记忆/)
  assert.equal(value.memoryDir.replace(/\\/g, '/'), join(home, 'memory').replace(/\\/g, '/'))
})

rmSync(home, { recursive: true, force: true })
