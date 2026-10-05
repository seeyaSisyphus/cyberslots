/**
 * errorDetail — 报错卡「信息分层」的跨端纯逻辑单一真源。
 *
 * 为什么独立成件：桌面 `MessageItem.ErrorCard` 与移动端 `MessageBubble` 的 error 分支
 * 必须**同口径**决定「卡面显示什么、原文留多少、要不要截断」，否则同一故障在两端
 * 呈现的信息量分叉（手机看不到 code、桌面看得到）。按契约 24（跨端共享纯逻辑单实现）
 * 收进 `src/shared`，双端经 `@shared/errorDetail` 复用。
 *
 * 纯度：无任何 Node/DOM 依赖，可在主进程、渲染层、移动端与单测中直接运行。
 *
 * ## 安全红线
 * provider 的错误响应体**可能回显请求内容**（prompt 正文、URL 里的 token，极少数
 * 情况下甚至 key 片段）。故原文在**进入事件之前**（适配层调用 `normalizeErrorRaw`）
 * 就完成脱敏与截断 —— 消息一旦落盘/进 RPC，就已是脱敏态，下游无需再信任边界。
 * 对应「API key / token 永不进任何 RPC 返回或事件」红线。
 */

/** 原文绝对上限：无论内联与否，落盘/下发都不超过它（防单条消息被错误体灌爆）。 */
export const ERROR_RAW_HARD_MAX = 20_000;

/** `chars`（截断前总长）的上界：它进展示面（「共 N 字符」），必须是有意义的量级。
 *  上游给 `1e308` 这类值会被拒并回落实得长度（对抗审核实测过该输入）。 */
export const ERROR_RAW_CHARS_MAX = 100_000_000;

/** 错误来源三态 —— 决定卡面徽标文案与用户该去查什么。 */
export type ErrorSource = 'client' | 'engine' | 'provider';

/** 原文摘录与其规模元信息（`text` 已是脱敏 + 截断态）。 */
export interface ErrorRawDetail {
  /** 摘录正文（已脱敏、已按上限截断）。 */
  text: string;
  /** 原文**截断前**的总字符数（卡面「共 N 字符」用）。 */
  chars: number;
  /** 是否被截断（`text.length < chars`）。 */
  truncated: boolean;
}

/** 报错卡的分层诊断信息（全部可选：绝大多数引擎错误没有响应体）。 */
export interface ErrorDetail {
  source?: ErrorSource;
  code?: string;
  /** HTTP 状态码（provider 错误体常带）。 */
  status?: number;
  raw?: ErrorRawDetail;
}

const ERROR_SOURCES: readonly ErrorSource[] = ['client', 'engine', 'provider'];

/** 归一错误来源；非法/缺省返回 undefined（卡面不显示徽标，绝不猜）。 */
export function normalizeErrorSource(value: unknown): ErrorSource | undefined {
  return typeof value === 'string' && (ERROR_SOURCES as readonly string[]).includes(value)
    ? (value as ErrorSource)
    : undefined;
}

