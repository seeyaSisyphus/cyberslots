/**
 * SubagentStatsView — 子代理三维性能指标（tok / 耗时 / 工具数）跨端唯一实现。
 *
 * 桌面 `SubagentTranscript.tsx`（`SubagentStats`）与移动 `TurnParts.tsx`（`SubagentStats`）
 * 两处旧实现逐字同构，现由本文件唯一持有；两端只在旧位置保留 memo 适配器
 * （`src/renderer/src/components/SubagentStats.tsx` / `mobile/src/components/SubagentStats.tsx`），
 * 由适配器用本端 `useT()` 注入 `labels.usage`（契约 455：共享层不持有端内 i18n）。
 *
 * 视觉契约（2026-09-27 分隔线收敛 + 模块身份）：
 *  - **只出内容，不出 chrome**（无边框、无底色、无 padding）—— 面板外框由调用方给，
 *    这样它才能与紧随其后的转录**共用同一条入口线**：stats 在场时由 stats 承担
 *    「卡头 → 过程」那条线，转录容器就不再画线（否则两面板各画一条 = 两根连排横线）。
 *  - **模块身份靠标签而非分隔线**：`用量` 小标与转录的 `过程` 同款（uppercase
 *    tracking 弱色），线少了但「这是另一块」照样一眼可辨。
 *  - 数值行**不再挂 `border-b`** —— 它下面没有需要分隔的东西，纯冗余（旧实现有）。
 *
 * 端内差异只经 props 注入：
 *  - `showIcons`：移动端 true（数值前挂 ⚡/⏱️/🔧），桌面 false（纯文本）；
 *  - `labelClassName`：标签字号（桌面 `text-[10px]` / 移动 `text-[9.5px]`，刻意不统一）；
 *  - `rowClassName`：数值行附加类名（当前两端一致，留作端内注入面）。
 */
import { fmtDurationShort, fmtTokens } from '@shared/format';

export interface SubagentStatsData {
  totalTokens?: number;
  totalDurationMs?: number;
  totalToolUseCount?: number;
}

export interface SubagentStatsViewLabels {
  /** 「用量」小标（端内 `useT('subagentUsage')` 注入）。 */
  usage: string;
}

export interface SubagentStatsViewProps {
  stats: SubagentStatsData;
  /** 由调用端 `useT()` 注入的文案（共享层禁止依赖 i18n）。 */
  labels: SubagentStatsViewLabels;
  /** 移动端为 true：数值前挂 ⚡/⏱️/🔧；桌面端 false：纯文本。 */
  showIcons?: boolean;
  /** 是否显示「用量」小标（折叠态底行传 false，展开区默认 true）。 */
  showLabel?: boolean;
  /** 标签附加类名（字号由端内注入：桌面 10px / 移动 9.5px）。 */
  labelClassName?: string;
  /** 数值行附加类名。 */
  rowClassName?: string;
}

export function SubagentStatsView({
  stats,
  labels,
  showIcons = false,
  showLabel = true,
  labelClassName = '',
  rowClassName = '',
}: SubagentStatsViewProps): JSX.Element {
  return (
    <>
      {showLabel && (
        <div className={`mb-1.5 font-semibold uppercase tracking-wider text-ink-faint ${labelClassName}`}>{labels.usage}</div>
      )}
      <div className={`flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-ink-faint ${rowClassName}`}>
        {stats.totalTokens != null && <span>{showIcons ? '⚡ ' : ''}{fmtTokens(stats.totalTokens)} tok</span>}
        {stats.totalDurationMs != null && <span>{showIcons ? '⏱️ ' : ''}{fmtDurationShort(stats.totalDurationMs)}</span>}
        {stats.totalToolUseCount != null && <span>{showIcons ? '🔧 ' : ''}{stats.totalToolUseCount} tools</span>}
      </div>
    </>
  );
}
