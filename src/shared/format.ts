/**
 * format — 双端（桌面 main/renderer + 手机端 PWA）共用的格式化真源（纯函数，零平台依赖）。
 *
 * 为什么集中在这里：这些格式化函数历史上在两端各抄一份、改一处漏一处，
 * 已经出现过同款数字在两端显示不一致的漂移。唯一真源 + `scripts/check-reuse.mjs`
 * 的 R1 denylist 一起，把「禁止再抄一份��从文件注释升级为机制。
 *
 * 准入边界（见 AGENTS.md 复用契约）：
 *  - 只收纯函数：无 react/electron/zustand/DOM/node 内置/三方依赖；
 *  - 语言差异一律参数化（`lang`），不在 shared 里读 store；
 *  - 同款但**刻意分叉**的表款（各面板时长样式）在 shared 内以**各自具名函数**并存，
 *    不做「二选一统一」，函数名即样式契约，避免后人顺手合并；
 *  - `fmtEta`（桌面紧凑 `3m` vs 手机「3分钟」）属契约性分叉，留在各端并由
 *    守门脚本 allowlist 豁免，不进本文件。
 */

/** 语言参数：`'zh'` 走中文文案，其余（含 `'en'`）走英文。 */
export type FmtLang = string;

// ------------------------------------------------------------------ 相��时间

/** 相对时间「短档」：刚刚/now · Nm · Nh · Nd（侧栏、会话卡、定时任务列表同款）。 */
export function timeAgo(ts: number, lang: FmtLang): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return lang === 'zh' ? '刚刚' : 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

/** `timeAgoHuman` 需要的 i18n 键（各端字典自行提供对应文案）。 */
export type RelTimeKey = 'justNow' | 'timeSecsAgo' | 'timeMinsAgo' | 'timeHoursAgo';

/** 相对时间「人话档」（走 i18n 字典）：刚刚 / N秒前 / N分钟前 / N小时前。
 *  桌面 BrowserPanel / ComputerPanel / 通知中心共用；文案由调用端字典决定。 */
export function timeAgoHuman(
  ts: number,
  t: (key: RelTimeKey, params?: { n: number }) => string,
): string {
  const diff = Date.now() - ts;
  if (diff < 10_000) return t('justNow');
  if (diff < 60_000) return t('timeSecsAgo', { n: Math.floor(diff / 1000) });
  if (diff < 3_600_000) return t('timeMinsAgo', { n: Math.floor(diff / 60_000) });
  return t('timeHoursAgo', { n: Math.floor(diff / 3_600_000) });
}

/** 相对时间「长档」（全局搜索同款）：刚刚 / N 分钟前 / N 小时前 / N 天前。 */
export function timeAgoLong(ts: number, lang: FmtLang): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return lang === 'zh' ? '刚刚' : 'just now';
  if (diff < 3_600_000) {
    const m = Math.floor(diff / 60_000);
    return lang === 'zh' ? `${m} 分钟前` : `${m}m ago`;
  }
  if (diff < 86_400_000) {
    const h = Math.floor(diff / 3_600_000);
    return lang === 'zh' ? `${h} 小时前` : `${h}h ago`;
  }
  const d = Math.floor(diff / 86_400_000);
  return lang === 'zh' ? `${d} 天前` : `${d}d ago`;
}

