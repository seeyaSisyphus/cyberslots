/**
 * URL / 文本脱敏 —— 主进程**跨功能共享**的安全真源（契约 202 / 331 / 415）。
 *
 * 为什么在 util：受管浏览器（Agent 工具层 `src/main/browser`）、用户面板网络采集
 * （`src/main/webbrowser`）与日志出口都需要同一套 URL 脱敏；留在 browser/policy 会让
 * 用户面板在运行时反向依赖 Agent 工具层（check-deps D8）。本文件只依赖 WHATWG URL，
 * 无 electron / playwright / 业务模块依赖。
 */

/** URL query 中需要打码的参数名。 */
const SENSITIVE_QUERY_RE =
  /token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key/i;

/** 错误级 URL 脱敏：剥 query/hash。 */
export function stripUrlSensitive(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return raw;
  }
}

/** inspect 档 URL 脱敏：query 中敏感参数打码并剥 hash（防御令牌藏在 fragment）。 */
export function redactUrlForTool(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) u.searchParams.set(key, '***');
    }
    u.hash = '';
    return u.toString();
  } catch {
    return raw;
  }
}

/** 文本中出现的 http(s) URL 统一脱敏（错误摘要剥 query/hash；全量数据打码敏感 query）。 */
export function redactTextUrls(text: string, mode: 'error' | 'full'): string {
  const redact = mode === 'error' ? stripUrlSensitive : redactUrlForTool;
  return text.replace(/https?:\/\/[^\s"'<>()[\]]+/gi, (u) => redact(u));
}

export { maskSensitiveInlineText } from '@shared/sensitiveText';
