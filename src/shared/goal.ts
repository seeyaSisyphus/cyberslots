/**
 * Goal 目标文本与展示标题清洗纯函数（主进程、渲染层共享 SSOT）。
 *
 * 解决背景：
 * 各引擎原生 Goal API（Codex thread/goal、Kimi KAP goal_objective 等）只支持纯文本 objective，
 * 不支持附件载体。为了让底层 agent 模型在执行与读图工具中知悉图片与附件路径或视觉转写内容，
 * 主进程在下发 setGoal 时将文档内容、图片转写或 `[图片] 路径` 追加在 payload 末尾。
 * 引擎回传 goal.update 时会将整个 payload 当作 objective 返回。
 *
 * 本模块负责在 UI 展示层（GoalBar、完成公告、系统通知、SessionCard、审批卡等）剥离这些
 * 追加的附件和转写文本，还原纯净的用户目标标题。
 */

/**
 * 清洗 Goal objective 标题，剥离为给底层模型传参而追加的图片/附件路径、视觉转写文本与提取文档内容，
 * 还原纯净的用户目标标题。
 */
export function cleanGoalObjective(objective: string): string {
  if (!objective) return '';
  let cleaned = objective;

  // 1. 剥离【图片 N（...）】与【附件 N（...）】块（视觉转写文本或文档提取正文）
  cleaned = cleaned.replace(/(?:\r?\n)*【(?:图片|附件|Image|Attachment)\s*\d+（[\s\S]*$/u, '');

  // 2. 剥离降级/失败提示 [提示：...图片/文档...]
  cleaned = cleaned.replace(/(?:\r?\n)*\[提示：[\s\S]*$/u, '');

  // 3. 剥离末尾换行追加的 [图片] path 与 [附件] path（支持单图/多图多附件）
  cleaned = cleaned.replace(/(?:\r?\n)*\[(?:图片|附件|image|attachment)\]\s*[\s\S]*$/u, '');

  // 4. 同行紧随末尾的情况（如 "目标文本[图片] C:\path"）
  cleaned = cleaned.replace(/\s*\[(?:图片|附件|image|attachment)\]\s*.*$/u, '');

  cleaned = cleaned.trim();
  return cleaned || objective.trim();
}

/**
 * 格式化历史或现有的 Goal 完成公告系统消息，将其中可能残留的图片/附件路径清洗掉。
 * 兼容中英文格式：
 * - 中文：🎯 Goal「...」执行完成 · 用时 ...
 * - 英文：🎯 Goal "..." completed · took ...
 */
export function sanitizeGoalSystemMessage(text: string): string {
  if (!text || !text.includes('🎯') || !text.includes('Goal')) return text;

  const zhMatch = text.match(/^(🎯\s*Goal\s*[「“"])([\s\S]+?)([」”"]\s*执行完成\s*·\s*用时\s*.+)$/u);
  if (zhMatch && zhMatch[1] && zhMatch[2] && zhMatch[3]) {
    return `${zhMatch[1]}${cleanGoalObjective(zhMatch[2])}${zhMatch[3]}`;
  }

  const enMatch = text.match(/^(🎯\s*Goal\s*")([\s\S]+?)("\s*completed\s*·\s*took\s*.+)$/u);
  if (enMatch && enMatch[1] && enMatch[2] && enMatch[3]) {
    return `${enMatch[1]}${cleanGoalObjective(enMatch[2])}${enMatch[3]}`;
  }

  return text;
}

/** Goal 用时格式化：「X 秒」（<1 分钟）/「X 分 Y 秒」（en: "Xs" / "Xm Ys"）。
 *  主进程（SessionManager 的 Goal 完成公告）与渲染层共用的单实现。 */
export function formatGoalDuration(seconds: number, lang: 'zh' | 'en'): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (lang === 'zh') return m > 0 ? (rest > 0 ? `${m} 分 ${rest} 秒` : `${m} 分钟`) : `${s} 秒`;
  return m > 0 ? (rest > 0 ? `${m}m ${rest}s` : `${m}m`) : `${s}s`;
}
