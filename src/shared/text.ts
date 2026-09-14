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