/** 配额重置倒计时（cc-switch 同款）：>24h 显示 NdNh，否则 NhNm / Nm；已到期返回 null。 */
export function countdown(resetsAt?: number): string | null {
  if (!resetsAt) return null;
  const diff = resetsAt - Date.now();
  if (diff <= 0) return null;
  const hours = Math.floor(diff / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  if (hours > 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  return `${minutes}m`;
}

/** 文件修改时间：`YYYY/MM/DD HH:MM`（本地时区）；空值返回空串。 */
export function formatMtime(mtimeMs?: number): string {
  if (!mtimeMs) return '';
  const d = new Date(mtimeMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hour = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${year}/${month}/${day} ${hour}:${min}`;
}

// ---------------------------------------------------------------------- 路径

/** 路径基名（正反斜杠通吃、尾斜杠归一）。全分隔符输入原样返回（如 `/` → `/`）。 */
export function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

// ------------------------------------------------------------ 数字 / 用量 / 费用

/** 整数千分位（en-US 分组）；null/undefined 返回空串（消息卡缺失值场景）。 */
export function fmtInt(n: number | null | undefined): string {
  return n == null ? '' : n.toLocaleString('en-US');
}

/** 大数短格式（用量统计页专用）：zh 用 万/亿，en 用 k/M/B。 */
export function fmtShort(n: number, lang: FmtLang): string {
  if (lang === 'zh') {
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  }
  return fmtTokens(n);
}

/** 金额表款：≥1000 取整千分位；≥eps 两位小数；小于极小额阈值显示 `<sym>eps`。 */
export function fmtMoney(v: number, sym: string, eps: number): string {
  if (v >= 1000) return `${sym}${Math.round(v).toLocaleString('en-US')}`;
  if (v >= eps) return `${sym}${v.toFixed(2)}`;
  return `<${sym}${eps.toFixed(2)}`;
}

/** 估算费用格式：costUsd 汇总值按显示币种折算（CNY 显示时按汇率换算）。
 *  USD: $1,234 / $12.34 / $0.05 / <$0.01；CNY: ¥8,856 / ¥88.56 / ¥0.36 / <¥0.07。 */
export function fmtCost(usd: number, currency: 'usd' | 'cny' = 'usd', rate = 7.2): string {
  if (!Number.isFinite(usd) || usd <= 0) return currency === 'cny' ? '¥0' : '$0';
  const v = currency === 'cny' ? usd * rate : usd;
  const sym = currency === 'cny' ? '¥' : '$';
  const eps = currency === 'cny' ? 0.07 : 0.01; // 极小额阈值（CNY 按汇率放大）
  return fmtMoney(v, sym, eps);
}

/** 原币金额格式（单条回答费用用）：¥/CNY 与 $/USD 都精确到 0.01。 */
export function fmtCostNative(value: number, currency: 'usd' | 'cny'): string {
  if (!Number.isFinite(value) || value <= 0) return currency === 'cny' ? '¥0' : '$0';
  return fmtMoney(value, currency === 'cny' ? '¥' : '$', 0.01);
}

/** Token 数紧凑格式（带 M 档单实现；彻底禁止千分位逗号展示 token 数量）：
 *  空值/非法/非正 → '0'；<1000 取整原值；<1e6 一位小数 k（末尾 .0 自动消除）；
 *  ≥1e6 两位小数 M（多余 0 自动消除）。 */
export function fmtTokens(n: number | undefined | null): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const k = (n / 1000).toFixed(1).replace(/\.0$/, '');
    return `${k}k`;
  }
  const m = (n / 1_000_000).toFixed(2).replace(/\.00$/, '').replace(/(\.[1-9])0$/, '$1');
  return `${m}M`;
}

/** 上下文窗口档位：1M（整百万去小数）/ 1.5M / 200K / 原值。 */
export function fmtCtxWindow(n: number): string {
  if (n >= 1_000_000) return `${n % 1_000_000 === 0 ? n / 1_000_000 : (n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

/** 字节大小：KB/MB/GB 一位小数；<1KB 整数原值，小数最多两位（速率等）。 */
export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  // <1KB：字节计数天然是整数（原值直出）；速率等带小数的值最多两位，绝不吐浮点长尾
  // （`bytes/elapsed` 会给出 14.010507880910684 这种尾巴）。真小到 0.01 以下的正值也不归零（同 `fmtSeconds`）。
  if (Number.isInteger(n)) return `${n} B`;
  const v = n > 0 ? Math.max(0.01, Math.round(n * 100) / 100) : n;
  return `${v.toFixed(2).replace(/\.?0+$/, '')} B`;
}

// ---------------------------------------------------------------------- 时长

/** 秒值人性化：<0.1s 的正值保留 2～3 位小数避免归零（下限 0.001），其余一位小数，整秒去掉 .0。 */
export function fmtSeconds(s: number): string {
  if (s > 0 && s < 0.1) {
    const factor = s >= 0.0095 ? 100 : 1000;
    const rounded = Math.max(1 / factor, Math.round(s * factor) / factor);
    return rounded.toFixed(factor === 100 ? 2 : 3).replace(/\.?0+$/, '');
  }
  const v = Math.round(s * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** 已耗时（消息头/思考行同款）：<60s 走 `12.3s`，否则 `3m 12s`。 */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${fmtSeconds(s)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

/** 「执行中」旁的**本轮**计时（桌面 Heartbeat / 手机端顶栏胶囊同源）：
 *  整数秒，满分钟走 `1m05s` 表款（补零稳宽，避免秒数跳动时宽度抖动）。
 *  与 fmtElapsed（活动窗一位小数、防「Thought for 0s」）口径不同，
 *  独立成函数不改共享行为。 */
export function fmtTurnElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/** 已耗时「冒号表款」（赛马状态药丸）：`1:05` / `1:02:03`。 */
export function fmtElapsedClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** 当日时刻（轨迹/日志时间轴）：本地 `HH:MM:SS`。 */
export function fmtClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** 工具动作耗时表款（内置浏览器/电脑控制面板）：不足 1s 显示毫秒，否则一位小数秒。 */
export function fmtDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${fmtSeconds(ms / 1000)}s`;
}

/** 赛马统计表款（双端 RaceStatsCard）：`45s` / `1m 05s` / `1h 02m`（补零对齐）。 */
export function fmtDurationPadded(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

/** 会话统计紧凑款（消息卡/turnFold 思考行）：`45s` / `1m 5s`（秒不补零且恒显示）。 */
export function fmtDurationShort(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${fmtSeconds(s)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

/** 多阶段任务链外层 Worked for 的阶段数后缀；普通回合不传 count，保持原标题。 */
export function fmtWorkedStages(count?: number): string {
  return count == null ? '' : ` · ${count} stages`;
}

/** 用量抽屉款（手机端 SessionUsageSheet）：非正/非法值 `0s`，整分省秒（`3m` / `1m 5s`）。 */
export function fmtDurationUsage(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return sec > 0 ? `${m}m ${sec}s` : `${m}m`;
}

/** 定时任务运行耗时款（RunDetail 双端）：`3s` / `3m5s` / `1h2m`（无空格、零分量省略）。 */
export function fmtDurationCron(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 > 0 ? `${s % 60}s` : ''}`;
  return `${Math.floor(m / 60)}h${m % 60 > 0 ? `${m % 60}m` : ''}`;
}

// ---------------------------------------------------------------- 引擎档位标签

/** 思考深度档位显示名。**刻意不本地化**：各处一律英文（产品决定，勿「规范化」回来）。 */
export const EFFORT_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  none: 'Off',
  off: 'Off',
  auto: 'Auto',
  thinking: 'Thinking',
};

/** Effort 标签（英文口径）；未收录档位回退原始 id。大小写不敏感。 */
export function effortLabel(ef: string): string {
  return EFFORT_LABELS[ef.toLowerCase()] ?? ef;
}

// ---------------------------------------------------------------- 前缀 Emoji 提取

/** 前缀 Emoji 匹配正则：
 *  匹配开头的 Extended_Pictographic（含变体选择器 \uFE0F 与零宽连字 \u200D 组合），
 *  以及其后跟随的可选空白。
 *  用于总控台看板任务卡、会话行等「正在做什么」活动文本：
 *  将前缀 emoji（如 ✅、❌、🎯、🚀、⚠️ 等）与正文解耦独立渲染，
 *  防止双层流光（.activity-text）在 ::after 上施加的 -webkit-background-clip: text
 *  遮罩把彩色 emoji 的 Alpha 整体涂黑。
 */
export const PREFIX_EMOJI_REGEX = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*/u;

export interface SplitPrefixEmojiResult {
  emoji?: string;
  text: string;
}

export function splitPrefixEmoji(text: string): SplitPrefixEmojiResult {
  if (!text) return { text: '' };
  const match = text.match(PREFIX_EMOJI_REGEX);
  if (!match) return { text };
  return {
    emoji: match[1],
    text: text.slice(match[0].length),
  };
}
