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

import { maskSensitiveInlineText } from './sensitiveText';
import { cutText, truncateOneLine } from './text';

/** 原文绝对上限：无论内联与否，落盘/下发都不超过它（防单条消息被错误体灌爆）。 */
export const ERROR_RAW_HARD_MAX = 20_000;

/** `chars`（截断前总长）的上界：它进展示面（「共 N 字符」），必须是有意义的量级。
 *  上游给 `1e308` 这类值会被拒并回落实得长度（对抗审核实测过该输入）。 */
export const ERROR_RAW_CHARS_MAX = 100_000_000;

/** 错误来源三态 —— 决定卡面徽标文案与用户该去查什么。 */
export type ErrorSource = 'client' | 'engine' | 'provider';

/** 根因域：卡面徽标回答「该查谁」。与 source 是细化关系，不是第四态。 */
export type ErrorCause =
  | 'app'
  | 'engine'
  | 'engine-config'
  | 'environment'
  | 'provider'
  | 'unknown';

/** 对当前操作的影响：blocking 阻断；degraded 继续但降级；none 无用户可见影响。 */
export type ErrorImpact = 'blocking' | 'degraded' | 'none';

/** 生命周期阶段（Capture 事实；展示层不直接渲染）。 */
export type ErrorPhase =
  | 'config'
  | 'version-gate'
  | 'spawn'
  | 'ready'
  | 'handshake'
  | 'turn'
  | 'runtime'
  | 'unknown';

/** 配置子阶段：只有 phase='config' 时出现。 */
export type ConfigStage = 'access' | 'parse' | 'shape' | 'write';

export type ErrorActualType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null' | 'undefined' | 'unknown';

/** 配置证据：只放事实，不放 expected/fix/action。 */
export interface ErrorEvidence {
  /** 配置源 id（如 claude.settings / codex.config），用于日志与诊断面。 */
  sourceId: string;
  locator: 'file' | 'env' | 'http' | 'command' | 'log';
  /** 展示路径（home 掩码/基名）；绝对路径只留主进程审计。 */
  displayPath?: string;
  keyPath?: string;
  line?: number;
  column?: number;
  /** 实际值类型；不写配置值本身。 */
  actualType?: ErrorActualType;
  /** 引擎自愈重命名后的目标（OMP 等），只写事实。 */
  movedTo?: string;
}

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
  /** 根因域；卡面徽标优先用它，旧消息缺失时回退 source。 */
  cause?: ErrorCause;
  /** 对当前操作的影响；只进诊断/日志，不上卡。 */
  impact?: ErrorImpact;
  /** 生命周期阶段；只进诊断/日志，不上卡。 */
  phase?: ErrorPhase;
  /** 配置子阶段；只有 phase='config' 时有意义。 */
  configStage?: ConfigStage;
  /** 配置证据；用于生成正文/日志，不单独渲染成卡面表格。 */
  evidence?: ErrorEvidence;
  /** app-side 可翻译文案键；渲染层优先 t(key, params)，message 作为 fallback。 */
  messageKey?: string;
  messageParams?: Record<string, string | number>;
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

const ERROR_CAUSES: readonly ErrorCause[] = ['app', 'engine', 'engine-config', 'environment', 'provider', 'unknown'];
const ERROR_IMPACTS: readonly ErrorImpact[] = ['blocking', 'degraded', 'none'];
const ERROR_PHASES: readonly ErrorPhase[] = ['config', 'version-gate', 'spawn', 'ready', 'handshake', 'turn', 'runtime', 'unknown'];
const CONFIG_STAGES: readonly ConfigStage[] = ['access', 'parse', 'shape', 'write'];

export function normalizeErrorCause(value: unknown): ErrorCause | undefined {
  return typeof value === 'string' && (ERROR_CAUSES as readonly string[]).includes(value) ? (value as ErrorCause) : undefined;
}

export function normalizeErrorImpact(value: unknown): ErrorImpact | undefined {
  return typeof value === 'string' && (ERROR_IMPACTS as readonly string[]).includes(value) ? (value as ErrorImpact) : undefined;
}

export function normalizeErrorPhase(value: unknown): ErrorPhase | undefined {
  return typeof value === 'string' && (ERROR_PHASES as readonly string[]).includes(value) ? (value as ErrorPhase) : undefined;
}

