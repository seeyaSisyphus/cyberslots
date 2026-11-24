/**
 * useTranscriptSheetPoll — WorkflowCard / TaskCard 抽屉完整转录的共享按需轮询 Hook。
 *
 * 契约对齐：
 *  - 契约 355：运行中按 `transcriptPollDelayMs(stall)` 零推进退避（3s → 10s → 30s），
 *    连续 `TRANSCRIPT_STALL_LIMIT` 次零推进停表；成员或任务终态停表；异常不续排；
 *  - 契约 212：`isLive` / `fingerprintOf` / `wake` 状态经 ref 读取，绝不放进轮询 effect
 *    依赖（状态翻转或推进信号到达时不能重启整条轮询状态机）；
 *  - 即时唤醒：WS `session.taskProgress` 推送使 `wakeSignal` 变化时，清空停滞计数、
 *    取消等待中的慢定时器并受最小冷却保护（350ms / 超千条 800ms）立即拉取一次。
 */

import { useEffect, useRef, useState } from 'react';

import { TRANSCRIPT_STALL_LIMIT, transcriptPollDelayMs } from '@shared/subagentTranscript';
import type { RemoteWorkflowAgentTranscript } from '../rpc/protocol';
import { client } from '../store/remoteStore';

const MIN_WAKE_GAP_NORMAL_MS = 350;
const MIN_WAKE_GAP_LARGE_MS = 800;
const LARGE_TRANSCRIPT_ENTRIES = 1000;

export interface UseTranscriptSheetPollOptions {
  enabled: boolean;
  targetId: string | undefined;
  sessionId: string;
  messageId: string;
  laneFetcher?: ((messageId: string, agentId: string) => Promise<RemoteWorkflowAgentTranscript>) | null;
  isLive: () => boolean;
  fingerprintOf: (res: RemoteWorkflowAgentTranscript) => number | undefined;
  wakeSignal?: string;
}

export function useTranscriptSheetPoll({
  enabled,
  targetId,
  sessionId,
  messageId,
  laneFetcher,
  isLive,
  fingerprintOf,
  wakeSignal,
}: UseTranscriptSheetPollOptions): RemoteWorkflowAgentTranscript | null {
  const [record, setRecord] = useState<{ forId: string; data: RemoteWorkflowAgentTranscript } | null>(null);

  const isLiveRef = useRef(isLive);
  isLiveRef.current = isLive;
  const fingerprintRef = useRef(fingerprintOf);
  fingerprintRef.current = fingerprintOf;
  const triggerWakeRef = useRef<(() => void) | null>(null);

  const sessionKey = `${enabled ? 1 : 0}\0${targetId ?? ''}\0${messageId}\0${sessionId}\0${laneFetcher ? 1 : 0}`;
  const prevWakeRef = useRef<{ key: string; wake: string | undefined }>({ key: '', wake: undefined });

  useEffect(() => {
    if (!enabled || !targetId) {
      triggerWakeRef.current = null;
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastAdvance: number | undefined;
    let stall = 0;
    let inFlight = false;
    let rerunQueued = false;
    let pollingStopped = false;
    let lastPullAt = 0;
    let entryCount = 0;
    let wasLive = isLiveRef.current();

    const clearPendingTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const minGapMs = (): number =>
      entryCount > LARGE_TRANSCRIPT_ENTRIES ? MIN_WAKE_GAP_LARGE_MS : MIN_WAKE_GAP_NORMAL_MS;

    const scheduleWakePull = (): void => {
      clearPendingTimer();
      const wait = Math.max(0, minGapMs() - (Date.now() - lastPullAt));
      if (wait === 0) {
        void pull();
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        void pull();
      }, wait);
    };

    const pull = async (): Promise<void> => {
      clearPendingTimer();
      inFlight = true;
      lastPullAt = Date.now();
      wasLive = isLiveRef.current();
      let failed = false;
      let advanced = false;
      try {
        const r = laneFetcher
          ? await laneFetcher(messageId, targetId)
          : await client.call<RemoteWorkflowAgentTranscript>(
              'session.workflowTranscript',
              { sessionId, messageId, agentId: targetId },
              30_000,
            );
        if (!cancelled) {
          setRecord({ forId: targetId, data: r });
          if (r.source === 'live-only') {
            pollingStopped = true;
            rerunQueued = false;
          }
          entryCount = r.entries.length;
          const fp = fingerprintRef.current(r);
          advanced = fp !== undefined && fp !== lastAdvance;
          lastAdvance = fp;
        }
      } catch {
        failed = true;
        pollingStopped = true;
        if (!cancelled) {
          setRecord({ forId: targetId, data: { entries: [], unavailable: true } });
        }
      } finally {
        inFlight = false;
        if (!cancelled && !failed && !pollingStopped) {
          const liveNow = isLiveRef.current();
          if (rerunQueued) {
            rerunQueued = false;
            if (liveNow || wasLive) {
              stall = 0;
              scheduleWakePull();
            }
          } else if (liveNow) {
            stall = advanced ? 0 : stall + 1;
            if (stall < TRANSCRIPT_STALL_LIMIT) {
              timer = setTimeout(() => {
                timer = undefined;
                void pull();
              }, transcriptPollDelayMs(stall));
            }
          }
        }
      }
    };

    triggerWakeRef.current = () => {
      if (cancelled || pollingStopped) return;
      const liveNow = isLiveRef.current();
      const justSettled = wasLive && !liveNow;
      if (!liveNow && !justSettled) return;
      stall = 0;
      if (inFlight) {
        rerunQueued = true;
        return;
      }
      scheduleWakePull();
    };

    void pull();

    return () => {
      cancelled = true;
      triggerWakeRef.current = null;
      clearPendingTimer();
    };
  }, [enabled, targetId, messageId, sessionId, laneFetcher]);

  useEffect(() => {
    const prev = prevWakeRef.current;
    if (prev.key !== sessionKey) {
      prevWakeRef.current = { key: sessionKey, wake: wakeSignal };
      return;
    }
    if (prev.wake === wakeSignal) return;
    prevWakeRef.current = { key: sessionKey, wake: wakeSignal };
    triggerWakeRef.current?.();
  }, [sessionKey, wakeSignal]);

  return enabled && targetId && record && record.forId === targetId ? record.data : null;
}
