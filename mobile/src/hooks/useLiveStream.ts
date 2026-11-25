/**
 * useLiveStreamMessages — 正文与思考双通道流式平滑 + 回显对齐共享 hook（契约 202 / 315）。
 *
 * 统一供 `SessionPage`、`SideChatOverlay`、`RaceLaneSheet` 消费：
 *  - 消费 `remoteStore.streamBySession[sessionId]` 与 `thinkingBySession[sessionId]`；
 *  - 经 `useDripText` 按 25fps 匀速释放（带 `resetKey=sessionId` 防止切会话/换泳道串态）；
 *  - `mergeThinkingEcho` 分离出 `liveThinking`（置于乐观 `pending` 提问之后、`live` 正文之前），
 *    避免刚发问时合成思考块排到用户气泡上方；
 *  - 下游 `useMemo` 仅依赖原始值字段而非 store 对象引用，避免每 150ms 攒批帧在 drip 拍之前空转重算。
 */
import { useMemo, useRef } from 'react';

import type { RemoteMessage } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { mergeStreamEcho, mergeThinkingEcho, type StreamEchoMerge } from '../components/turnFold';
import { useDripText } from './useDripText';

export interface LiveStreamMessagesResult extends StreamEchoMerge {
  liveThinking: RemoteMessage | null;
  streamEnded: boolean;
}

export function useLiveStreamMessages(
  sessionId: string | undefined,
  messages: RemoteMessage[],
  opts: { enabled?: boolean } = {},
): LiveStreamMessagesResult {
  const sid = sessionId ?? '';
  const enabled = opts.enabled !== false && Boolean(sid);
  const stream = useRemoteStore((s) => (sid ? s.streamBySession[sid] : undefined));
  const thinking = useRemoteStore((s) => (sid ? s.thinkingBySession[sid] : undefined));

  const streamTurnId = stream?.turnId ?? -1;
  const streamEnded = enabled && stream?.ended === true;
  const thinkingTurnId = thinking?.turnId ?? -1;
  const thinkingEnded = thinking?.ended === true;
  const thinkingSegSeq = thinking?.segSeq ?? 0;
  const thinkingMessageId = thinking?.messageId;

  const streamStartRef = useRef<{ sessionId: string; turnId: number; at: number }>({ sessionId: '', turnId: -1, at: 0 });
  const thinkingStartRef = useRef<{ sessionId: string; turnId: number; segSeq: number; at: number }>({
    sessionId: '',
    turnId: -1,
    segSeq: -1,
    at: 0,
  });

  const gateResetKey = enabled ? sid : '';
  const streamText = useDripText(
    enabled ? (stream?.text ?? '') : '',
    enabled && !!stream && !stream.ended,
    enabled ? (stream?.floor ?? 0) : 0,
    gateResetKey,
  );
  const thinkingText = useDripText(
    enabled ? (thinking?.text ?? '') : '',
    enabled && !!thinking && !thinking.ended,
    enabled ? (thinking?.floor ?? 0) : 0,
    gateResetKey,
  );

  const thinkingForMerge = useMemo<{ turnId: number; text: string; ended?: boolean; messageId?: string } | null>(() => {
    if (!enabled || thinkingTurnId < 0 || !thinkingText.trim()) return null;
    if (
      thinkingStartRef.current.sessionId !== sid ||
      thinkingStartRef.current.turnId !== thinkingTurnId ||
      thinkingStartRef.current.segSeq !== thinkingSegSeq
    ) {
      thinkingStartRef.current = { sessionId: sid, turnId: thinkingTurnId, segSeq: thinkingSegSeq, at: Date.now() };
    }
    return {
      turnId: thinkingTurnId,
      text: thinkingText,
      ...(thinkingEnded ? { ended: true } : {}),
      ...(thinkingMessageId ? { messageId: thinkingMessageId } : {}),
    };
  }, [enabled, sid, thinkingTurnId, thinkingSegSeq, thinkingEnded, thinkingMessageId, thinkingText]);

  const thinkingMerge = useMemo(
    () => mergeThinkingEcho(messages, thinkingForMerge, thinkingStartRef.current.at),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, thinkingForMerge],
  );

  const streamForMerge = useMemo<{ turnId: number; text: string } | null>(() => {
    if (!enabled || streamTurnId < 0 || !streamText.trim()) return null;
    if (streamStartRef.current.sessionId !== sid || streamStartRef.current.turnId !== streamTurnId) {
      streamStartRef.current = { sessionId: sid, turnId: streamTurnId, at: Date.now() };
    }
    return { turnId: streamTurnId, text: streamText };
  }, [enabled, sid, streamTurnId, streamText]);

  const echo = useMemo(
    () => mergeStreamEcho(thinkingMerge.base, streamForMerge, streamStartRef.current.at),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [thinkingMerge.base, streamForMerge],
  );

  // 一旦实时正文开启，丢弃尚未落盘的合成思考块（与 endStaleThinking 保持同一收尾契约）。
  const liveThinking = echo.live ? null : thinkingMerge.liveThinking;

  return {
    base: echo.base,
    liveThinking,
    live: echo.live,
    streamEnded,
  };
}
