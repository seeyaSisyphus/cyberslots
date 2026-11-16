/**
 * Pi 的 `turn.ended` 载荷构造（纯函数）。
 *
 * 只有一条真规则值得钉：**`backgroundKind` 只在真的有后台出身时出现**。
 * 它是「这一回合属于哪一类自起回合」的唯一标记 —— 压缩回合不带 `backgroundKind='compact'`
 * 会让 UI 把压缩卡当成普通回合收尾（后续排队消息也会滞留），凭空给普通回合带上它则会
 * 让每次正常回答都被当成后台任务结算。所以是「有才带」而不是「总是带 / 总是不带」。
 *
 * `durationMs` 保持**键恒在**（无起点时为 `undefined`）：`turn.ended` 经 IPC 结构化克隆到
 * 渲染层，`undefined` 值会被保留，消费方习惯 `durationMs` 键存在与否来判断「有耗时」的写法
 * 不该被这次重构悄悄改掉。
 */
import type { UsageInfo } from '@shared/types';

export type PiBackgroundKind = 'compact' | 'goal-idle' | 'task';

export interface PiTurnEndInput {
  turnId: number;
  stopReason: string;
  usage: UsageInfo | undefined;
  /** 回合起点（ms epoch）；0 / undefined = 本回合没有起点（不发耗时）。 */
  turnStartAt: number | undefined;
  /** 自起回合的出身；普通回合为 undefined。 */
  backgroundKind?: PiBackgroundKind;
  /** 时钟注入（便于测 durationMs 而不依赖墙钟）。 */
  now: number;
}

export interface PiTurnEndPayload {
  kind: 'turn.ended';
  turnId: number;
  stopReason: string;
  usage: UsageInfo | undefined;
  durationMs: number | undefined;
  backgroundKind?: PiBackgroundKind;
}

export function buildPiTurnEnd(input: PiTurnEndInput): PiTurnEndPayload {
  const durationMs = input.turnStartAt ? input.now - input.turnStartAt : undefined;
  return {
    kind: 'turn.ended',
    turnId: input.turnId,
    stopReason: input.stopReason,
    usage: input.usage,
    durationMs,
    ...(input.backgroundKind === undefined ? {} : { backgroundKind: input.backgroundKind }),
  };
}
