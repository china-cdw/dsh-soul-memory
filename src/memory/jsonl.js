// JSONL 追加账本的公共底座：三份账本（问题 / 清单 / 敏感复核）里行为完全一致的三件套。
//
// 为什么抽出来：这三段是逐字复制的，以后"坏行怎么跳过""私密段怎么脱敏"的策略
// 要改就得改三处、漏一处就行为漂移。抽到一个来源后改一处即可。
//
// 刻意不抽 mutate / fold：那些是各账本的业务语义（校验字段、折叠规则都不同），
// 抽了要给公共函数加一堆开关参数，反而更难读。
//
// 放在 src/memory/ 下：src/*.js 是上游镜像会被 sync-upstream 覆盖，这里是自建模块的安全区。
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { stripPrivate } from './private.js';
// 必须是上游镜像的 redact（src/util.js），不是本目录 memory/util.js 的 redactSecrets：
// 三份账本原来都是 `from '../util.js'`，脱敏规则不能变。
import { redact } from '../util.js';

/**
 * 单行文本清洗：去私密段 → 脱敏 → 空白折叠成空格 → 截断。
 * max 由调用方显式传入——三份账本的上限本就不同（500 / 300 / 200），
 * 给统一默认值会让各自截断长度悄悄漂移。
 */
export function cleanLine(value, max) {
  const stripped = stripPrivate(String(value ?? '')).text;
  return redact(stripped).replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 账本可能早于 bootstrap 被调用；目录不存在时先建，再拿锁。 */
export async function ensureLedgerDir(file) {
  await mkdir(dirname(file), { recursive: true });
}

/**
 * 读账本事件流：ENOENT 当空账本、逐行 JSON.parse、坏行跳过。
 * isValid 决定哪些事件算合法——必须在 try 块内部调用（和各账本原实现一致），
 * 否则一个带抛错 getter 的 JSON 对象会从"跳过坏行"变成"整本账本读失败"。
 */
export async function readEvents(file, isValid) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (isValid(event)) events.push(event);
    } catch { /* 单行损坏不拖垮整本账 */ }
  }
  return events;
}
