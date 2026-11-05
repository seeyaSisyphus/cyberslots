/**
 * activityTail — SessionPage 流尾临时行（Working… / 派发中… / 排队中…）的准入。
 *
 * 单一判据：尾行只在「宿主管辖的回合确实在途」且「流尾没有可见活动、没有驻留
 * 的活动组」时出现，避免与 ActivityWindow 的第二份进行态同屏。
 *
 * 抽成叶子纯函数是体量棘轮要求（契约 452）：SessionPage 只传折算好的布尔值，
 * 不在页面里叠条件分支；宿主状态永不进 shared。
 */

import { hasInFlightTurn, hasTailOpenActivityGroup, hasVisibleActivity, shouldShowWorkingTail, type StreamMsg } from '@shared/turnFold';

/** 流尾判据（与 Working 准入同源；页面只从本叶子拿一个导入面）。 */
export { hasInFlightTurn, hasVisibleActivity };

/** 宿主回合真实在途：starting / sending / dispatching 瞬态都不算（同桌面口径）。 */
export function turnActiveOf(status: string | undefined): boolean {
  return status === 'running' || status === 'awaiting';
}

export function shouldShowTailIndicator<T extends StreamMsg>(
  messages: T[],
  opts: {
    /** 会话状态投影（只在有值时折算为在途；idle/closed/error 不得驻留）。 */
    status: string | undefined;
    turnBusy: boolean;
    sending: boolean;
    enqueuing: boolean;
    tailLoaded: boolean;
    itemCount: number;
  },
): boolean {
  if (!opts.tailLoaded || opts.itemCount === 0) return false;
  const turnActive = turnActiveOf(opts.status);
  if (hasVisibleActivity(messages)) return false;
  // 流尾活动组驻留：发送 / 排队 / Working 三个分支共用同一个互斥判据。
  if (turnActive && hasTailOpenActivityGroup(messages)) return false;
  return opts.sending || opts.enqueuing || (opts.turnBusy && shouldShowWorkingTail(messages, { turnActive }));
}
