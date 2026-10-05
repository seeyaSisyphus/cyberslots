/**
 * contextOverflowError — 「请求超出模型窗口被上游拒收」的错误文案解析（纯函数，跨引擎共用）。
 *
 * 存在的理由：**上游拒收时报出的 token 数，是这份路由下唯一可信的上下文真值**。
 * 引擎自报的 usage 只反映「它自己上一次调用被上游怎么算」——同一段对话在不同
 * 上游路由下的计数可以差一大截（2026-09-30 实测：claude 别名 sonnet 走 chat 桥
 * 丢历史思考 → 环上 602.4k；同会话切 fable 走协议直连原样转发 → 上游判 1,121,198，
 * 直接 400）。此时环上仍是 602.4k / 60%，用户看到的是「没超」，而请求发不出去。
 *
 * 所以拒收文案里的数字要回灌占用环（`used > size` 是双端超窗行条的唯一判据，
 * 见 `@shared/contextWindowNotice`）——这是**事后**纠偏；事前无从得知（引擎侧
 * `get_context_usage` 自报的 totalTokens 同样是上游 usage 的派生值，实测同为一个
 * 偏差源，2026-09-30 探针 `.dev/probe-claude-context-usage.mjs` 坐实）。
 *
 * 只认「明确是超窗」的文案（宁可漏认，不可误把别的 400 当成超窗去改占用读数）。
 */

export interface ContextOverflowInfo {
  /** 本次请求被判定的输入规模（尽量取「in the messages」——即消息体本身）。 */
  used?: number;
  /** 上游声明的窗口上限（与 used 同文案时报出时才有）。 */
  max?: number;
  /** 请求总量（used 与 completion 预留之和；只有总量形文案时等于 used）。 */
  requested?: number;
}

function toPositiveInt(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** vLLM / DeepSeek / 多家 OpenAI 兼容网关：
 *  `This model's maximum context length is 1048576 tokens. However, you requested
 *   1153198 tokens (1121198 in the messages, 32000 in the completion).` */
const MAX_CONTEXT_RE = /maximum context length is\s+(\d+)\s*tokens/i;
const REQUESTED_RE = /you requested\s+(\d+)\s*tokens/i;
const IN_MESSAGES_RE = /\(\s*(\d+)\s*in the messages/i;

/** Anthropic 官方：`prompt is too long: 213000 tokens > 200000 maximum`。 */
const PROMPT_TOO_LONG_RE = /prompt is too long:\s*(\d+)\s*tokens\s*>\s*(\d+)/i;

/** 只有结论没有数字的形态（`context_length_exceeded` 等）——仍算「认出来了」，
 *  调用方可据此做**语言无关**的不可重试判定，但拿不到数字就不动占用环。 */
const GENERIC_OVERFLOW_RE =
  /context[_ ]length[_ ]exceeded|context[_ ](window|length)[_ ](exceeded|overflow)|maximum context length|prompt is too long|reduce the length of the messages|input length and `?max_tokens`? exceed|exceeds? the context (window|limit)|上下文.{0,8}(超限|超长|超窗|超出)|超出.{0,8}(上下文|窗口)/i;

/**
 * 解析「超出上下文窗口」类错误文案。
 *
 * 返回 `null` = 不是这类错误（调用方一分别动）；返回对象 = 是这类错误，
 * 数字字段按文案可得性给（缺失即 `undefined`）。
 */
export function parseContextOverflowError(message: string): ContextOverflowInfo | null {
  const text = String(message ?? '');
  if (text === '') return null;

  const messageStyle = MAX_CONTEXT_RE.exec(text);
  if (messageStyle) {
    const max = toPositiveInt(messageStyle[1]);
    const requested = toPositiveInt(REQUESTED_RE.exec(text)?.[1]);
    // 「in the messages」才是消息体本身（占用环的口径）；缺它时退回请求总量。
    const inMessages = toPositiveInt(IN_MESSAGES_RE.exec(text)?.[1]);
    const used = inMessages ?? requested;
    if (used === undefined && max === undefined) return {};
    return { used, max, requested };
  }

  const anthropicStyle = PROMPT_TOO_LONG_RE.exec(text);
  if (anthropicStyle) {
    const used = toPositiveInt(anthropicStyle[1]);
    const max = toPositiveInt(anthropicStyle[2]);
    return { used, max, requested: used };
  }

  if (GENERIC_OVERFLOW_RE.test(text)) return {};
  return null;
}

/** 判定用的语言无关错误码：喂给 `classifyTurnError` 的 `code`（重试分类只看英文/错误码，
 *  本地化文案在两套正则下会判反）。超窗属于「需用户动作」的终态，绝不自动重试：
 *  重试只是把同一份超大请求再发一遍。 */
export const CONTEXT_OVERFLOW_CODE = 'context length exceeded';
