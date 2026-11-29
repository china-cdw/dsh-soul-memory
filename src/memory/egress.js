// 检索出口统一脱敏：私密段、PII、凭据规则都从这里过一遍再返回给模型。
//
// 背景：span 索引入库时已经 stripPrivate/redact 一次，但 expandRange 直接读会话事件，
// 历史 span 也可能来自旧版本或手工写入。出口再检查一次，避免“入库时干净、回放时泄漏”。
import { detectPii } from './pii.js';
import { checkGuard } from './guard.js';
import { stripPrivate } from './private.js';
import { redact } from '../util.js';

export const CREDENTIAL_REJECTED = '〔命中凭据规则，已隐藏〕';
export const CREDENTIAL_SENSITIVE = '〔含敏感凭据，已隐藏〕';

/**
 * 把一段准备返回给模型的文本脱敏。
 * @param {string} text
 * @param {{ strip?: ((text: string) => { text: string }) | null, pii?: boolean }} [options]
 *   strip：可传入 createPrivateStripper() 的实例，跨事件保持 <private> 开闭状态。
 * @returns {{ text: string, hidden: boolean, reason: string | null }}
 */
export function egressText(text, { strip = null, pii = true } = {}) {
  const raw = String(text ?? '');
  if (!raw) return { text: '', hidden: false, reason: null };

  let value = raw;
  let stripped = false;
  if (typeof strip === 'function') {
    const cut = strip(raw);
    if (cut && typeof cut.text === 'string') { value = cut.text; stripped = Number(cut.removed) > 0; }
  } else {
    const cut = stripPrivate(raw);
    value = cut && typeof cut.text === 'string' ? cut.text : raw;
    stripped = Boolean(cut && Number(cut.removed) > 0);
  }
  if (!value) return { text: '', hidden: stripped, reason: stripped ? '私密' : null };

  let hidden = false;
  let reason = null;

  const guard = checkGuard(value);
  if (guard.kind === 'reject') return { text: CREDENTIAL_REJECTED, hidden: true, reason: '凭据' };
  if (guard.kind === 'sensitive') {
    const cleaned = redact(value);
    // 只把仍然命中凭据规则的行换掉，保留同一段输出里的其他上下文。
    value = maskLines(cleaned, line => (checkGuard(line).kind === 'sensitive' ? '敏感凭据' : null));
    hidden = true;
    reason = '凭据';
  }

  if (pii) {
    const hit = detectPii(value);
    if (hit) {
      const masked = maskLines(value, line => {
        const item = detectPii(line);
        return item ? item.label : null;
      });
      // 极少数跨行命中没有单行可摘：退回整段占位，绝不放原文。
      value = masked === value ? `〔含${hit.label}，已隐藏〕` : masked;
      hidden = true;
      reason = reason ?? hit.label;
    }
  }

  return { text: value, hidden, reason };
}

/** 按行替换命中内容，避免一处手机号把整段 2KB 输出清空。 */
function maskLines(text, labelOf) {
  let changed = false;
  const out = String(text).split('\n').map(line => {
    const label = labelOf(line);
    if (!label) return line;
    changed = true;
    return `〔含${label}，已隐藏〕`;
  }).join('\n');
  return changed ? out : text;
}
