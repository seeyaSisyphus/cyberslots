/**
 * netShape — 请求/响应体的**结构摘要**（只出键名与类型，**永不输出值**）。
 *
 * 为什么零值：录制产物会随消息落盘、进引擎上下文、投到手机端。请求体里的「值」既可能是
 * 业务数据（手机号/身份证/客户名），也可能是凭据本身（`{"auth":"Bearer …"}`、`{"q":"?code=…"}`）。
 * 与其做一张永远会漏的键名黑名单 + 掩码，不如**根本不出值** —— 模型要的是「参数叫什么、什么类型」，
 * 这正是写 CLI 需要的；具体值已经由步骤行（`fill … → 「张三」`、`select … → 「main branch」`）给出。
 *
 * 键名是参数名，不是秘密，因此不做键名过滤；但键名同样是**页面可控内容**，必须净化
 * （去掉换行/花括号/引号），否则页面可以构造 `{"x\n## 1 click": 1}` 伪造步骤行。
 *
 * 纯函数、零 Electron 依赖；不 import `src/main/browser/policy`（webbrowser 不得反向依赖工具层）。
 */

/** 键名清洗后长度上限。 */
const KEY_MAX = 24;
/** 每个对象最多描述的键数。 */
const MAX_KEYS = 8;
/** 整行字符上限（超出后截断并标 …）。 */
const MAX_LINE = 200;
/** 键名净化：只留可见 ASCII 标识符字符，其余折叠为 `_`；空则 `?`。 */
function cleanKey(raw: string): string {
  const k = String(raw ?? '')
    .replace(/[^\x21-\x7e]/g, '_')
    .replace(/[{}\[\]"'`:,\\<>#|=&]/g, '_')
    .trim();
  if (!k) return '?';
  return k.length > KEY_MAX ? k.slice(0, KEY_MAX) + '…' : k;
}

/** 值 → 类型标记（**只描述形状，不泄露内容**）。 */
function describe(value: unknown, depth: number, budget: { left: number }): string {
  if (value === null) return 'null';
  // 数组只出长度：展开必然要出值或下标，收益低于风险
  if (Array.isArray(value)) return `array(${value.length})`;
  const t = typeof value;
  if (t === 'string') return 'string';
  if (t === 'number') return 'number';
  if (t === 'boolean') return 'boolean';
  if (t !== 'object') return 'unknown';
  if (depth >= 1) return 'object';
  return objectShape(value as Record<string, unknown>, depth + 1, budget);
}

/** 对象 → `{k: T, …}`；键数与预算双约束。 */
function objectShape(obj: Record<string, unknown>, depth: number, budget: { left: number }): string {
  const entries = Object.entries(obj);
  const parts: string[] = [];
  for (const [rawKey, v] of entries) {
    if (parts.length >= MAX_KEYS || budget.left <= 0) break;
    const piece = `${cleanKey(rawKey)}: ${describe(v, depth, budget)}`;
    budget.left -= piece.length + 2;
    parts.push(piece);
  }
  if (entries.length > parts.length) parts.push('…');
  return `{${parts.join(', ')}}`;
}

/** urlencoded（`a=1&b=2`）→ `a: string, b: string`（同样不出值）。 */
function formShape(raw: string): string | undefined {
  if (!/^[^\s{<>]+=[^&]*(&[^\s{<>]+=[^&]*)*$/.test(raw)) return undefined;
  const parts: string[] = [];
  for (const pair of raw.split('&')) {
    if (parts.length >= MAX_KEYS) break;
    const key = pair.slice(0, pair.indexOf('='));
    if (!key) continue;
    parts.push(`${cleanKey(decodeURIComponentSafe(key))}: string`);
  }
  if (!parts.length) return undefined;
  return parts.join(', ');
}

/** `decodeURIComponent` 对畸形编码会抛错：失败就原样用。 */
function decodeURIComponentSafe(v: string): string {
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '));
  } catch {
    return v;
  }
}

/** multipart：只报文件数（不出文件名/内容）。 */
function multipartShape(raw: string): string {
  const files = raw.match(/filename=/g)?.length ?? 0;
  return files > 0 ? `files(${files})` : 'form-data';
}

/**
 * 请求/响应体 → 单行结构摘要。`undefined` = 没有可描述的内容（不是「空对象」）。
 *
 * 调用方负责「只在未截断时调用」——被 `slice` 切过的 JSON 解析失败会退化成 `(unparsed)`，
 * 不会伪装成完整结构。
 */
export function shapeOf(raw: string | undefined): string | undefined {
  const text = (raw ?? '').trim();
  if (!text) return undefined;
  if (/^--+[-\w]+/.test(text) && /content-disposition/i.test(text)) return multipartShape(text);
  const budget = { left: MAX_LINE };
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return `array(${parsed.length})`;
      if (parsed && typeof parsed === 'object') {
        const out = objectShape(parsed as Record<string, unknown>, 0, budget);
        return out.length > MAX_LINE ? out.slice(0, MAX_LINE - 1) + '…' : out;
      }
      return 'scalar';
    } catch {
      return '(unparsed)';
    }
  }
  const form = formShape(text);
  if (form) return form;
  return '(unparsed)';
}
