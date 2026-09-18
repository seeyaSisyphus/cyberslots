/**
 * 切模型后的上下文窗口即时同步提示 —— 纯函数，主进程（SessionManager 的
 * models.update 同步）专用。窗口真值仍以引擎回合末上报为准（claude 经
 * result.modelUsage 习得、codex/kimi 等经 usage.update 回推），这里只负责
 * 切换瞬间用目录/习得值桥接，避免 ContextRing 停在旧模型窗口。
 */

/** 提示用的紧凑 token 数（≥1000 显示 k，与渲染层 fmtTokens 同风格）。 */
export function fmtTokensCompact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k` : String(n);
}

/** 切换到更小窗口且当前占用已超出时的警告文案；未超出/窗口未知返回 null。
 *  文案与历史渲染层版本保持一致（双端消息流里同源展示）。 */
export function contextOverflowNotice(used: number, size: number, lang: 'zh' | 'en'): string | null {
  if (size <= 0 || used <= size) return null;
  return lang === 'zh'
    ? `⚠ 当前上下文占用 ${fmtTokensCompact(used)} 已超过新模型窗口 ${fmtTokensCompact(size)}，继续使用可能报错，建议先压缩。`
    : `⚠ Current context (${fmtTokensCompact(used)}) exceeds the new model window (${fmtTokensCompact(size)}) — compact before continuing.`;
}
