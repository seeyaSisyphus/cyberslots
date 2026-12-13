/**
 * xagentCardEngine — 跨引擎子代理卡（`toolName === 'xagent'`）的引擎身份还原与头像呈现（双端 SSOT）。
 *
 * 宿主投影（`src/main/xagent/projections.ts` 的 `buildXAgentSubagentMeta`）把子代理目标引擎的
 * **短名**写进 `subagent.agentType`（契约 580 的「引擎徽标」），卡面拿不到机器可读的引擎 id。
 * 这里按短名反查引擎 id，双端统一把卡头图标换成该引擎的品牌字形，并按方案 A1 计算卡头圆片
 * 与字形的状态呈现：
 * - 运行态：淡金圈 + 星环公转，单色字形用 `--ink`、彩色字形保留原色；
 * - 终态：保持中性圆片底承托引擎品牌原色（不再把品牌字形染进绿/红底圆片），
 *   真完成挂 `.xagent-done-avatar`（纯净 `var(--bg-hover)` 中性底 + `var(--ink)` 主墨色，无绿环、图标不变色，
 *   完成语义由卡头右端 `✓ 已完成 / Done` 承载）、失败挂 `ring-err/45` 红环、取消图标去饱和半透退隐、
 *   兜底/回执/未知保持纯净中性圆片（`text-ink-faint`）。
 *
 * 两条硬约束：
 *  - 只认 `toolName === 'xagent'` 的卡：原生子代理的 `agentType` 是角色 slug，绝不能被当成引擎名。
 *  - 短名**唯一命中**才给 id：命中 0 个（未知引擎 / 短名改了）或多个（两引擎短名相同）一律返回
 *    `undefined`，调用方回落既有 Bot 图标 + 文字徽标 —— 宁可少画一个图标，绝不画错引擎。
 */
import type { TaskCardTerminalBadge } from './taskCardViewModel';
import { ENGINE_SHORT_LABELS, coerceEngineId, type EngineId } from './types';

/** 宿主为跨引擎子代理内联卡固定的工具名（契约 580）。 */
export const XAGENT_TOOL_NAME = 'xagent';

export interface TaskCardAvatarPresentation {
  /** 外层 24px 圆片（`rounded-full`）的色阶与描边类。 */
  readonly slotClass: string;
  /** XAgent 引擎字形在取消态的去饱和半透类；仅引擎字形消费。 */
  readonly iconClass?: string;
}

const NATIVE_AVATAR_SLOT_CLASS: Record<TaskCardTerminalBadge, string> = {
  // 完成语义只由卡头右端 ✓ 已完成 / Done 承载；左圆片收为纯净中性（bg-bg-hover + text-ink），
  // 与 xagent .xagent-done-avatar 同色阶，避免左右双绿抢戏，同时与取消/兜底的 text-ink-faint 拉开层次。
  done: 'bg-bg-hover text-ink',
  failed: 'bg-err/10 text-err',
  canceled: 'bg-bg-hover text-ink-faint',
  unknown: 'bg-bg-hover text-ink-faint',
  none: 'bg-bg-hover text-ink-faint',
};

const XAGENT_AVATAR_SLOT_CLASS: Record<TaskCardTerminalBadge, string> = {
  done: 'xagent-done-avatar',
  failed: 'bg-bg-hover text-ink-soft ring-1 ring-inset ring-err/45',
  canceled: 'bg-bg-hover text-ink-faint',
  unknown: 'bg-bg-hover text-ink-faint',
  none: 'bg-bg-hover text-ink-faint',
};

export function resolveXAgentCardEngine(
  toolName: string | undefined,
  agentType: string | undefined,
): EngineId | undefined {
  if (toolName !== XAGENT_TOOL_NAME) return undefined;
  const label = agentType?.trim();
  if (!label) return undefined;
  const hits = Object.entries(ENGINE_SHORT_LABELS).filter(([, shortLabel]) => shortLabel === label);
  const first = hits[0];
  return hits.length === 1 && first ? coerceEngineId(first[0]) : undefined;
}

/**
 * 推导 TaskCard 左侧 24px 圆片与内部引擎字形的状态类（双端唯一真源）。
 * - 原生子代理与等待卡：运行态金环 + 星轨，真完成走纯净中性 `bg-bg-hover text-ink`（不染绿），
 *   failed 走 `bg-err/10 text-err`，其余走 `bg-bg-hover text-ink-faint`；
 * - XAgent 引擎字形走方案 A1 中性圆片 + 轻环体系，避免彩色引擎标与绿/红底撞色。
 */
export function resolveTaskCardAvatarPresentation(input: {
  active: boolean;
  terminalBadge: TaskCardTerminalBadge;
  wait: boolean;
  xagentEngine: EngineId | undefined;
}): TaskCardAvatarPresentation {
  const isXAgentGlyph = Boolean(input.xagentEngine) && !input.wait;
  if (input.active) {
    return {
      slotClass: isXAgentGlyph
        ? 'ring-1 ring-accent/35 bg-accent/10 text-ink'
        : 'ring-1 ring-accent/35 bg-accent/10',
    };
  }
  if (!isXAgentGlyph) {
    return { slotClass: NATIVE_AVATAR_SLOT_CLASS[input.terminalBadge] };
  }
  return {
    slotClass: XAGENT_AVATAR_SLOT_CLASS[input.terminalBadge],
    ...(input.terminalBadge === 'canceled' ? { iconClass: 'opacity-55 grayscale' } : {}),
  };
}
