// 医疗/个人信息识别：只回答「这段文字像不像个人信息」，不改写、不删除正文。
//
// 设计边界：
//   - 默认只用于「标记敏感」，不用于拒写。医疗投标/病历整理场景里，删掉一句就可能毁掉材料，
//     所以这里宁可多标一条，也不做不可逆的清洗。
//   - 病历号、患者姓名必须带标签（病历号：/患者：）才算命中；裸数字串只认身份证与手机号，
//     避免把版本号、金额、检查结果当成 PII。
//   - 身份证要过 GB 11643 校验位与出生日期，且前后 8 个字符里出现「设备编号/金额/版本」等
//     词时降级：格式合法的不是身份证，多半是序列号。
//   - 号码里的空格/连字符在小写副本上去掉再匹配；原文一个字都不改。
//   - 返回值里不带命中的原文：调用方只拿得到类别，日志和错误信息不会二次泄露。

export const PII_LABELS = {
  idcard: '身份证号',
  phone: '手机号',
  mrn: '病历号/就诊号',
  patient: '患者姓名',
};

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';
// 身份证前后出现这些词时不当身份证：它们说明这串数字是编号、金额或版本。
const ID_CONTEXT = /(?:SN|序列号|设备编号|金额|版本|编号|批号)/i;

const CN_ID_18 = /(?<![0-9A-Za-z])(\d{17}[\dX])(?![0-9A-Za-z])/g;
const CN_ID_15 = /(?<!\d)(\d{15})(?!\d)/g;
const CN_MOBILE = /(?<!\d)1[3-9]\d{9}(?!\d)/;
const MRN = /(?:病历号|病案号|住院号|就诊号|门诊号|医保号|医保卡号|社保号)\s*[:：=]?\s*[A-Za-z0-9-]{4,}/i;
// 「患者：无/不详/未提供」是病历里的常见写法，不是姓名；单字姓名（患者：王）要能命中。
const PATIENT = /(?:患者姓名|病人姓名|患者|病人|姓名)\s*[:：=]\s*(?!(?:无|不详|未知|待定|暂无|保密|拒绝|未提供|未填|匿名|不适用))[\u4e00-\u9fa5·]{1,6}/;

/** 只在副本上做归一化：去掉数字之间的分隔符，身份证校验位统一大写。 */
function normalize(text) {
  return String(text ?? '')
    .replace(/(?<=\d)[\s\-—·]+(?=\d)/g, '')
    .replace(/x/g, 'X');
}

function validDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function validId18(value) {
  if (!/^[1-9]\d{16}[\dX]$/.test(value)) return false;
  const year = Number(value.slice(6, 10));
  if (year < 1800 || year > 2099) return false;
  if (!validDate(year, Number(value.slice(10, 12)), Number(value.slice(12, 14)))) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(value[i]) * ID_WEIGHTS[i];
  return ID_CHECK[sum % 11] === value[17];
}

function validId15(value) {
  if (!/^[1-9]\d{14}$/.test(value)) return false;
  // 15 位身份证的出生年份缺省两位，统一按 19xx 解释。
  return validDate(1900 + Number(value.slice(6, 8)), Number(value.slice(8, 10)), Number(value.slice(10, 12)));
}

function idInContext(text, match) {
  const around = text.slice(Math.max(0, match.index - 8), match.index + match[0].length + 8);
  return !ID_CONTEXT.test(around);
}

function firstId(text) {
  CN_ID_18.lastIndex = 0;
  for (let m = CN_ID_18.exec(text); m; m = CN_ID_18.exec(text)) {
    if (validId18(m[1]) && idInContext(text, m)) return true;
  }
  CN_ID_15.lastIndex = 0;
  for (let m = CN_ID_15.exec(text); m; m = CN_ID_15.exec(text)) {
    if (validId15(m[1]) && idInContext(text, m)) return true;
  }
  return false;
}

const TESTS = [
  { kind: 'idcard', label: PII_LABELS.idcard, hit: firstId },
  { kind: 'phone', label: PII_LABELS.phone, hit: (s) => { CN_MOBILE.lastIndex = 0; return CN_MOBILE.test(s); } },
  { kind: 'mrn', label: PII_LABELS.mrn, hit: (s) => { MRN.lastIndex = 0; return MRN.test(s); } },
  { kind: 'patient', label: PII_LABELS.patient, hit: (s) => { PATIENT.lastIndex = 0; return PATIENT.test(s); } },
];

/** 命中返回第一个类别，未命中返回 null。只给类别，不回显命中的原文。 */
export function detectPii(text) {
  const s = normalize(text);
  if (!s) return null;
  for (const item of TESTS) {
    if (item.hit(s)) return { kind: item.kind, label: item.label };
  }
  return null;
}

/** 供测试与「这条为什么被标敏感」使用：返回所有命中的类别（去重）。 */
export function piiKinds(text) {
  const s = normalize(text);
  const found = [];
  if (!s) return found;
  for (const item of TESTS) {
    if (item.hit(s) && !found.includes(item.kind)) found.push(item.kind);
  }
  return found;
}
