// 交付规格核对清单：按项目 scope 隔离、事件追加、读取时折叠。
//
// 它只回答「这次交付的硬性规格核到哪一步」，不是自动合规判定器；
// 清单模板由用户维护（<DSH home>/memory/CHECKLISTS.template.json），代码里只留一份兜底。
// 与问题账本一样，清单不参与系统提示注入，只在 memory_checklist / memory_brief 里显式出现。
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { memoryPath, withFileLock } from './memory/util.js'
import { stripPrivate } from './memory/private.js'
import { redact } from './util.js'

export const DEFAULT_CHECKLIST = [
  '响应文件连续页码，不缺页',
  '胶装成册（不接受活页或散装）',
  '正本一份、副本二份（一正二副）',
  '彩色/黑白打印符合磋商文件要求',
  '关键页按要求标注、签字、盖章',
]

const MAX_ITEMS = 100
const MAX_TEXT = 300

export function checklistsPath() {
  return memoryPath('CHECKLISTS.jsonl')
}

export function checklistTemplatePath() {
  return memoryPath('CHECKLISTS.template.json')
}

function cleanLine(value, max = MAX_TEXT) {
  const stripped = stripPrivate(String(value ?? '')).text
  return redact(stripped).replace(/\s+/g, ' ').trim().slice(0, max)
}

async function ensureDir() {
  await mkdir(dirname(checklistsPath()), { recursive: true })
}

async function readEvents(file = checklistsPath()) {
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
      if (event && typeof event.event === 'string' && typeof event.scope === 'string') events.push(event)
    } catch { /* 单行损坏不拖垮整本清单 */ }
  }
  return events
}

/** 模板可以是字符串数组，也可以是 { items: [...] }；每项可以是字符串或 { text }。 */
function normalizeTemplate(raw) {
  const source = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : null)
  if (!source) throw new Error('清单模板必须是数组，或 { "items": [...] }')
  const items = []
  for (const entry of source.slice(0, MAX_ITEMS)) {
    const text = cleanLine(typeof entry === 'string' ? entry : entry && entry.text)
    if (!text) continue
    items.push({ id: 'c' + (items.length + 1), text })
  }
  if (!items.length) throw new Error('清单模板里没有可用条目')
  return items
}

/** 用户模板优先；没有模板文件时用内置兜底，保证 init 第一次就能用。 */
export async function readChecklistTemplate() {
  let text
  try {
    text = await readFile(checklistTemplatePath(), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return normalizeTemplate(DEFAULT_CHECKLIST)
    throw e
  }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    // 回给模型/页面的提示不带本机绝对路径；详细位置只进宿主日志。
    console.error('dsh-soul-memory: 清单模板不是合法 JSON：' + checklistTemplatePath())
    throw new Error('清单模板不是合法 JSON：CHECKLISTS.template.json，请修正 $DSH_HOME/memory/ 下该文件')
  }
  return normalizeTemplate(parsed)
}

/** 把事件流折叠成当前 scope 的清单；最新的 init 会重置勾选状态。 */
export function foldChecklist(events, scope) {
  let items = null
  for (const event of events) {
    if (event.scope !== scope) continue
    if (event.event === 'init') {
      const next = Array.isArray(event.items) ? event.items : []
      items = new Map()
      for (const item of next) {
        const text = cleanLine(item && item.text)
        if (!text || !item.id) continue
        items.set(String(item.id), { id: String(item.id), text, checked: false })
      }
      continue
    }
    if (!items || (event.event !== 'checked' && event.event !== 'unchecked')) continue
    const item = items.get(String(event.id))
    if (item) item.checked = event.event === 'checked'
  }
  if (!items) return { total: 0, done: 0, items: [] }
  const list = [...items.values()]
  return { total: list.length, done: list.filter((item) => item.checked).length, items: list }
}

/** 当前 scope 的清单；没有初始化时返回空清单，不建文件、不报错。 */
export async function checklistSummary(scope) {
  return foldChecklist(await readEvents(), scope)
}

async function mutate(scope, build) {
  const path = checklistsPath()
  await ensureDir()
  return withFileLock(path, async () => {
    const events = await readEvents()
    const current = foldChecklist(events, scope)
    const event = build(current)
    await appendFile(path, JSON.stringify(event) + '\n', 'utf8')
    return event
  })
}

export async function initChecklist(scope, { reset = false } = {}) {
  const existing = await checklistSummary(scope)
  if (existing.total && !reset) {
    throw new Error('这个项目已经有清单了（' + existing.done + '/' + existing.total + ' 已核）；要按模板重建请传 reset=true')
  }
  const items = await readChecklistTemplate()
  const event = { v: 1, event: 'init', scope, items, at: new Date().toISOString() }
  await mutate(scope, () => event)
  return { items, event }
}

export async function setChecklistItem(scope, id, checked) {
  const target = String(id ?? '').trim()
  if (!target) throw new Error('需要提供清单项 id')
  return mutate(scope, (current) => {
    if (!current.total) throw new Error('这个项目还没有清单；先 action=init 从模板初始化')
    if (!current.items.some((item) => item.id === target)) throw new Error('清单里没有这一项：' + target)
    return { v: 1, event: checked ? 'checked' : 'unchecked', scope, id: target, at: new Date().toISOString() }
  })
}
