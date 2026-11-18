import type { PromptResponse } from '@agentclientprotocol/sdk';

import { log } from '../../log/logger';

const SUBAGENT_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\b(?!\/)/i;
const MESSAGE_CONTENT_RE = /\bcontent=([\s\S]*)$/;
const TRAILING_TAG_RE = /\s*<\/SYSTEM_MESSAGE>\s*$/i;

export interface AntigravitySubagentMessage {
  childId: string;
  text: string;
}

/** agy 的 send_message 在父会话里以 SYSTEM_MESSAGE 包装；只认带子会话 UUID 的
 * 发送者，task-<n> 的后台任务通知与普通用户回声都不能冒充子代理唤醒通知。 */
export function parseAntigravitySubagentMessage(text: string): AntigravitySubagentMessage | undefined {
  if (!text.includes('<SYSTEM_MESSAGE>') || !text.includes('[Message]')) return undefined;
  const sender = SUBAGENT_SENDER_RE.exec(text);
  if (!sender?.[1]) return undefined;
  const content = MESSAGE_CONTENT_RE.exec(text);
  if (!content) return undefined;
  const cleaned = (content[1] ?? '').replace(TRAILING_TAG_RE, '').trim();
  return { childId: sender[1], text: cleaned };
}

export interface IdleTranscriptWatchState {
  disposed: boolean;
  started: boolean;
  turnActive: boolean;
  postCancel: boolean;
  adoptionBlocked?: boolean;
  respawning?: boolean;
  subagentBindingPending: boolean;
  backgroundPending: boolean;
}

export function canResumeIdleTranscriptWatch(s: IdleTranscriptWatchState): boolean {
  return (
    !s.disposed &&
    s.started &&
    !s.turnActive &&
    !s.postCancel &&
    !s.adoptionBlocked &&
    !s.respawning &&
    !s.subagentBindingPending &&
    s.backgroundPending
  );
}

export interface AntigravityCancelHost {
  turnActive: boolean;
  selfResumed: boolean;
  backgroundPending: boolean;
  subagentPending: boolean;
  bgCommandsByTask: number;
  bgCommandsUnlinked: number;
  suppressPostCancel: () => void;
  cancelPendingRequests: () => void;
  cancelSession: () => Promise<void>;
  notifyTurnCancel: () => void;
  cancelBackgroundWork: () => void;
  finishSelfResumedCancelled: () => void;
}

/** 适配器停止收口：既覆盖活动回合，也覆盖回合已空闲但后台 Swarm/子代理/命令仍在挂起等待的场景（契约 303/506）。 */
export async function cancelAntigravityAdapter(host: AntigravityCancelHost): Promise<void> {
  if (!host.turnActive) {
    const hasBg =
      host.backgroundPending ||
      host.subagentPending ||
      host.bgCommandsByTask > 0 ||
      host.bgCommandsUnlinked > 0;
    if (!hasBg) return;
    host.suppressPostCancel();
    host.cancelPendingRequests();
    await host.cancelSession().catch(() => undefined);
    host.cancelBackgroundWork();
    return;
  }
  host.suppressPostCancel();
  host.cancelPendingRequests();
  await host.cancelSession();
  host.notifyTurnCancel();
  if (host.selfResumed) host.finishSelfResumedCancelled();
}

export interface SelfResumedBusyState {
  pendingPermissions: number;
  questionFlows: number;
  liveTools: number;
  hasTurnResponse: boolean;
  waitingOnStall: boolean;
}

export function isSelfResumedTurnBusy(s: SelfResumedBusyState): boolean {
  return s.pendingPermissions > 0 || s.questionFlows > 0 || s.liveTools > 0 || s.hasTurnResponse || s.waitingOnStall;
}

export interface AntigravityContinuationHost {
  adoptionBlocked: () => boolean;
  noteSuppressedFrame: (turnId: number) => void;
  turnId: () => number;
  continuationInFlight: () => boolean;
  setContinuationInFlight: (active: boolean) => void;
  disposed: () => boolean;
  started: () => boolean;
  sessionId: () => string | undefined;
  turnActive: () => boolean;
  selfResumed: () => boolean;
  hasTurnResponse: () => boolean;
  transcriptProjecting: () => boolean;
  stopTranscriptWatcher: () => void;
  clearIdleSuppressed: () => void;
  clearSelfResumedQuiet: () => void;
  startSelfResumedTurn: () => void;
  markPromptDispatch: () => void;
  dispatchContinuePrompt: (sessionId: string) => Promise<PromptResponse>;
  attachTurnResponse: (response: Promise<PromptResponse>) => Promise<void>;
  finishTurnError: () => void;
}

/** 唤醒回合交互挂起时的 continuation prompt 接管：复用已打开的 self-resumed 转录回合或开启新合成回合，避免重复开卡或双发 turn.started。 */
export async function runAntigravityInteractionContinuation(host: AntigravityContinuationHost): Promise<void> {
  if (host.adoptionBlocked()) {
    host.noteSuppressedFrame(host.turnId());
    return;
  }
  const sessionId = host.sessionId();
  if (host.continuationInFlight() || host.disposed() || !host.started() || !sessionId) return;
  const continuingMidTurn = host.turnActive() && host.selfResumed() && !host.hasTurnResponse();
  if (host.turnActive() && !continuingMidTurn) return;
  host.setContinuationInFlight(true);
  try {
    log.info('engine.antigravity', 'attaching continuation prompt for stalled interaction', {
      nextTurnId: continuingMidTurn ? host.turnId() : host.turnId() + 1,
      midTurn: continuingMidTurn,
    });
    host.clearIdleSuppressed();
    host.clearSelfResumedQuiet();
    if (continuingMidTurn) {
      if (host.transcriptProjecting()) host.stopTranscriptWatcher();
    } else {
      host.startSelfResumedTurn();
    }
    host.markPromptDispatch();
    let response: Promise<PromptResponse>;
    try {
      response = host.dispatchContinuePrompt(sessionId);
    } catch (err) {
      log.error('engine.antigravity', 'interaction continuation prompt dispatch failed', undefined, err);
      if (host.turnActive()) host.finishTurnError();
      return;
    }
    await host.attachTurnResponse(response);
  } finally {
    host.setContinuationInFlight(false);
  }
}
