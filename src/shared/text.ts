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
/**
 * 截断终点回退：end-1 处是 UTF-16 高代理项时退一位，绝不把代理对劈成两半 ——
 * 劈出的孤立代理项 JS 侧 JSON.parse 能忍，但会整行毒死 codex（Rust
 * serde_json 拒收孤立代理转义）、落 UTF-8 时则变 U+FFFD 实损。全仓截断/
 * 切片共用这一条回退规则（守门脚本 R1 禁止另写副本）。
 */
function cutEnd(text: string, end: number): number {
  const unit = text.charCodeAt(end - 1);
  return unit >= 0xd800 && unit <= 0xdbff ? end - 1 : end;
}

export function truncate(text: string, max: number, lang: 'zh' | 'en' = 'zh'): string {
  if (text.length <= max) return text;
  const end = cutEnd(text, max);
  const removed = text.length - end;
  return lang === 'en'
    ? `${text.slice(0, end)}…[truncated ${removed} chars]`
    : `${text.slice(0, end)}…[已截断 ${removed} 字符]`;
}

/**
 * 压成单行再截断（尾随省略号，**不**标注字数）：摘要 / 轨迹 / 错误短串用途。
 * 三处曾各写一份（extension/mcpTest、remote/raceProjection、race/RaceTrajectory），
 * 语义逐字相同，收进这里；唯一真源由守门脚本 R1 兜底。
 */
export function truncateOneLine(text: string, max: number): string {
  const one = text.trim().replace(/\s+/g, ' ');
  if (one.length <= max) return one;
  return `${one.slice(0, cutEnd(one, max))}…`;
}

/**
 * 无标记安全切片：按码元上限直切但绝不劈开代理对（回退规则与 truncate
 * 同源）。供不适合追加「已截断」标记的中间切片点（快照单值截断、大载荷
 * 头部摘录、回执里的 URL 短串）使用 —— 加不加省略号由调用点自定。
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, cutEnd(text, max));
}

/**
 * 尾侧安全切片：取末尾至多 max 个码元，起点落在代理对后半（低代理项）时
 * 向后让一位，绝不以孤立低代理项开头（与 cutText 的回退规则同源对称）。
 * 供「头 + … + 尾」式中尾段的截取使用。
 */
export function cutTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.length - max;
  const unit = text.charCodeAt(start);
  return text.slice(start + (unit >= 0xdc00 && unit <= 0xdfff ? 1 : 0));
}
