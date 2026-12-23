/**
 * 行内敏感值掩码：`token=…` / `"api_key": "…"` / `Bearer …` 等命中时按
 * 「首四位 + 等长星号」打码。
 *
 * 保留首四位是为了让用户仍能辨认「这是不是我以为的那个 key」，同时不泄露可用凭据。
 */
export function maskSensitiveInlineText(text: string): string {
  // ⚠ `authorization` 必须**显式在列**：裸 `auth` 靠 `\b` 锚定，在
  // `Authorization:` 里 `auth` 之后紧跟 `orization` 而非 `[:=]`，整条漏网
  //（本文件自审实测：`Authorization: sk-live-…` 原样透出）。
  const sensitiveName =
    'authorization|token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token'
    // 会话标识（`session_id=` 不被裸 `session` 命中：`session` 后面紧跟的是 `_` 而非 `[:=]`）
    + '|session[_-]?id|jsessionid|phpsessid|csrf[_-]?token'
    // 中文键名（内网错误体常以中文回显：`{"密码":"…"}`）
    + '|密码|口令|令牌|密钥|凭证';
  // ⚠ **键名允许前缀修饰**（`db_password` / `proxy-authorization` /
  // `ocp-apim-subscription-key`）：裸 `\b` 在 `db_password` 里因 `_` 属单词字符而
  // 不成立；JSON 形态又要求键名紧贴引号 —— 两者都让带前缀的复合键名整条漏网
  //（对抗审核实测：这三条输入输出**完全相同**，凭据明文透出）。
  // 左边界放宽为「行首 / 非字母数字」；用非捕获组，避免多消耗一个字符。
  const keyBoundary = '(?:^|[^A-Za-z0-9])';
  const keyName = `[A-Za-z0-9_.-]*?(?:${sensitiveName})`;
  const maskValue = (value: string): string => {
    if (!value) return value;
    // 方案词不是凭据：避免 `Authorization: Bearer …` 被二次规则打成 `Bear**`。
    if (/^bearer$/i.test(value)) return value;
    // 短值保留首 4 位等于原样泄露（≤4 字符时星号为 0）：≤8 一律全遮。
    if (value.length <= 8) return '*'.repeat(value.length);
    return `${value.slice(0, 4)}${'*'.repeat(value.length - 4)}`;
  };
  return (
    text
      // ① `Bearer <token>` —— **必须最先**：`Authorization: Bearer <jwt>` 里，
      //    若先跑通用的键值规则，它会把 `Bearer` 当成「值」掩码掉（值在空白处截断），
      //    真正的 token 反而留在原地明文（本文件单测实测踩到）。
      .replace(/(\bBearer\s+)([A-Za-z0-9._~+/=-]+)/gi, (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`)
      // ①b HTTP 认证方案（Basic/Digest/Negotiate）：只遮 `Bearer` 会让
      //    `Authorization: Basic dXNlcjpwYXNz` 的 base64 凭据原样透出（可逆）。
      .replace(
        /(\b(?:Basic|Digest|Negotiate)\s+)([A-Za-z0-9+/=._~-]{4,})/gi,
        (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`,
      )
      // ② 值带引号（`token: "ghp_…"` / `key='…'`）—— 必须先于③：③的值字符类
      //    排除了引号，遇到带引号的值会匹配零字符而整条漏网（本文件单测实测踩到）。
      .replace(
        new RegExp(`(${keyBoundary}${keyName}\\s*[:=]\\s*)(["'])([^"']*)(["'])`, 'gi'),
        (_m, p1: string, q1: string, p2: string, q2: string) => `${p1}${q1}${maskValue(p2)}${q2}`,
      )
      // ③ 裸值（`api_key=sk-…` / `db_password=…` / `CODEBUDDY_AUTH_TOKEN=…`）
      .replace(
        new RegExp(`(${keyBoundary}${keyName}\\s*[:=]\\s*)([^\\s,;"'&]+)`, 'gi'),
        (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`,
      )
      // ④ JSON 形态（`"api_key": "sk-…"` / `"proxy-authorization": "…"`）——
      //    键名允许任意 `[-_.A-Za-z0-9]` 前缀修饰（惰性，命中最近的敏感词）。
      .replace(
        new RegExp(`("(?:[A-Za-z0-9_.-]*?(?:${sensitiveName}))"\\s*:\\s*")([^"]*)(")`, 'gi'),
        (_m, p1: string, p2: string, p3: string) => `${p1}${maskValue(p2)}${p3}`,
      )
      // ④b 上游截断导致缺少闭合引号的尾部 JSON/键值串（第二道防线，兜底防规则②④漏网）
      .replace(
        new RegExp(`("(?:[A-Za-z0-9_.-]*?(?:${sensitiveName}))"\\s*:\\s*")([^"]*)$`, 'gi'),
        (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`,
      )
      .replace(
        new RegExp(`(${keyBoundary}${keyName}\\s*[:=]\\s*)(["'])([^"']*)$`, 'gi'),
        (_m, p1: string, q1: string, p2: string) => `${p1}${q1}${maskValue(p2)}`,
      )
      // ⑤ 裸 JWT（无 `Bearer ` 前缀）：`eyJ…` 是 `{"` 的 base64 开头，三段点分。
      //    第三段放宽到任意非空白（真实签名段是 base64url，但错误体里常被截断成
      //    `….payload` 这类占位，严格 base64url 会漏）。凭据常被上游原样回显在
      //    错误体里，仅靠 `Bearer ` 前缀匹配抓不到。
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[^\s,;"']+/g, (jwt) => maskValue(jwt))
      // ⑥ 已知凭据**前缀**的裸 token（无 `key=` 标签也认）：上游错误体里常见
      //    「bad key sk-live-…」这种把密钥当普通词嵌进句子的形态，键值规则抓不到
      //（本文件自审实测：`{"error":{"message":"bad key sk-live-…"}}` 原样透出）。
      //    阈值取 8（而非真实凭据长度）：错误体里回显的常是**被上游截断**的凭据，
      //    按全长匹配会漏；按前缀枚举是权衡 —— 宁可多打码几个误报（诊断信息仍在），
      //    不可漏真凭据。
      .replace(
        /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{12,}|\bAIza[0-9A-Za-z_-]{20,}/g,
        (token) => maskValue(token),
      )
  );
}
