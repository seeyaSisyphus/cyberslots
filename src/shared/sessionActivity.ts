import type { SessionStatus } from './types';

/** 对话回合自身处于运行或等待应答态（不同于 starting 引擎握手中）。 */
export function isSessionTurnActive(status: SessionStatus): boolean {
  return status === 'running' || status === 'awaiting';
}

/** 会话对话层忙碌（运行中 / 等待应答 / 主进程投递在途）。 */
export function isConversationBusy(status: SessionStatus, dispatching?: boolean): boolean {
  return isSessionTurnActive(status) || Boolean(dispatching);
}

export interface ArchiveGateInput {
  locked?: boolean;
  status: SessionStatus;
  dispatching?: boolean;
  raceActive?: boolean;
  undoing?: boolean;
  compacting?: boolean;
}

/** 会话是否禁止归档（主进程/桌面/手机唯一真源：涵盖 running / starting / awaiting /
 *  dispatching / raceActive / locked / undoing / compacting）。 */
export function isSessionArchiveBlocked(input: ArchiveGateInput): boolean {
  return Boolean(
    input.locked ||
      input.undoing ||
      input.compacting ||
      input.raceActive ||
      input.dispatching ||
      input.status === 'running' ||
      input.status === 'starting' ||
      input.status === 'awaiting',
  );
}

export interface CompactGateInput {
  archived?: boolean;
  status: SessionStatus;
  dispatching?: boolean;
  undoing?: boolean;
  compacting?: boolean;
}

/** 是否允许发起上下文压缩：starting 放行（ensureRuntime 会等就绪），running / awaiting /
 *  dispatching / undoing / compacting / archived 一律拦截。 */
export function canCompactSession(input: CompactGateInput): boolean {
  return (
    !input.archived &&
    !input.undoing &&
    !input.compacting &&
    !input.dispatching &&
    !isSessionTurnActive(input.status)
  );
}
