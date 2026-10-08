/**
 * useTurnCosts — 单回合预估费用的手机端唯一取回实现（SessionPage 与 SideChatOverlay 共用）。
 *
 * **费率表只在主进程；服务端按 messageId 读权威消息快照算价**，手机端不做任何计价：
 * 只把当前消息流里的 turn_end 快照（id + createdAt + usage + modelId）序列化成变更检测键，
 * 键变化才发一次 `session.turnUsageCosts` RPC（普通流式 text.delta 不会触发 IPC），
 * 主进程返回 `RemoteTurnUsageCost[]` 后按 messageId 回填成与桌面 MessageList 的
 * `turnCosts` 同形的 Record。
 *
 * 失败静默（保持上次值或空对象，不弹错）；`alive` 标志防止组件卸载 / 会话切换后
 * 的迟到响应写回状态。
 */

import { useEffect, useMemo, useState } from 'react';

import type { RemoteMessage, RemoteTurnUsageCost } from '../rpc/protocol';
import { client } from '../store/remoteStore';

/** 无 sessionId / 无 turn_end 时的稳定空对象（引用恒等，防下游 memo 失效）。 */
const EMPTY: Record<string, RemoteTurnUsageCost> = {};

interface TurnCostRequest {
  messageId: string;
  createdAt: number;
  usage: Extract<RemoteMessage, { kind: 'turn_end' }>['usage'];
  modelId: string | undefined;
}

interface TurnCostState {
  sessionId: string;
  costs: Record<string, RemoteTurnUsageCost>;
}

export function useTurnCosts(
  sessionId: string | undefined,
  messages: RemoteMessage[],
): Record<string, RemoteTurnUsageCost> {
  // 请求快照：turn_end 按出现顺序收集并去重（id 是回填键，重复 id 只算一次）。
  const requests = useMemo<TurnCostRequest[]>(() => {
    const seen = new Set<string>();
    const list: TurnCostRequest[] = [];
    for (const m of messages) {
      if (m.kind !== 'turn_end' || seen.has(m.id)) continue;
      seen.add(m.id);
      list.push({ messageId: m.id, createdAt: m.createdAt, usage: m.usage, modelId: m.modelId });
    }
    return list;
  }, [messages]);
  // 变更检测键（照桌面 MessageList 的 turnCostVersion 口径）：只有回合统计快照
  // 真的变了才重发 RPC；messages 数组换新引用但内容等价时版本串不变。
  const version = useMemo(() => JSON.stringify(requests), [requests]);

  const [state, setState] = useState<TurnCostState | null>(null);

  useEffect(() => {
    let alive = true;
    if (!sessionId || requests.length === 0) {
      setState(null);
      return () => {
        alive = false;
      };
    }
    void client
      .call<RemoteTurnUsageCost[]>(
        'session.turnUsageCosts',
        { sessionId, messageIds: requests.map((r) => r.messageId) },
        15_000,
      )
      .then((list) => {
        if (!alive) return;
        const next: Record<string, RemoteTurnUsageCost> = {};
        for (const item of list) next[item.messageId] = item;
        setState({ sessionId, costs: next });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, version]);

  // 会话不匹配（切换中 / 失败 / 无 turn_end）退回稳定空对象；
  // 同一会话内 RPC 失败则保持上一次成功值（不把费用闪没）。
  return state && state.sessionId === sessionId ? state.costs : EMPTY;
}
