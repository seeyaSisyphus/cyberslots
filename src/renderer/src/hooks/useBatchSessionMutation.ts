/**
 * useBatchSessionMutation — 桌面端单飞批量会话变更执行器。
 *
 * 统一 `ArchivedView`（清空全部 / 按天清理 / 批量删除 / 清空本组 / 单行删除 / 批量还原）
 * 与 `SidebarGroups`（工作区 / 项目组批量归档）的：
 *  - 单飞互斥锁（同一时刻仅允许一个流在跑）
 *  - 实时进度跟踪（`activeFlow: { kind, key, current, total }`）
 *  - 协作式两项间隙中止（`requestAbort` / `abortPending`）
 *  - 逐条结果归类统计（`succeeded` / `skipped` / `failed` / `kept` / `aborted`）与单项异常不阻断
 */

import { useCallback, useRef, useState } from 'react';

export type BatchItemDisposition = 'succeeded' | 'skipped' | 'failed';

export interface BatchFlowState<TFlowKind extends string = string> {
  readonly kind: TFlowKind;
  readonly key?: string;
  readonly current: number;
  readonly total: number;
}

export interface BatchMutationOutcome<TFlowKind extends string = string> {
  readonly kind: TFlowKind;
  readonly succeeded: number;
  readonly skipped: number;
  readonly failed: number;
  readonly kept: number;
  readonly aborted: boolean;
}

export interface RunBatchMutationOptions<TItem, TFlowKind extends string = string> {
  readonly kind: TFlowKind;
  readonly key?: string;
  readonly items: readonly TItem[];
  /** 前置跳过数量（如启动前已被互斥过滤剔除的条目），计入最终 `skipped`。 */
  readonly preSkipped?: number;
  /** `items` 为空时是否仍返回汇总结果（默认 `false`，直接返回 `null`）。 */
  readonly allowEmpty?: boolean;
  /** 执行单条变更；返回 `'skipped'` 表示实时复查不再满足条件，抛错计入 `'failed'`。 */
  readonly executeItem: (item: TItem) => Promise<BatchItemDisposition | void>;
  /** 单条抛错时的可选日志/观测回调（不会阻断后续条目）。 */
  readonly onError?: (item: TItem, err: unknown) => void;
}

export function useBatchSessionMutation<TFlowKind extends string = string>() {
  const runningRef = useRef(false);
  const abortRef = useRef(false);
  const [activeFlow, setActiveFlow] = useState<BatchFlowState<TFlowKind> | null>(null);
  const [abortPending, setAbortPending] = useState(false);

  const run = useCallback(
    async <TItem,>({
      kind,
      key,
      items,
      preSkipped = 0,
      allowEmpty = false,
      executeItem,
      onError,
    }: RunBatchMutationOptions<TItem, TFlowKind>): Promise<BatchMutationOutcome<TFlowKind> | null> => {
      if (runningRef.current) return null;
      if (items.length === 0 && !allowEmpty) return null;

      runningRef.current = true;
      abortRef.current = false;
      setAbortPending(false);
      setActiveFlow({ kind, key, current: 0, total: items.length });

      let succeeded = 0;
      let skipped = preSkipped;
      let failed = 0;
      let processed = 0;
      let aborted = false;

      try {
        for (const item of items) {
          if (abortRef.current) {
            aborted = true;
            break;
          }
          try {
            const disposition = await executeItem(item);
            if (disposition === 'skipped') skipped += 1;
            else if (disposition === 'failed') failed += 1;
            else succeeded += 1;
          } catch (err) {
            failed += 1;
            onError?.(item, err);
          }
          processed += 1;
          setActiveFlow({ kind, key, current: processed, total: items.length });
        }
        aborted = aborted || abortRef.current;
        return {
          kind,
          succeeded,
          skipped,
          failed,
          kept: items.length - succeeded,
          aborted,
        };
      } finally {
        runningRef.current = false;
        abortRef.current = false;
        setAbortPending(false);
        setActiveFlow(null);
      }
    },
    [],
  );

  const requestAbort = useCallback((): void => {
    if (!runningRef.current) return;
    abortRef.current = true;
    setAbortPending(true);
  }, []);

  return {
    busy: activeFlow !== null,
    activeFlow,
    abortPending,
    run,
    requestAbort,
  };
}
