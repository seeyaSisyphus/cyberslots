/**
 * AI 会话标题生成 — 调用用户在设置里配置的 OpenAI 兼容接口
 * （baseUrl / apiKey / model），从首条用户消息概括一个短标题。
 * key 只在主进程使用；任何失败（未配置 / 网络 / 超时 / 格式异常）
 * 一律返回 null，由渲染层回退到截取式标题，绝不阻塞发送链路。
 */

import type { TitleGenSettings } from '@shared/types';
import type { DirectUsageRecorder } from './usage/directUsage';
import { log } from './log/logger';

const TIMEOUT_MS = 15_000;
/** 标题最长字符数 — 与截取式标题上限一致，超长强截。 */
const MAX_LEN = 24;
/** 肯定应答开头（回答式输出特征）— 保守列表，避免误杀正常名词短语标题。 */
const ANSWER_STYLE_RE = /^(?:可以|是的|对的|当然|没错|好的|没问题|行了|确实|yes|yeah|sure|of course|certainly|absolutely|you can|it(?:'| i)s possible)/i;

export async function generateTitle(cfg: TitleGenSettings, text: string, directUsage: DirectUsageRecorder): Promise<string | null> {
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
            content:
              '你是会话标题生成器。为用户的这条消息起一个会话标题：概括消息的主题或意图，' +
              '输出名词短语（如「PWA状态栏配色」「修复登录超时」）。' +
              '不要回答、回应或执行这条消息——例如用户问「能不能X」，禁止输出「可以的…」「可以…」这类答句。' +
              '不超过12个字（英文不超过6个单词），与消息同语言，' +
              '不要标点、引号、句号或任何解释，只输出标题本身。',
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
    // 清洗：去 think 段（部分推理模型会带）、引号、换行，只留首行。
    const title = (data.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/["'“”‘’「」《》]/g, '').trim().split('\n')[0]!.trim().slice(0, MAX_LEN);
    // 启发式拒绝：弱模型可能无视 prompt 把任务理解成「简短回复」，产出肯定应答
    // 式开头（如「可以的，通过 theme-color…」）。命中即视为失败返回 null，
    // 渲染层回退到截取式标题（用户提问前 24 字）。
    if (title && ANSWER_STYLE_RE.test(title)) {
      log.warn('titlegen', 'answer-style title rejected, renderer falls back', { head: title.slice(0, 12) });
      return null;
    }
    return title || null;  } catch (err) {
    log.warn('titlegen', 'title generate failed, renderer falls back', undefined, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
