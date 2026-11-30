import type { SteerPendingView } from '../ir';
import { errorMessage } from './kapCommon';

export type KapSteerApiCall = (method: string, path: string, body?: unknown) => Promise<unknown>;

/**
 * Kimi KAP 引导取消与退回账本（P0-5）：
 *  - 独立于 `cancelRequested`（后者仅在 prompt id 未返回空窗期置位），用单调 `cancelSeq`
 *    与有界 `cancelledTurns` 追踪「用户点停止」与在途 `steer()` RPC / 退化 `turn.ended` 的竞态；
 *  - `abortPendingSteersOnCancel` 在中止主 prompt 前并行 best-effort 撤回全部在途 steer prompt
 *    （无 pending steer 时零额外请求，不阻塞停止链路）。
 */
export class KapSteerCancelState {
  private cancelSeq = 0;
  private readonly cancelledTurns = new Set<number>();

  currentSeq(): number {
    return this.cancelSeq;
  }

  noteCancel(localTurn: number | undefined): void {
    this.cancelSeq += 1;
    this.recordCancelledTurn(localTurn);
  }

  recordCancelledTurn(localTurn: number | undefined): void {
    if (localTurn === undefined || localTurn <= 0) return;
    this.cancelledTurns.add(localTurn);
    while (this.cancelledTurns.size > 32) {
      const oldest = this.cancelledTurns.values().next().value as number | undefined;
      if (oldest === undefined) break;
      this.cancelledTurns.delete(oldest);
    }
  }

  isTurnCancelled(localTurn: number): boolean {
    return this.cancelledTurns.has(localTurn);
  }

  wasCancelledSince(seqBefore: number, localTurn: number): boolean {
    return this.cancelSeq !== seqBefore || this.cancelledTurns.has(localTurn);
  }

  clearTurn(localTurn: number): void {
    this.cancelledTurns.delete(localTurn);
  }

  clearAll(): void {
    this.cancelledTurns.clear();
  }

  /** 判断回合收尾时是否强制取消全部未消费 steer，或按回合筛选取消。 */
  resolveTurnEndCancelMode(
    localTurn: number,
    stopReason: string,
    cancelRequested: boolean,
  ): 'none' | 'all' | 'turn-only' {
    const forcedCancel = this.cancelledTurns.delete(localTurn) || cancelRequested;
    if (!forcedCancel && (stopReason === 'end_turn' || stopReason === 'background')) return 'none';
    return forcedCancel ? 'all' : 'turn-only';
  }
}

export function collectKapPendingSteerPromptIds(
  pendingViews: readonly SteerPendingView[],
  userSteerPromptIds: ReadonlySet<string>,
  excludePromptId?: string,
): string[] {
  const ids = new Set<string>();
  for (const pending of pendingViews) {
    if (pending.externalKey && pending.externalKey !== excludePromptId) {
      ids.add(pending.externalKey);
    }
  }
  for (const pid of userSteerPromptIds) {
    if (pid && pid !== excludePromptId) ids.add(pid);
  }
  return [...ids];
}

export async function abortKapSteerPromptBestEffort(params: {
  sessionId: string;
  promptId: string;
  api: KapSteerApiCall;
  onError: (promptId: string, detail: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const { sessionId, promptId, api, onError, timeoutMs = 2_000 } = params;
  if (!sessionId || !promptId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      api('POST', `/sessions/${sessionId}/prompts/${promptId}:abort`, {}).catch((err) => {
        onError(promptId, errorMessage(err));
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function abortKapPendingSteersOnCancel(params: {
  sessionId: string;
  pendingViews: readonly SteerPendingView[];
  userSteerPromptIds: ReadonlySet<string>;
  excludePromptId?: string;
  api: KapSteerApiCall;
  onError: (promptId: string, detail: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  if (!params.sessionId) return;
  const promptIds = collectKapPendingSteerPromptIds(
    params.pendingViews,
    params.userSteerPromptIds,
    params.excludePromptId,
  );
  if (promptIds.length === 0) return;
  await Promise.all(
    promptIds.map((promptId) =>
      abortKapSteerPromptBestEffort({
        sessionId: params.sessionId,
        promptId,
        api: params.api,
        onError: params.onError,
        timeoutMs: params.timeoutMs,
      }),
    ),
  );
}
