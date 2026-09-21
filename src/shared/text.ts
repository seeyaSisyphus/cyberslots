/**
 * text — 双端共用的文本转义真源（纯函数，零平台依赖）。
 *
 * 为什么集中：escapeHtml 历史上在桌面两处 + popup + 手机端各抄一份，
 * 且字符集不一致（桌面/popup/手机三处只转义三个字符，popup 版额外转义双引号）。
 * 这里统一取四字符安全超集：文本节点渲染结果与旧版逐字节一致，
 * 属性场景下额外转义双引号更安全。唯一真源由守门脚本 R1 兜底。
 */

/** HTML 转义（& < > "）。 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}

/**
 * 前缀截断 + 已截断字数标注（审批理由 / 结果文本用）。
 * 与 `truncateOneLine` 是**两种口径**，勿互相替代：本函数不压空白、不 trim，
 * 且显式告知被截断多少字（审批场景要让用户知道「这里是概要」）。
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断 ${text.length - max} 字符]`;
}

/**
 * 压成单行再截断（尾随省略号，**不**标注字数）：摘要 / 轨迹 / 错误短串用途。
 * 三处曾各写一份（extension/mcpTest、remote/raceProjection、race/RaceTrajectory），
 * 语义逐字相同，收进这里；唯一真源由守门脚本 R1 兜底。
 */
export function truncateOneLine(text: string, max: number): string {
  const one = text.trim().replace(/\s+/g, ' ');
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