export function normalizeConfigStage(value: unknown): ConfigStage | undefined {
  return typeof value === 'string' && (CONFIG_STAGES as readonly string[]).includes(value) ? (value as ConfigStage) : undefined;
}

/** 旧客户端/旧消息只认 source：由 cause 派生保守的 source，避免裸 message。 */
export function sourceForErrorCause(cause: ErrorCause | undefined): ErrorSource | undefined {
  if (!cause) return undefined;
  if (cause === 'app') return 'client';
  if (cause === 'engine' || cause === 'engine-config') return 'engine';
  if (cause === 'provider') return 'provider';
  if (cause === 'environment') return 'client';
  return undefined;
}

const ERROR_ACTUAL_TYPES: readonly ErrorActualType[] = [
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'null',
  'undefined',
  'unknown',
];

export function normalizeErrorActualType(value: unknown): ErrorActualType | undefined {
  return typeof value === 'string' && (ERROR_ACTUAL_TYPES as readonly string[]).includes(value)
    ? (value as ErrorActualType)
    : undefined;
}

export function errorActualTypeOf(value: unknown): ErrorActualType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  return normalizeErrorActualType(typeof value) ?? 'undefined';
}

function normalizePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function normalizeErrorEvidence(value: unknown): ErrorEvidence | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const sourceId = typeof v.sourceId === 'string' ? v.sourceId.trim() : '';
  const locator = typeof v.locator === 'string' ? v.locator : '';
  if (!sourceId || !['file', 'env', 'http', 'command', 'log'].includes(locator)) return undefined;
  const displayPath = typeof v.displayPath === 'string' ? v.displayPath.trim() : undefined;
  const keyPath = typeof v.keyPath === 'string' ? v.keyPath.trim() : undefined;
  const line = normalizePositiveInt(v.line);
  const column = line !== undefined ? normalizePositiveInt(v.column) : undefined;
  const actualType = normalizeErrorActualType(v.actualType);
  const movedTo = typeof v.movedTo === 'string' ? v.movedTo.trim() : undefined;
  return {
    sourceId,
    locator: locator as ErrorEvidence['locator'],
    ...(displayPath ? { displayPath } : {}),
    ...(keyPath ? { keyPath } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(actualType ? { actualType } : {}),
    ...(movedTo ? { movedTo } : {}),
  };
}

function normalizeMessageParams(value: unknown): Record<string, string | number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------- 脱敏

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
  return stripUrlSecrets(maskSensitiveInlineText(raw));
}

/** 面向日志与诊断摘要的统一错误单行脱敏：先脱敏原文，再单行化并安全截断，杜绝原始 Error 泄漏密钥。 */
export function redactErrorLine(err: unknown, maxChars = 400): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return cutText(truncateOneLine(redactErrorRaw(raw), maxChars), maxChars);
}

/** 卡面正文上限：只约束展示句，不约束 raw 原文。 */
export const ERROR_MESSAGE_HARD_MAX = 1_000;

/** 完整脱敏错误正文：保留多行且不做 1000 字截断，供 XAgent error 等非单行卡场景消费。 */
export function redactErrorMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return redactErrorRaw(text);
}

/**
 * 归一卡面正文：单行化 → 脱敏 → 硬上限。完整原文仍走 `raw`。
 * 顺序不可颠倒：先截断会把敏感值切成两半逃过正则。
 */
