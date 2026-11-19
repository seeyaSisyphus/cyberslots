import { randomUUID } from 'node:crypto';
import { BG_NOTICE_MAX_NAMES, bgNoticeRender, bgNoticeSeparator, type BgDoneNotice } from '@shared/bgNotice';
import { formatGoalDuration } from '@shared/goal';
import type { AppSettings, EngineEvent, UnifiedMessage } from '@shared/types';
import type { MessageStore } from '../messageStore';
import type { BgNoticeEntry } from './sessionLifecycleReset';
import type { LiveSession } from './sessionTypes';

export interface NoticeOpsHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'language'> };
  readonly messageStore: Pick<MessageStore, 'append' | 'flush' | 'whenIdle'>;
  readonly pendingGoalDoneMsg: Map<string, UnifiedMessage>;
  readonly bgNoticeBuf: Map<string, BgNoticeEntry>;
  forward: (sessionId: string, event: EngineEvent) => void;
  nowMs?: () => number;
  nextId?: () => string;
}

export function deliverSessionSystemNote(host: NoticeOpsHost, sessionId: string, note: UnifiedMessage): void {
  host.messageStore.append(sessionId, note);
  host.messageStore.flush(sessionId);
  host.forward(sessionId, { type: 'session.noteAppended', message: note });
}

export async function appendSessionSystemText(host: NoticeOpsHost, sessionId: string, text: string): Promise<void> {
  const note: UnifiedMessage = {
    kind: 'system',
    id: host.nextId?.() ?? randomUUID(),
    turnId: -1,
    text,
    createdAt: host.nowMs?.() ?? Date.now(),
  };
  deliverSessionSystemNote(host, sessionId, note);
  await host.messageStore.whenIdle(sessionId);
}

export function announceGoalDone(
  host: NoticeOpsHost,
  sessionId: string,
  objective: string,
  timeUsedSeconds: number,
): void {
  const lang = host.settings.get().language === 'en' ? 'en' : 'zh';
  const doneMsg: UnifiedMessage = {
    kind: 'system',
    id: host.nextId?.() ?? randomUUID(),
    turnId: -1,
    text:
      lang === 'zh'
        ? `🎯 Goal「${objective}」执行完成 · 用时 ${formatGoalDuration(timeUsedSeconds, 'zh')}`
        : `🎯 Goal "${objective}" completed · took ${formatGoalDuration(timeUsedSeconds, 'en')}`,
    createdAt: host.nowMs?.() ?? Date.now(),
  };
  const status = host.sessions.get(sessionId)?.meta.status;
  if (status === 'running' || status === 'awaiting') {
    host.pendingGoalDoneMsg.set(sessionId, doneMsg);
    return;
  }
  deliverSessionSystemNote(host, sessionId, doneMsg);
}

export function queueBgNotice(host: NoticeOpsHost, sessionId: string, name?: string): void {
  const prev = host.bgNoticeBuf.get(sessionId);
  if (prev) clearTimeout(prev.timer);
  const names = [...(prev?.names ?? []), ...(name ? [name] : [])];
  const count = (prev?.count ?? 0) + 1;
  const timer = setTimeout(() => flushBgNotice(host, sessionId), 1200);
  timer.unref?.();
  host.bgNoticeBuf.set(sessionId, { names, count, timer });
}

export function flushBgNotice(host: NoticeOpsHost, sessionId: string): void {
  const buf = host.bgNoticeBuf.get(sessionId);
  if (!buf) return;
  clearTimeout(buf.timer);
  host.bgNoticeBuf.delete(sessionId);
  if (!host.sessions.has(sessionId)) return;
  const lang = host.settings.get().language === 'en' ? 'en' : 'zh';
  const r = bgNoticeRender({ names: buf.names, count: buf.count }, bgNoticeSeparator(lang));
  const text =
    lang === 'zh'
      ? r.key === 'bgNoticeDone' ? `后台任务已完成：${r.params.name}，结果将在本轮结束后自动接续。`
        : r.key === 'bgNoticeDoneUnnamed' ? '后台任务已完成，结果将在本轮结束后自动接续。'
        : r.key === 'bgNoticeDoneMany' ? `后台任务已完成：${r.params.names}（共 ${r.params.count} 个），结果将在本轮结束后自动接续。`
        : `${r.params.count} 个后台任务已完成，结果将在本轮结束后自动接续。`
      : r.key === 'bgNoticeDone' ? `Background task finished: ${r.params.name}; its result will continue in a follow-up turn.`
        : r.key === 'bgNoticeDoneUnnamed' ? 'Background task finished; its result will continue in a follow-up turn.'
        : r.key === 'bgNoticeDoneMany' ? `Background tasks finished: ${r.params.names} (${r.params.count} total); their results will continue in a follow-up turn.`
        : `${r.params.count} background tasks finished; their results will continue in a follow-up turn.`;
  const notice: BgDoneNotice = { type: 'bgDone', names: buf.names.slice(0, BG_NOTICE_MAX_NAMES), count: buf.count };
  deliverSessionSystemNote(host, sessionId, {
    kind: 'system',
    id: host.nextId?.() ?? randomUUID(),
    turnId: -1,
    text,
    notice,
    createdAt: host.nowMs?.() ?? Date.now(),
  });
}
