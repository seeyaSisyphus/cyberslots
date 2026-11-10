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

/**
 * OAuth / SSO 一次性凭据类参数名：**整词**匹配（`(^|[_-])` 前缀 + 词尾锚定）。
 *
 * 为什么单列：`code` 是授权码、`ticket` 是 CAS 票据 —— 都是「拿到即可换会话」的凭据，
 * 但它不是 `token|auth|...` 这类通用词的子串，会被上面的规则漏掉（实测内网 URL
 * `?session_state=…&code=…` 里前者被 `session` 命中、后者原样进了消息体与引擎上下文）。
 *
 * 为什么不用子串：`code` 作为子串会误伤 `barcode` / `zipcode` / `countryCode` 这类
 * 业务字段，把「打码」变成「所有 URL 都看不清」。
 */
const CREDENTIAL_QUERY_RE = /(^|[_-])(code|ticket|sig|signature)$/i;

/** 该 query 键是否属于敏感参数（子串规则 + 整词凭据规则）。 */
function isSensitiveQueryKey(key: string): boolean {
  return SENSITIVE_QUERY_RE.test(key) || CREDENTIAL_QUERY_RE.test(key);
}

/** 需要脱敏的协议：WebSocket 的 query 同样会带令牌（`wss://h/ws?token=…`），
 *  只放 http(s) 会让 ws/wss 原样透出。 */
function isRedactableProtocol(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:' || protocol === 'ws:' || protocol === 'wss:';
}

/** 错误级 URL 脱敏：剥 query/hash。 */
export function stripUrlSensitive(raw: string): string {
  try {
    const u = new URL(raw);
    if (!isRedactableProtocol(u.protocol)) return raw;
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
    if (!isRedactableProtocol(u.protocol)) return raw;
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (isSensitiveQueryKey(key)) u.searchParams.set(key, '***');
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
