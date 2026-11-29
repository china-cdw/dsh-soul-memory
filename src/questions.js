// 未闭合问题账本：只记「还没想完的事」，不是事实记忆。
//
// 为什么单独一层而不是写进 notes/：问题一旦进入归档，就会被当成已成立的事实参与注入，
// 反过来又不能不记，否则换会话就丢。账本按 scope 隔离、按事件追加，读取时折叠成当前状态；
// 它不参与系统提示注入，只在 memory_question / memory_brief 里显式出现。
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { memoryPath, withFileLock } from './memory/util.js'
import { stripPrivate } from './memory/private.js'
import { redact } from './util.js'

export const QUESTION_STATES = ['open', 'closed', 'abandoned']
const STATE_LABELS = { open: '未闭合', closed: '已闭合', abandoned: '已放弃' }
const MAX_TEXT = 500
const MAX_CONCLUSION = 4000

export function questionsPath() {
  return memoryPath('QUESTIONS.jsonl')
}

function cleanLine(value, max = MAX_TEXT) {
  // 私密段与凭据不落账本；换行折叠成空格，保证一行事件可读。
  const stripped = stripPrivate(String(value ?? '')).text
  return redact(stripped).replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanBlock(value, max = MAX_CONCLUSION) {
  const stripped = stripPrivate(String(value ?? '')).text
  return redact(stripped).replace(/\r\n/g, '\n').trim().slice(0, max)
}

function newId() {
  return 'q-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 6)
}

// 账本可能早于 core-memory 的 bootstrap 被调用；目录不存在时先建，再拿锁。
async function ensureDir() {
  await mkdir(dirname(questionsPath()), { recursive: true })
}

async function readEvents(file = questionsPath()) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event.id === 'string' && typeof event.event === 'string') events.push(event)
    } catch { /* 单行损坏不拖垮整本账 */ }
  }
  return events
}

/** 把事件流折叠成当前状态；同一 id 后到的事件覆盖前一个状态。 */
export function foldQuestions(events) {
  const map = new Map()
  for (const event of events) {
    if (!['opened', 'touched', 'closed', 'abandoned'].includes(event.event)) continue
    if (event.event === 'opened') {
      if (map.has(event.id)) continue
      map.set(event.id, {
        id: event.id,
        scope: event.scope,
        text: event.text || '',
        owner: event.owner || '',
        state: 'open',
        openedAt: event.at,
        lastTouch: event.at,
        touches: 0,
        closedAt: null,
        conclusion: '',
        abandonReason: '',
      })
      continue
    }
    const q = map.get(event.id)
    if (!q || q.state !== 'open') continue
    if (event.event === 'touched') {
      q.lastTouch = event.at
      q.touches += 1
    } else if (event.event === 'closed') {
      q.state = 'closed'
      q.closedAt = event.at
      q.conclusion = event.conclusion || ''
      q.lastTouch = event.at
    } else if (event.event === 'abandoned') {
      q.state = 'abandoned'
      q.closedAt = event.at
      q.abandonReason = event.reason || ''
      q.lastTouch = event.at
    }
  }
  return [...map.values()]
}

/** 当前 scope 下的问题；默认只返回未闭合，按最后触碰时间从新到旧。 */
export async function listQuestions(scope, { all = false, limit = 20, file = questionsPath() } = {}) {
  const list = foldQuestions(await readEvents(file))
    .filter((q) => q.scope === scope && (all || q.state === 'open'))
    .sort((a, b) => String(b.lastTouch).localeCompare(String(a.lastTouch)))
  return list.slice(0, Math.max(1, Math.min(1000, Number(limit) || 20)))
}

export async function openQuestion({ scope, text, owner = '' }) {
  const body = cleanLine(text)
  if (!body) throw new Error('问题内容不能为空')
  const event = {
    v: 1, event: 'opened', id: newId(), scope,
    text: body, owner: cleanLine(owner, 120), at: new Date().toISOString(),
  }
  await ensureDir()
  await withFileLock(questionsPath(), async () => {
    await appendFile(questionsPath(), JSON.stringify(event) + '\n', 'utf8')
  })
  return event
}

async function mutate(scope, id, build) {
  const path = questionsPath()
  await ensureDir()
  return await withFileLock(path, async () => {
    const all = foldQuestions(await readEvents())
    const q = all.find((item) => item.id === id)
    if (!q || q.scope !== scope) throw new Error('没找到这条问题（id 不对或不在当前项目）')
    if (q.state !== 'open') throw new Error('这条问题已经' + STATE_LABELS[q.state] + '，不能再改')
    const event = build(q)
    await appendFile(path, JSON.stringify(event) + '\n', 'utf8')
    return { before: q, event }
  })
}

export async function touchQuestion(scope, id) {
  const { event } = await mutate(scope, id, () => ({
    v: 1, event: 'touched', id, scope, at: new Date().toISOString(),
  }))
  return event
}

export async function closeQuestion(scope, id, conclusion) {
  const body = cleanBlock(conclusion)
  if (!body) throw new Error('闭合时请写一句结论')
  const { event } = await mutate(scope, id, () => ({
    v: 1, event: 'closed', id, scope, conclusion: body, at: new Date().toISOString(),
  }))
  return event
}

export async function abandonQuestion(scope, id, reason) {
  const body = cleanLine(reason, 1000)
  if (!body) throw new Error('放弃时请写一句原因')
  const { event } = await mutate(scope, id, () => ({
    v: 1, event: 'abandoned', id, scope, reason: body, at: new Date().toISOString(),
  }))
  return event
}

export function questionLine(q) {
  const parts = ['[' + q.id + '] ' + q.text]
  if (q.owner) parts.push('等待/负责人：' + q.owner)
  parts.push('最后触碰 ' + String(q.lastTouch).slice(0, 10))
  parts.push(STATE_LABELS[q.state] || q.state)
  if (q.state === 'closed' && q.conclusion) parts.push('结论：' + q.conclusion)
  if (q.state === 'abandoned' && q.abandonReason) parts.push('原因：' + q.abandonReason)
  return parts.join(' · ')
}
