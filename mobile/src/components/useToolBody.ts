/**
 * useToolBody — 工具卡「大正文」按需取回（从 TurnParts 抽出的共享 Hook）。
 *
 * 投影对终态超阈值的 detail/command/子代理过程流/技能提案 `skillMd` 只带
 * `*Deferred` 标记（见主进程 settingsProjection 的 REMOTE_BODY_INLINE_MAX），
 * 展开时经 `session.messageBody` 取回全文并缓存。
 *
 * 抽成独立文件的理由：`SkillProposalCard` 也要按需取回被 defer 的 SKILL.md 正文，
 * 而它由 TurnParts 渲染 —— Hook 留在 TurnParts 里会形成 `TurnParts ⇄ Card` 循环引用。
 *
 * **fetch-then-open**：点按后先取数、到位再展开 —— 展开区内不做「先占位再填」，
 * 否则占位高度不可能等于真实内容高，到达时必然二次长高（用户点名的抖动类）。
 * loading 期间只把**既有固定尺寸槽位**的内容换成 spinner，DOM 结构与几何零变化。
 *
 * 不预取：任何无手势回填都会改变已渲染卡的高度，可能顶动正在阅读的视口。
 */
import { useState } from 'react';

import type { RemoteMessage, RemoteMessageBody } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { taskProgressKey } from '../store/taskProgressOverlay';
import { useMessageBodyFetcher, useSessionId } from './sessionScope';

export type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

export function useMessageBody(msg: ToolCallMsg): {
  body: RemoteMessageBody | undefined;
  loading: boolean;
  ensure: () => Promise<boolean>;
} {
  const sessionId = useSessionId();
  // 泳道（赛马）覆盖成 race.messageBody：角色会话带 raceId，会话面守卫会拒。
  const laneFetch = useMessageBodyFetcher();
  const [loading, setLoading] = useState(false);
  // 只订阅本条消息的缓存槽位：别的卡取回正文不会让本卡重渲染。
  const body = useRemoteStore((s) => (sessionId ? s.messageBodies[`${sessionId}:${msg.id}`] : undefined));
  const overlayWave = useRemoteStore((s) =>
    sessionId ? s.taskProgressByKey?.[taskProgressKey(sessionId, msg.id)]?.wave : undefined,
  );
  // 拆卡重试（runEpoch）与原卡续跑（wave）：缓存里可能还是上一轮/上一波次的延迟正文 ——
  // 旧 epoch / 旧 wave 一律视为未取回，ensure 时重拉当前正文。旧宿主 body 缺省字段时
  // 只重拉一次，避免每次展开都反复打 session.messageBody。
  const [retriedEpoch, setRetriedEpoch] = useState<number | undefined>(undefined);
  const [retriedWave, setRetriedWave] = useState<number | undefined>(undefined);
  const cardEpoch = msg.task?.subagent?.runEpoch;
  const msgWave = msg.task?.subagent?.wave ?? 1;
  const expectedWave = Math.max(msgWave, overlayWave ?? 1);
  const bodyEpoch = body?.subagent?.runEpoch;
  const bodyWave = body?.subagent?.wave;
  const epochStale =
    cardEpoch !== undefined &&
    (bodyEpoch === undefined ? retriedEpoch !== cardEpoch : bodyEpoch < cardEpoch);
  const waveStale =
    expectedWave > 1 &&
    (bodyWave === undefined ? retriedWave !== expectedWave : bodyWave < expectedWave);
  const effectiveBody = epochStale || waveStale ? undefined : body;
  const ensure = async (): Promise<boolean> => {
    if (effectiveBody) return true;
    if (cardEpoch !== undefined) setRetriedEpoch(cardEpoch);
    if (expectedWave > 1 && msgWave === expectedWave) setRetriedWave(expectedWave);
    if (laneFetch) {
      setLoading(true);
      try {
        return await laneFetch(msg.id);
      } finally {
        setLoading(false);
      }
    }
    if (!sessionId) return false;
    setLoading(true);
    try {
      return await useRemoteStore.getState().loadMessageBody(sessionId, msg.id);
    } finally {
      setLoading(false);
    }
  };
  return { body: effectiveBody, loading, ensure };
}

/** 展开性判据的统一口径：值已内联 → 有；未内联但带 deferred 标记 → 有（需取回）。
 *  消费端永不感知阈值，只看 `!!值 || !!标记`。 */
export const hasBody = (value: unknown, deferred: true | undefined): boolean => !!value || !!deferred;

export interface ResolvedEditCardBody {
  patch?: string;
  diff?: { path: string; oldText?: string; newText?: string };
  detail?: string;
  hasLoadedBody: boolean;
  hasDetail: boolean;
}

/** 合并 EditCard 内联字段与 messageBody 按需正文（把分支预算收口在 Hook 模块，守住 TurnParts 体量基线）。 */
export function resolveEditCardBody(
  msg: ToolCallMsg,
  body: RemoteMessageBody | undefined,
  active: boolean,
): ResolvedEditCardBody {
  const patch = msg.patch ?? body?.patch;
  const inlineDiff =
    msg.diff && !msg.diffDeferred && (msg.diff.oldText != null || msg.diff.newText != null)
      ? msg.diff
      : undefined;
  const diff = inlineDiff ?? body?.diff ?? (!msg.diffDeferred ? msg.diff : undefined);
  const detail = msg.detail ?? body?.detail;
  const hasLoadedBody = !!(patch || diff || detail);
  const hasDetail =
    !active && !!(hasLoadedBody || msg.patchDeferred || msg.diffDeferred || msg.detailDeferred);
  return { patch, diff, detail, hasLoadedBody, hasDetail };
}