/** 归一错误码：非空字符串才留，其余丢弃（防 `[object Object]` 之类进卡面）。 */
export function normalizeErrorCode(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/**
 * 归一 HTTP 状态码：只认 100~599 的整数。
 *
 * 为什么卡死区间：上游偶尔把 `status` 塞成字符串错误名或 0，原样显示会让卡面出现
 * 「HTTP abc」这种自相矛盾的诊断信息 —— 宁可只显示错误码。
 */
export function normalizeErrorStatus(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : undefined;
}

// ---------------------------------------------------------------- 脱敏

/**
 * 行内敏感值掩码：`token=…` / `"api_key": "…"` / `Bearer …` 等命中时按
 * 「首四位 + 等长星号」打码。
 *
 * 保留首四位是为了让用户仍能辨认「这是不是我以为的那个 key」（与 browser 层
 * `maskSensitiveInlineText` 同口径），同时不泄露可用凭据。
 */
function maskInlineSecrets(text: string): string {
  // ⚠ `authorization` 必须**显式在列**：裸 `auth` 靠 `\b` 锚定，在
  // `Authorization:` 里 `auth` 之后紧跟 `orization` 而非 `[:=]`，整条漏网
  //（本文件自审实测：`Authorization: sk-live-…` 原样透出）。
  const sensitiveName =
    'authorization|token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token';
  // ⚠ **键名允许前缀修饰**（`db_password` / `proxy-authorization` /
  // `ocp-apim-subscription-key`）：裸 `\b` 在 `db_password` 里因 `_` 属单词字符而
  // 不成立；JSON 形态又要求键名紧贴引号 —— 两者都让带前缀的复合键名整条漏网
  //（对抗审核实测：这三条输入输出**完全相同**，凭据明文透出）。
  // 左边界放宽为「行首 / 非字母数字」；用非捕获组，避免多消耗一个字符。
  const keyBoundary = '(?:^|[^A-Za-z0-9])';
  const maskValue = (value: string): string => {
    if (!value) return value;
    const prefix = value.slice(0, 4);
    return `${prefix}${'*'.repeat(Math.max(0, value.length - prefix.length))}`;
  };
  return (
    text
      // ① `Bearer <token>` —— **必须最先**：`Authorization: Bearer <jwt>` 里，
      //    若先跑通用的键值规则，它会把 `Bearer` 当成「值」掩码掉（值在空白处截断），
      //    真正的 token 反而留在原地明文（本文件单测实测踩到）。
      .replace(/(\bBearer\s+)([A-Za-z0-9._~+/=-]+)/gi, (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`)
      // ② 值带引号（`token: "ghp_…"` / `key='…'`）—— 必须先于③：③的值字符类
      //    排除了引号，遇到带引号的值会匹配零字符而整条漏网（本文件单测实测踩到）。
      .replace(
        new RegExp(`(${keyBoundary}(?:${sensitiveName})\\s*[:=]\\s*)(["'])([^"']*)(["'])`, 'gi'),
        (_m, p1: string, q1: string, p2: string, q2: string) => `${p1}${q1}${maskValue(p2)}${q2}`,
      )
      // ③ 裸值（`api_key=sk-…` / `db_password=…`）
      .replace(
        new RegExp(`(${keyBoundary}(?:${sensitiveName})\\s*[:=]\\s*)([^\\s,;"'&]+)`, 'gi'),
        (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`,
      )
      // ④ JSON 形态（`"api_key": "sk-…"` / `"proxy-authorization": "…"`）——
      //    键名允许任意 `[-_.A-Za-z0-9]` 前缀修饰（惰性，命中最近的敏感词）。
      .replace(
        new RegExp(`("(?:[A-Za-z0-9_.-]*?(?:${sensitiveName}))"\\s*:\\s*")([^"]*)(")`, 'gi'),
        (_m, p1: string, p2: string, p3: string) => `${p1}${maskValue(p2)}${p3}`,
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

/**
 * URL 脱敏：**任何** `scheme://` URL 一律剥掉 userinfo / query / fragment。
 *
 * 为什么不止 http(s)：上游把数据库/缓存连接串回显在错误体里是常见形态
 *（`postgres://user:pass@host/db`、`redis://:pass@host`），这些同样含凭据。
 * 本文件自审实测：只认 http(s) 时这三类原样透出。
 *
 * 比 browser 层更激进（那边保留 query 只打码敏感键）：错误体里的 URL 对诊断几乎
 * 无用，而「哪个键名算敏感」的判定总有漏网；整段剥掉是更安全的默认。
 * 只脱敏 URL 部分，不动正文其余内容。
 */
function stripUrlSecrets(text: string): string {
  // ⚠ **scheme 长度必须有上界**（`{0,31}`）：无上界时 `[a-z][a-z0-9+.-]*` 会在长
  // 小写/数字串上先贪婪吃到尾、再逐字符回退找 `://`，每个起点 O(n) → 整体 O(n²)。
  // 实测（对抗审核）：40k 字符 2.8s、100KB minified JSON **17.6s** —— 而脱敏跑在
  // **截断之前**（20k 硬上限不提供保护）、调用点在**主进程同步 SSE 路径**，一个长
  // 错误体即可冻结整个 Electron 主进程。加界后同输入降到毫秒级，且真实 URL 的
  // scheme（http/https/postgres/mongodb+srv/…）均远短于 32，输出逐字节不变。
  return text.replace(/([a-z][a-z0-9+.-]{0,31}):\/\/([^\s"'<>]+)/gi, (raw, scheme: string, rest: string) => {
    // ⚠ **不在字符类里排除括号**：排除 `()` 会让 URL 在括号处提前截断，query 于是
    // 被当成普通正文留下（对抗审核实测：`https://a.com/x_(y)?sig=…` 的 `?sig=` 完全
    // 未剥离）。含括号的 URL 在真实错误体里常见（Wiki 风格路径、CDN 资源）。
    // 改为：允许括号参与匹配，再裁掉**尾部**的括号与标点（它们属于外层正文而非 URL）。
    const trimmed = rest.replace(/[)\]},.;:!?]+$/, '');
    const candidate = `${scheme}://${trimmed}`;
    // 无 userinfo/query/fragment 的普通 URL 原样保留 —— 它不含凭据，且常是诊断关键
    //（如 `file:///…` 路径、`ws://` 端点）。
    let out: string;
    try {
      const u = new URL(candidate);
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      out = u.toString();
    } catch {
      // `new URL` 不认的非特殊 scheme（或半截串）：退化为正则剥 userinfo + query/hash。
      out =
        candidate.replace(/^([a-z][a-z0-9+.-]{0,31}:\/\/)[^/@]*@/i, '$1').split(/[?#]/)[0] ?? candidate;
    }
    // ⑦ **path 内凭据**：剥 query/fragment 覆盖不到拼进路径的令牌
    //（telegram `bot<id>:<token>/`、Slack/Discord webhook `/services/<id>/<token>`、
    // 网关 `/v1/sk-live-…/completions`）。对抗审核实测：这三类原本明文透出。
    return maskPathSecrets(out);
  });
}

/** URL path 段内的已知凭据形态打码（与规则⑥同一套前缀枚举）。 */
function maskPathSecrets(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd === -1) return url;
  const head = url.slice(0, schemeEnd + 3);
  const tail = url.slice(schemeEnd + 3);
  return (
    head +
    tail
      // telegram bot token：`bot<digits>:<base64url-ish>`
      .replace(/\bbot\d{6,}:[A-Za-z0-9_-]{20,}/gi, '<redacted>')
      // Slack/Discord webhook：长随机段
      .replace(/\/(?:services|api\/webhooks)\/[A-Za-z0-9_/-]{20,}/gi, '/<redacted>')
      // 通用：path 内出现已知凭据前缀
      .replace(
        /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{12,}|\bAIza[0-9A-Za-z_-]{20,}/g,
        '<redacted>',
      )
  );
}

/** 对外暴露的原文脱敏（供单测与需要在别处复用的调用方）。 */
export function redactErrorRaw(raw: string): string {
  return stripUrlSecrets(maskInlineSecrets(raw));
}

/**
 * 归一原文：脱敏 → 按内联上限截断 → 附规模元信息。
 *
 * 空白/非字符串一律返回 undefined（绝大多数错误没有响应体，卡面不应出现空的展开区）。
 *
 * ⚠ **幂等性红线**：本函数对已归一结果**不可重复调用** —— 第二次调用会把
 * `chars` 从「截断前总长」改写成「摘录长度」、`truncated` 翻回 false，卡面于是
 * 谎报「原文完整」而实际已被截断（本文件单测 `_probe` 实测踩到）。故调用点分工：
 * **适配层出口**调用本函数（归一 + 截断），**fold 只调 `redactErrorRaw` 做纵深
 * 防御性脱敏**（幂等），不再走本函数。见 `buildErrorDetail` 的 `raw` 分支。
 */
export function normalizeErrorRaw(value: unknown): ErrorRawDetail | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  const redacted = redactErrorRaw(text);
  const chars = redacted.length;
  const capped = chars > ERROR_RAW_HARD_MAX ? redacted.slice(0, ERROR_RAW_HARD_MAX) : redacted;
  return {
    text: capped,
    chars,
    truncated: chars > capped.length,
  };
}

/**
 * 纵深防御用的**幂等**归一：脱敏 + 硬上限截断，且**保留**调用方声明的
 * `chars`/`truncated`（它们描述的是「原始上游响应体」的规模，脱敏不改变该事实）。
 *
 * ⚠ **红线：结构化分支也必须脱敏**。早期实现对已是 `ErrorRawDetail` 的输入
 * 「原样返回」，理由是「适配层出口已归一」—— 这使纵深防御在**唯一的真实生产路径**
 * （适配层发结构化 raw）上完全失效：任何新增适配器（或上游形态变化）直接喂结构化
 * raw，凭据就会原样落盘并进 RPC（命中契约 36）。同时硬上限也一并失守（实测
 * 50k 字符原样穿透 20k 上限）。**信任边界不能只靠上游自律**。
 *
 * 幂等性由「先脱敏再比对」保证：`redactErrorRaw` 对已脱敏文本是幂等的
 *（打码后的值只剩首四位 + 星号，不再匹配任何敏感模式），故重复调用不会二次损伤。
 */
export function normalizeErrorRawIdempotent(value: unknown): ErrorRawDetail | undefined {
  if (value && typeof value === 'object' && typeof (value as ErrorRawDetail).text === 'string') {
    const detail = value as ErrorRawDetail;
    const text = detail.text.trim();
    if (!text) return undefined;
    // 与裸字符串路径同一套处理：脱敏 → 硬上限。顺序不可颠倒（先截断会把敏感值
    // 切成两半、逃过正则 —— 见 `normalizeErrorRaw` 的单测锚点）。
    const redacted = redactErrorRaw(text);
    const capped = redacted.length > ERROR_RAW_HARD_MAX ? redacted.slice(0, ERROR_RAW_HARD_MAX) : redacted;
    // `chars` 取调用方声明值（截断前总长）；未声明/非法/**超上界**时回落本次实得长度。
    // 上界校验必要：`chars` 是**未校验的数值入展示面**（卡面「共 N 字符」），
    // 上游给 `1e308` 会原样落盘并下发（对抗审核实测）。
    const declaredChars =
      typeof detail.chars === 'number' &&
      Number.isFinite(detail.chars) &&
      detail.chars >= 0 &&
      detail.chars <= ERROR_RAW_CHARS_MAX
        ? detail.chars
        : redacted.length;
    return {
      text: capped,
      chars: Math.max(declaredChars, capped.length),
      // 调用方声明截断、或本次归一真的砍了内容 —— 两者任一即为截断态。
      truncated: detail.truncated === true || capped.length < redacted.length || declaredChars > capped.length,
    };
  }
  return normalizeErrorRaw(value);
}

/**
 * 组装报错卡分层信息。
 *
 * 返回 undefined 表示「这一条错误没有任何可分层的内容」—— 卡面维持现状（只显示
 * message + 重试行），不渲染空的 meta 行与展开入口。
 */
export function buildErrorDetail(input: {
  source?: unknown;
  code?: unknown;
  status?: unknown;
  raw?: unknown;
}): ErrorDetail | undefined {
  const detail: ErrorDetail = {};
  const source = normalizeErrorSource(input.source);
  const code = normalizeErrorCode(input.code);
  const status = normalizeErrorStatus(input.status);
  const raw = normalizeErrorRawIdempotent(input.raw);
  if (source) detail.source = source;
  if (code) detail.code = code;
  if (status !== undefined) detail.status = status;
  if (raw) detail.raw = raw;
  return Object.keys(detail).length > 0 ? detail : undefined;
}

/** 来源三态 → i18n 键名（双端各自用自己的字典渲染同一件事）。
 *  字面量联合而非 `string`：让两端 `t()` 的键类型校验继续生效（否则
 *  `Record<ErrorSource, string>` 会退化成任意字符串、失去字典键的编译期保护）。 */
export const ERROR_SOURCE_LABEL_KEY = {
  provider: 'errSourceProvider',
  engine: 'errSourceEngine',
  client: 'errSourceClient',
} as const satisfies Record<ErrorSource, string>;

/** 来源徽标的 i18n 键名类型（两端字典都必须含这三个键）。 */
export type ErrorSourceLabelKey = (typeof ERROR_SOURCE_LABEL_KEY)[ErrorSource];

/**
 * 报错卡的**展示判定**单一真源（契约 24：跨端共享纯逻辑单实现）。
 *
 * 桌面 `MessageItem.ErrorCard` 与移动 `MessageBubble.ErrorBubble` 必须对同一份
 * `detail` 得出**完全相同**的展示结论（渲染哪些行、给不给原文入口）。此前两端
 * 各写一遍判据，属契约 24 禁止的分叉形态 —— 任一端后续微调（例如「status 为 0
 * 也显示」）就会造成同一故障两端信息量不一致，而这种漂移不会有任何测试报警。
 *
 * 本函数只输出**事实与判据**，不产出文案（文案由各端 i18n 按 key 渲染）。
 */
export interface ErrorCardView {
  /** 来源徽标的 i18n 键名；无来源时 undefined。 */
  sourceKey: ErrorSourceLabelKey | undefined;
  /** 错误码（已归一，非空才在）。 */
  code: string | undefined;
  /** HTTP 状态码（已归一，100~599 才在）。 */
  status: number | undefined;
  /** 是否渲染 meta 行（来源/码/状态至少有一个）。 */
  hasMeta: boolean;
  /** 展开区正文（脱敏后）；无则不给入口。 */
  rawText: string | undefined;
  /** 原文被截断（卡面须诚实提示只看到头部摘录）。 */
  rawTruncated: boolean;
  /** 原文截断前总字符数（仅 `rawTruncated` 时有意义）。 */
  rawChars: number;
}

export function errorCardView(detail: ErrorDetail | undefined): ErrorCardView {
  const sourceKey = detail?.source ? ERROR_SOURCE_LABEL_KEY[detail.source] : undefined;
  const code = detail?.code;
  const status = detail?.status;
  const rawText = detail?.raw?.text || undefined;
  return {
    sourceKey,
    code,
    status,
    hasMeta: !!(sourceKey || code || status !== undefined),
    rawText,
    rawTruncated: detail?.raw?.truncated === true,
    rawChars: detail?.raw?.chars ?? 0,
  };
}
