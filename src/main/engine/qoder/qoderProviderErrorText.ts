/**
 * qodercli 的 **provider 错误正文**识别与剥离（纯函数）。
 *
 * 背景：provider 失败时 qodercli 会先把错误正文当成一条 `agent_message_chunk` 发出来，
 * 再抛 JSON-RPC 错误。若直接投影成 `text.delta`，友善错误卡上方就会多出一条
 * `[Error] You've reached your usage limit…` 的「正文」。更麻烦的是实测两种形态并存：
 *   1. 纯错误正文单独成帧；
 *   2. 错误正文与**真实回答拼在同一帧**（`[Error] … Upgrade Now](url)` + 正常回答）。
 * 所以不能只判「整段是否以错误开头」，必须把开头的错误块剥掉、只下发剩余正文；
 * 且流式分片会让错误块被切成几段 → 还需要一个「这段是否可能是错误块（或其前缀）」的判定，
 * 供适配器先把可疑分片缓冲起来，等块完整再决定剥离还是补发。
 *
 * ⚠️ **已知取舍**（`qoderProviderErrorText.test.ts` 里钉了当前行为）：
 * 识别基于**前缀/句式**而非结构化错误码，因此「真实回答恰好以错误句式开头」（例如用户
 * 正在问 `Chat Completions 流内错误是什么意思？`）会被当成错误块吞掉。要收紧就得让
 * 正则要求错误块**带尾部标记**（`[Upgrade Now](url)` / `Report Issue` 等），那又会漏掉
 * 上游省略尾部的新形态 —— 当前选择「宁可吞掉极个别以错误句式开头的正常回答，也不把
 * 错误正文写进 transcript」。改动必须同步本文件与对应用例。
 */

/** 已知 provider 错误前缀（qodercli 包装后的正文可能带或不带 `[Error] `）。 */
export const QODER_PROVIDER_ERROR_PREFIXES = Object.freeze([
  "[Error] You've reached your usage limit",
  '[Error] You’ve reached your usage limit',
  '[Error] Internal server error',
  '[Error] Sorry, something went wrong',
  // hub 的排队/限流错误经 qodercli 包装后的正文（native 通道最常见）：
  //   `[Error] Chat Completions 流内错误: upstream queue busy for this model; retry in 300s`
  '[Error] Chat Completions 流内错误',
  '[Error] Chat Completions stream error',
  'Chat Completions 流内错误',
  'Chat Completions stream error',
  "You've reached your usage limit",
  'You’ve reached your usage limit',
  'Internal server error.',
  'Sorry, something went wrong.',
]);

/** true = 这段文本**可能**是 provider 错误正文，或它的一个分片（前缀也算）。 */
export function isQoderProviderErrorText(text: string): boolean {
  const t = text.trimStart().toLowerCase();
  if (!t) return false;
  return QODER_PROVIDER_ERROR_PREFIXES.some((prefix) => {
    const p = prefix.toLowerCase();
    return p.startsWith(t) || t.startsWith(p);
  });
}

/** 已知 qodercli provider 错误正文的完整块（可重复出现，也可能与真实正文同帧）。
 *  只剥离开头的错误块，绝不吞掉后面的真实回答。 */
export const QODER_PROVIDER_ERROR_BLOCK_RE =
  /^\s*(?:\[Error\]\s*)?(?:You['’]ve reached your usage limit[\s\S]*?(?:\[Upgrade Now\]\([^)]*\)|(?:resources|plan)\.)|Internal server error\.?(?:\s*Report Issue\s*\(input \/feedback\))?|Sorry, something went wrong\.?(?:\s*Please try again\.?)?(?:\s*Report Issue\s*\(input \/feedback\))?|Chat Completions (?:流内错误|stream error)[：:]?[^\n]*)\s*/i;

/** 循环剥离开头的 provider 错误块；返回剩余真实正文（可能为空串）。
 *  上限 8 轮：题面里同帧最多观察到 3 段，8 足够且能防止正则自锁。 */
export function stripLeadingProviderErrorBlocks(text: string): string {
  let out = text;
  for (let i = 0; i < 8; i += 1) {
    const next = out.replace(QODER_PROVIDER_ERROR_BLOCK_RE, '');
    if (next === out) break;
    out = next;
  }
  return out;
}
