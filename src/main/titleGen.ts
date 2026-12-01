/**
 * AI 会话标题生成 — 调用用户在设置里配置的 OpenAI 兼容接口
 * （baseUrl / apiKey / model），从首条用户消息概括一个短标题。
 * key 只在主进程使用；任何失败（未配置 / 网络 / 超时 / 格式异常）
 * 一律返回 null，由渲染层回退到截取式标题，绝不阻塞发送链路。
 */

import type { TitleGenSettings } from '@shared/types';
import type { DirectUsageRecorder } from './usage/directUsage';
import { log } from './log/logger';
import { mainLang } from './i18n';

type MainLang = 'zh' | 'en';

const TIMEOUT_MS = 15_000;
/** 中文/CJK 标题最长字符数 — 与截取式标题上限一致，超长强截。 */
const MAX_LEN = 24;
/** 英文等非 CJK 标题最长字符数 — 6 个英文单词通常 35-48 字符，避免 24 字符把单词腰斩。 */
const MAX_LEN_EN = 48;
const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
/** 肯定应答开头（回答式输出特征）— 保守列表，避免误杀正常名词短语标题。 */
const ANSWER_STYLE_RE = /^(?:可以|是的|对的|当然|没错|好的|没问题|行了|确实|yes|yeah|sure|of course|certainly|absolutely|you can|it(?:'| i)s possible|i can(?:\s|,|$)|no problem(?:\s|,|!|$)|got it(?:\s|,|!|$))/i;

/**
 * 清洗模型返回的标题内容：
 * 1. 剔除 <think> / <thought> 思考段；
 * 2. 解包 Markdown 代码块（如 ```json ... ```）；
 * 3. 提取 JSON 结构中的 title / name / topic 字段（支持格式容错）；
 * 4. 清理残余代码围栏、Markdown 标题符（#、*、-）与「标题：」「Title:」等前置标签；
 * 5. 剥离引号、书名号与反引号；
 * 6. 取首个非空行并按 MAX_LEN 截断；
 * 7. 拦截残缺代码标识（如单独的 ```json、{}、null）与回答式短语（ANSWER_STYLE_RE）；
 * 8. 校验失败一律返回 null，交由调用方回退至用户提问截取式标题。
 */
export function cleanGeneratedTitle(raw: string | undefined | null): string | null {
  if (!raw) return null;
  // 1. 剥离 <think>...</think> 或 <thought>...</thought> 思考块
  let text = raw.replace(/<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/gi, '').trim();

  // 2. 解包被 Markdown 代码块包裹的内容（如 ```json ... ``` 或 ``` ... ```）
  const fenceMatch = text.match(/^```(?:json|markdown|text)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    text = fenceMatch[1]!.trim();
  }

  // 3. 尝试从 JSON 结构提取标题字段
  if (text.startsWith('{') || text.includes('"title"') || text.includes("'title'")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const val = obj.title ?? obj.name ?? obj.topic ?? Object.values(obj)[0];
      if (typeof val === 'string' && val.trim()) {
        text = val.trim();
      }
    } catch {
      const titleKeyMatch = text.match(/["']?(?:title|name|topic)["']?\s*:\s*["']([^"'\r\n]+)["']/i);
      if (titleKeyMatch?.[1]?.trim()) {
        text = titleKeyMatch[1].trim();
      }
    }
  }

  // 4. 去除可能残留的单个代码块标记行（如模型只输出了 ```json\n内容 未闭合）
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```$/, '').trim();

  // 5. 过滤前置标记（如 "标题：", "会话标题：", "Title:", "# ", "- ", "* "）
  text = text.replace(/^(?:#+\s*|[-*]\s*|(?:会话)?标题[：:]\s*|Title:\s*)/i, '').trim();

  // 6. 去引号、书名号与反引号
  text = text.replace(/["'“”‘’「」《》`]/g, '').trim();

  // 7. 只取首个非空行；CJK 保持 24 字符上限，非 CJK 放宽至 48 字符并在词边界收尾
  const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const isCjk = CJK_RE.test(firstLine);
  const limit = isCjk ? MAX_LEN : MAX_LEN_EN;
  const rawSlice = firstLine.slice(0, limit);
  let title = rawSlice.trim();
  if (!isCjk && firstLine.length > limit && !/\s$/.test(rawSlice) && !/\s/.test(firstLine[limit] ?? '')) {
    const lastSpace = title.lastIndexOf(' ');
    if (lastSpace > limit * 0.5) title = title.slice(0, lastSpace).trim();
  }

  // 8. 边界守卫：空、残余代码符号（如单纯的 ```, {}, []）或关键字
  if (!title) return null;
  if (/^[`{}[\]<>]+$/.test(title) || /^(?:json|markdown|text|null|undefined)$/i.test(title)) {
    return null;
  }

  // 9. 启发式拒绝：弱模型可能无视 prompt 把任务理解成「简短回复」，产出肯定应答式开头
  if (ANSWER_STYLE_RE.test(title)) {
    log.warn('titlegen', 'answer-style title rejected, renderer falls back', { head: title.slice(0, 12) });
    return null;
  }

  return title;
}

const SYSTEM_PROMPT_ZH =
  '你是会话标题生成器。为用户的这条消息起一个会话标题：概括消息的主题或意图，' +
  '输出名词短语（如「PWA状态栏配色」「修复登录超时」）。' +
  '不要回答、回应或执行这条消息——例如用户问「能不能X」，禁止输出「可以的…」「可以…」这类答句。' +
  '不超过12个字（英文不超过6个单词），与消息同语言，' +
  '不要标点、引号、句号或任何解释，只输出标题本身。';

const SYSTEM_PROMPT_EN =
  'You are a session title generator. Create a concise session title summarizing the topic or intent of the user\'s message. ' +
  'Output a short noun phrase (e.g., "PWA status bar colors", "Fix login timeout"). ' +
  'Do NOT answer, reply to, or execute the message — for example, if the user asks "Can we do X?", never output conversational answers like "Yes..." or "Sure...". ' +
  'Use at most 6 words (or 12 CJK characters), matching the language of the message (English by default), ' +
  'with no punctuation, quotes, periods, or explanations. Output only the title itself.';

/**
 * 调用 titleGen 配置的 OpenAI 兼容接口为首条用户消息生成简洁标题。
 * 失败（未配置 / 超时 / 非 200 / 空响应）静默返回 null，绝不抛错影响主流程。
 */
export async function generateTitle(
  cfg: TitleGenSettings,
  text: string,
  directUsage: DirectUsageRecorder,
  lang: MainLang = mainLang(),
): Promise<string | null> {
  const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, '');
  const model = cfg.model.trim();
  if (cfg.mode !== 'ai' || !baseUrl || !model) return null;
  const input = text.trim().slice(0, 2000); // 长粘贴截断，标题只需要开头语义
  if (!input) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiKey.trim() ? { Authorization: `Bearer ${cfg.apiKey.trim()}` } : {}),
      },
      body: JSON.stringify({
        model,
        // 标题是确定性小任务：低温防跑题。max_tokens 不能给太小 —
        // 推理模型的思考段也计入配额，60 会被思考吃光导致 content 为空
        // （common-agent 实测）。
        temperature: 0.2,
        max_tokens: 512,
        messages: [
          {
            role: 'system',
            content: lang === 'en' ? SYSTEM_PROMPT_EN : SYSTEM_PROMPT_ZH,
          },
          { role: 'user', content: input },
        ],
      }),
    });
    if (!res.ok) {
      log.warn('titlegen', 'title generate HTTP error', { baseUrl, status: res.status });
      return null;
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    // API 调用已发生，内容校验前先入账（失败/清洗结果不影响记账）。
    void directUsage.record('titlegen', model, data.usage).catch((err: unknown) => log.warn('titlegen', 'direct usage record failed', { model }, err instanceof Error ? err : undefined));
    return cleanGeneratedTitle(data.choices?.[0]?.message?.content);
  } catch (err) {
    log.warn('titlegen', 'title generate failed, renderer falls back', undefined, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
