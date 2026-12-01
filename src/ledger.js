// dsh-soul-memory — 会话账本读取（只读）
//
// 为什么需要它：soul_expand 一直只能展开“当前会话”，因为宿主只把当前 session 传进来。
// 但账本就在 <dshHome>/sessions/<项目目录>/<sessionId>/session.v4.jsonl.zstd，历史会话
// 完全可以按需读取。这里只做三件事：定位、解压、校验；不写盘、不建索引、不猜项目。
//
// 文件是多个独立 zstd frame 拼接的（不是一个大 frame）。Node 的
// zstdDecompressSync(整个 Buffer) 只会解出第一帧，流式解压在第二帧报
// “Unknown frame descriptor”。所以这里先按格式扫出每个 frame 的边界，再逐帧解压。

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { memoryHome } from './memory/util.js'

const ZSTD_MAGIC = 0xfd2fb528
const SKIP_MAGIC_MIN = 0x184d2a50
const SKIP_MAGIC_MAX = 0x184d2a5f
const MAX_LEDGER_BYTES = 256 * 1024 * 1024
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,79}$/

export const sessionsRoot = () => join(memoryHome(), 'sessions')

/** DSH 的项目目录名：盘符冒号去掉，路径分隔符换成 -，前后各加 --。 */
export function projectFolder(cwd = process.cwd()) {
  const parts = String(cwd).split(/[\\/]+/).filter(Boolean)
  if (!parts.length) return null
  parts[0] = parts[0].replace(/:$/, '')
  return '--' + parts.join('-') + '--'
}

/** 一个 zstd frame 的结束位置（含 checksum）。只解析头部与 block header，不解压。 */
export function frameEnd(buf, start = 0) {
  if (start + 4 > buf.length) throw new Error('账本帧不完整')
  const magic = buf.readUInt32LE(start)
  if (magic >= SKIP_MAGIC_MIN && magic <= SKIP_MAGIC_MAX) {
    if (start + 8 > buf.length) throw new Error('账本跳过帧不完整')
    return start + 8 + buf.readUInt32LE(start + 4)
  }
  if (magic !== ZSTD_MAGIC) throw new Error('账本不是 zstd 格式')
  let p = start + 4
  const descriptor = buf[p++]
  if (descriptor === undefined) throw new Error('账本帧头不完整')
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const dictFlag = descriptor & 3
  if (!singleSegment) p += 1
  p += [0, 1, 2, 4][dictFlag]
  p += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
  for (;;) {
    if (p + 3 > buf.length) throw new Error('账本块头不完整')
    const header = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    p += 3
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >> 3
    if (type === 0 || type === 2) p += size
    else if (type === 1) p += 1
    else throw new Error('账本 block 类型非法')
    if (last) break
  }
  if ((descriptor >> 2) & 1) p += 4
  if (p > buf.length) throw new Error('账本帧越界')
  return p
}

function decompressFrames(buf) {
  const chunks = []
  let p = 0
  while (p < buf.length) {
    const end = frameEnd(buf, p)
    chunks.push(zstdDecompressSync(buf.subarray(p, end)))
    p = end
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseLines(text) {
  return String(text).split(/\r?\n/).filter(line => line.trim())
}

function checkedSessionId(session) {
  const id = String(session ?? '')
  if (!SESSION_ID_RE.test(id) || id.includes('..')) throw new Error('会话 id 不合法')
  return id
}

function sameCwd(a, b) {
  const norm = value => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  return norm(a) === norm(b)
}

function ledgerPath(session, { cwd = process.cwd() } = {}) {
  const folder = projectFolder(cwd)
  if (!folder) throw new Error('无法确定当前项目目录')
  const id = checkedSessionId(session)
  const dir = join(sessionsRoot(), folder, id)
  const compressed = join(dir, 'session.v4.jsonl.zstd')
  if (existsSync(compressed)) return { id, path: compressed, compressed: true, cwd }
  const plain = join(dir, 'session.v4.jsonl')
  if (existsSync(plain)) return { id, path: plain, compressed: false, cwd }
  throw new Error('这个会话不在当前项目的账本里：' + id)
}

/** 读取一个会话的完整账本；只允许当前 cwd 对应的项目目录。 */
export function readSessionLedger(session, { cwd = process.cwd() } = {}) {
  const found = ledgerPath(session, { cwd })
  const size = statSync(found.path).size
  if (size > MAX_LEDGER_BYTES) throw new Error('会话账本超过 256MB，暂不整读：' + found.id)
  const buf = readFileSync(found.path)
  const text = found.compressed ? decompressFrames(buf) : buf.toString('utf8')
  const lines = parseLines(text)
  if (!lines.length) throw new Error('会话账本为空：' + found.id)
  let header
  try { header = JSON.parse(lines[0]) } catch { throw new Error('会话账本头部不是 JSON：' + found.id) }
  if (!header || header.type !== 'session') throw new Error('会话账本缺少 session 头部：' + found.id)
  if (!sameCwd(header.cwd, cwd)) throw new Error('这个会话属于另一个项目：' + found.id)
  const events = []
  for (const line of lines.slice(1)) {
    try {
      const event = JSON.parse(line)
      if (event && Number.isFinite(Number(event.seq))) events.push(event)
    } catch { /* 半截行不猜，跳过；账本完整性由原文件负责 */ }
  }
  events.sort((a, b) => Number(a.seq) - Number(b.seq))
  const bySeq = new Map(events.map(event => [Number(event.seq), event]))
  return {
    header,
    session: found.id,
    events,
    total: events.length,
    bytes: size,
    eventAt: seq => bySeq.get(Number(seq)) ?? null,
  }
}

/** 列出当前项目的所有账本会话。只解压第一帧读头部，不读整个账本。 */
export function listLedgerSessions({ cwd = process.cwd() } = {}) {
  const folder = projectFolder(cwd)
  if (!folder) return []
  const dir = join(sessionsRoot(), folder)
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === '_handoff' || name.startsWith('.')) continue
    const base = join(dir, name)
    let st
    try { st = statSync(base) } catch { continue }
    if (!st.isDirectory()) continue
    const compressed = join(base, 'session.v4.jsonl.zstd')
    const plain = join(base, 'session.v4.jsonl')
    const file = existsSync(compressed) ? compressed : existsSync(plain) ? plain : null
    if (!file) continue
    try {
      const size = statSync(file).size
      if (size > MAX_LEDGER_BYTES) continue
      const buf = readFileSync(file)
      let head = buf
      if (file.endsWith('.zstd')) {
        const end = frameEnd(buf, 0)
        head = zstdDecompressSync(buf.subarray(0, end))
      }
      const first = parseLines(head.toString('utf8'))[0]
      const header = JSON.parse(first)
      if (header?.type !== 'session') continue
      if (!sameCwd(header.cwd, cwd)) continue
      out.push({ session: name, header, path: file, bytes: size, mtime: st.mtimeMs })
    } catch { /* 坏账本不阻断其它会话 */ }
  }
  return out.sort((a, b) => Number(a.header?.createdAt ?? 0) - Number(b.header?.createdAt ?? 0) || a.session.localeCompare(b.session))
}