export function normalizeErrorMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  const redacted = redactErrorRaw(text);
  return cutText(redacted, ERROR_MESSAGE_HARD_MAX);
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
  const capped = cutText(redacted, ERROR_RAW_HARD_MAX);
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
    const capped = cutText(redacted, ERROR_RAW_HARD_MAX);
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
  cause?: unknown;
  impact?: unknown;
  phase?: unknown;
  configStage?: unknown;
  evidence?: unknown;
  messageKey?: unknown;
  messageParams?: unknown;
  code?: unknown;
  status?: unknown;
  raw?: unknown;
}): ErrorDetail | undefined {
  const detail: ErrorDetail = {};
  const cause = normalizeErrorCause(input.cause);
  const source = normalizeErrorSource(input.source) ?? sourceForErrorCause(cause);
  const impact = normalizeErrorImpact(input.impact);
  const phase = normalizeErrorPhase(input.phase);
  const configStage = normalizeConfigStage(input.configStage);
  const evidence = normalizeErrorEvidence(input.evidence);
  const messageKey = typeof input.messageKey === 'string' ? input.messageKey.trim() : undefined;
  const messageParams = normalizeMessageParams(input.messageParams);
  const code = normalizeErrorCode(input.code);
  const status = normalizeErrorStatus(input.status);
  const raw = normalizeErrorRawIdempotent(input.raw);
  if (source) detail.source = source;
  if (cause) detail.cause = cause;
  if (impact) detail.impact = impact;
  if (phase) detail.phase = phase;
  if (configStage) detail.configStage = configStage;
  if (evidence) detail.evidence = evidence;
  if (messageKey) detail.messageKey = messageKey;
  if (messageParams) detail.messageParams = messageParams;
  if (code) detail.code = code;
  if (status !== undefined) detail.status = status;
  if (raw) detail.raw = raw;
  return Object.keys(detail).length > 0 ? detail : undefined;
}

/** 根因域 → 徽标 i18n 键名（双端字典必须齐备）。 */
export const ERROR_CAUSE_LABEL_KEY = {
  app: 'errCauseApp',
  engine: 'errCauseEngine',
  'engine-config': 'errCauseEngineConfig',
  environment: 'errCauseEnvironment',
  provider: 'errCauseProvider',
  unknown: 'errCauseUnknown',
} as const satisfies Record<ErrorCause, string>;

export type ErrorCauseLabelKey = (typeof ERROR_CAUSE_LABEL_KEY)[ErrorCause];
export type ErrorBadgeKey = ErrorCauseLabelKey | ErrorSourceLabelKey;
export type ErrorBadgeKind = 'cause' | 'legacy-source';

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
  /** 卡面唯一徽标：cause 优先，旧消息回退 source；无则不渲染。 */
  badgeKey: ErrorBadgeKey | undefined;
  badgeKind: ErrorBadgeKind | undefined;
  /** 旧字段保留（旧端/旧测试兼容）；新渲染只用 badgeKey。 */
  sourceKey: ErrorSourceLabelKey | undefined;
  causeKey: ErrorCauseLabelKey | undefined;
  /** app-side 可翻译正文键；渲染层优先 t(messageKey, messageParams)。 */
  messageKey: string | undefined;
  messageParams: Record<string, string | number> | undefined;
  /** 错误码（已归一，非空才在）。 */
  code: string | undefined;
  /** HTTP 状态码（已归一，100~599 才在）。 */
  status: number | undefined;
  /** 是否渲染 meta 行（徽标/码/状态至少有一个）。 */
  hasMeta: boolean;
  /** 展开区正文（脱敏后）；无则不给入口。 */
  rawText: string | undefined;
  /** 原文被截断（卡面须诚实提示只看到头部摘录）。 */
  rawTruncated: boolean;
  /** 原文截断前总字符数（仅 `rawTruncated` 时有意义）。 */
  rawChars: number;
}

export function errorCardView(detail: ErrorDetail | undefined): ErrorCardView {
  const causeKey = detail?.cause ? ERROR_CAUSE_LABEL_KEY[detail.cause] : undefined;
  const sourceKey = detail?.source ? ERROR_SOURCE_LABEL_KEY[detail.source] : undefined;
  const badgeKey = causeKey ?? sourceKey;
  const code = detail?.code;
  const status = detail?.status;
  const rawText = detail?.raw?.text || undefined;
  return {
    badgeKey,
    badgeKind: causeKey ? 'cause' : sourceKey ? 'legacy-source' : undefined,
    sourceKey,
    causeKey,
    messageKey: detail?.messageKey,
    messageParams: detail?.messageParams,
    code,
    status,
    hasMeta: !!(badgeKey || code || status !== undefined),
    rawText,
    rawTruncated: detail?.raw?.truncated === true,
    rawChars: detail?.raw?.chars ?? 0,
  };
}

/** 计算自动重试剩余倒计时秒数（双端 ErrorCard / ErrorBubble 共用单一口径）。 */
export function retryCountdownSeconds(nextAt?: number, now = Date.now()): number {
  return nextAt ? Math.max(0, Math.ceil((nextAt - now) / 1000)) : 0;
}
