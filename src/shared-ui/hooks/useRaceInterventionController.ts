/**
 * useRaceInterventionController — 赛马运行中人工介入坞的双端无头状态机（R7-P 纯净，零平台依赖）。
 *
 * 统一桌面 `RaceLane` + `RaceInterventionDock` 与移动端 `RaceLaneSheet` + `RaceInterventionDock` 的：
 *  - 可选投递模式 `options`（`steerNative ? ['steer', 'after_turn', 'interrupt'] : ['after_turn', 'interrupt']`）
 *  - `steerNative` 变更时的模式自动裁剪（`steer` → `after_turn`；保留双端均合法的 `after_turn` / `interrupt`）
 *  - 展开态管理（受控 / 非受控双模式，`steerable = false` 时自动收起）
 *  - 草稿文本 `text`、退回指令再编辑锚点 `replacingSteerId` 与附件摘要 `attachmentSummary`
 *  - 提交准入 `canSubmit` 与跨 `resetKey` / 卸载代际守卫的 `sending` / `submit`
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clampRaceInterventionMode,
  defaultRaceInterventionMode,
  raceInterventionModes,
  type RaceInterventionMode,
  type RacePendingSteer,
} from '@shared/race';

export interface RaceInterventionAttachmentSummary {
  /** 已选图片数量。 */
  readonly imageCount?: number;
  /** 已选文档数量。 */
  readonly docCount?: number;
  /** 再编辑已退回指令时保留的原附件数量（尚未添新附件时生效）。 */
  readonly keptCount?: number;
  /** 是否有附件仍在编码/落盘处理中（为 true 时禁止提交）。 */
  readonly processing?: boolean;
}

export interface ResolvedRaceInterventionAttachmentSummary {
  readonly imageCount: number;
  readonly docCount: number;
  readonly keptCount: number;
  /** 有效附件总数：有新添图片/文档时为 `imageCount + docCount`，否则回落 `keptCount`。 */
  readonly totalCount: number;
  readonly hasAttachments: boolean;
  readonly hasKeptAttachments: boolean;
  readonly processing: boolean;
}

export interface RaceInterventionSubmitPayload {
  readonly text: string;
  readonly mode: RaceInterventionMode;
  readonly isInterrupt: boolean;
  readonly replaceSteerId?: string;
  readonly attachmentCount: number;
}

export type RaceInterventionEditableItem = Pick<
  RacePendingSteer,
  'id' | 'text' | 'mode' | 'attachmentCount'
>;

export interface UseRaceInterventionControllerOptions {
  /** 当前角色引擎/会话是否支持原生回合内 steer。 */
  readonly steerNative?: boolean;
  /** 当前角色是否允许介入（false 时强制收起且 `canSubmit === false`）。 */
  readonly steerable?: boolean;
  /** 受控展开态（缺省则由 Hook 内部管理）。 */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** 目标上下文键（如 `raceId:role:sessionId`）；变更时重置草稿、模式与发送代际。 */
  readonly resetKey?: string | number | boolean | null;
  /** 当前草稿附件摘要。 */
  readonly attachments?: RaceInterventionAttachmentSummary;
  /** 外部忙碌态（与内部 `sending` 取或后禁用提交）。 */
  readonly busy?: boolean;
  /** 提交成功后是否自动收起介入坞（默认 true）。 */
  readonly closeOnSuccess?: boolean;
  /** 提交回调；返回 `false` 表示投递失败或被拦下，保留草稿不清空。 */
  readonly onSubmit?: (
    payload: RaceInterventionSubmitPayload,
  ) => boolean | void | Promise<boolean | void>;
}

export interface UseRaceInterventionControllerResult {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly toggleOpen: () => void;
  readonly options: readonly RaceInterventionMode[];
  readonly mode: RaceInterventionMode;
  readonly setMode: (mode: RaceInterventionMode) => void;
  readonly isInterrupt: boolean;
  readonly text: string;
  readonly setText: (text: string) => void;
  readonly replacingSteerId: string | null;
  readonly setReplacingSteerId: (id: string | null) => void;
  readonly attachmentSummary: ResolvedRaceInterventionAttachmentSummary;
  readonly sending: boolean;
  readonly canSubmit: boolean;
  readonly submit: () => Promise<boolean>;
  readonly beginEdit: (item: RaceInterventionEditableItem) => void;
  readonly clearDraft: () => void;
  readonly reset: () => void;
}

export function useRaceInterventionController({
  steerNative = true,
  steerable = true,
  open: controlledOpen,
  onOpenChange,
  resetKey,
  attachments,
  busy = false,
  closeOnSuccess = true,
  onSubmit,
}: UseRaceInterventionControllerOptions): UseRaceInterventionControllerResult {
  const isControlled = controlledOpen !== undefined;
  const [innerOpen, setInnerOpen] = useState(false);
  const [modeState, setModeState] = useState<RaceInterventionMode>(() =>
    defaultRaceInterventionMode(steerNative),
  );
  const [text, setText] = useState('');
  const [replacingSteerIdState, setReplacingSteerIdState] = useState<string | null>(null);
  const [editKeptCount, setEditKeptCount] = useState(0);
  const [innerSending, setInnerSending] = useState(false);

  const mountedRef = useRef(true);
  const genRef = useRef(0);
  const sendingRef = useRef(false);
  const prevResetKeyRef = useRef(resetKey);
  const steerNativeRef = useRef(steerNative);
  steerNativeRef.current = steerNative;
  const steerableRef = useRef(steerable);
  steerableRef.current = steerable;
  const isControlledRef = useRef(isControlled);
  isControlledRef.current = isControlled;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const closeOnSuccessRef = useRef(closeOnSuccess);
  closeOnSuccessRef.current = closeOnSuccess;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;

  const options = useMemo(() => raceInterventionModes(steerNative), [steerNative]);
  const mode = clampRaceInterventionMode(modeState, steerNative);
  const isInterrupt = mode === 'interrupt';

  useEffect(() => {
    if (modeState !== mode) {
      setModeState(mode);
    }
  }, [mode, modeState]);

  const attachmentSummary = useMemo<ResolvedRaceInterventionAttachmentSummary>(() => {
    const imageCount = Math.max(0, attachments?.imageCount ?? 0);
    const docCount = Math.max(0, attachments?.docCount ?? 0);
    const rawKept = Math.max(0, attachments?.keptCount ?? editKeptCount);
    const hasKeptAttachments = rawKept > 0 && imageCount === 0 && docCount === 0;
    const keptCount = hasKeptAttachments ? rawKept : 0;
    const totalCount = imageCount + docCount > 0 ? imageCount + docCount : keptCount;
    const hasAttachments = totalCount > 0;
    const processing = Boolean(attachments?.processing);
    return {
      imageCount,
      docCount,
      keptCount,
      totalCount,
      hasAttachments,
      hasKeptAttachments,
      processing,
    };
  }, [
    attachments?.imageCount,
    attachments?.docCount,
    attachments?.keptCount,
    attachments?.processing,
    editKeptCount,
  ]);

  const sending = innerSending || busy;
  const open = steerable && (isControlled ? controlledOpen : innerOpen);
  const canSubmit =
    steerable &&
    !sending &&
    !attachmentSummary.processing &&
    (text.trim().length > 0 || attachmentSummary.hasAttachments);

  const stateRef = useRef({
    text,
    mode,
    replacingSteerId: replacingSteerIdState,
    attachmentCount: attachmentSummary.totalCount,
    canSubmit,
    open,
  });
  stateRef.current = {
    text,
    mode,
    replacingSteerId: replacingSteerIdState,
    attachmentCount: attachmentSummary.totalCount,
    canSubmit,
    open,
  };

  const setOpen = useCallback((next: boolean): void => {
    if (next && !steerableRef.current) return;
    if (isControlledRef.current) {
      onOpenChangeRef.current?.(next);
    } else {
      setInnerOpen(next);
    }
  }, []);

  const toggleOpen = useCallback((): void => {
    setOpen(!stateRef.current.open);
  }, [setOpen]);

  const setMode = useCallback((next: RaceInterventionMode): void => {
    setModeState(clampRaceInterventionMode(next, steerNativeRef.current));
  }, []);

  const setReplacingSteerId = useCallback((id: string | null): void => {
    setReplacingSteerIdState(id);
    if (id === null) setEditKeptCount(0);
  }, []);

  const clearDraft = useCallback((): void => {
    setText('');
    setReplacingSteerIdState(null);
    setEditKeptCount(0);
  }, []);

  const reset = useCallback((): void => {
    genRef.current += 1;
    sendingRef.current = false;
    setInnerSending(false);
    setText('');
    setReplacingSteerIdState(null);
    setEditKeptCount(0);
    setModeState(defaultRaceInterventionMode(steerNativeRef.current));
    if (isControlledRef.current) {
      onOpenChangeRef.current?.(false);
    } else {
      setInnerOpen(false);
    }
  }, []);

  const beginEdit = useCallback(
    (item: RaceInterventionEditableItem): void => {
      if (!steerableRef.current) return;
      setText(item.text);
      setReplacingSteerIdState(item.id);
      setEditKeptCount(Math.max(0, item.attachmentCount ?? 0));
      setModeState(clampRaceInterventionMode(item.mode, steerNativeRef.current));
      setOpen(true);
    },
    [setOpen],
  );

  const submit = useCallback(async (): Promise<boolean> => {
    const snap = stateRef.current;
    if (!snap.canSubmit || sendingRef.current) return false;
    const gen = genRef.current;
    sendingRef.current = true;
    setInnerSending(true);
    try {
      const result = await onSubmitRef.current?.({
        text: snap.text.trim(),
        mode: snap.mode,
        isInterrupt: snap.mode === 'interrupt',
        ...(snap.replacingSteerId ? { replaceSteerId: snap.replacingSteerId } : {}),
        attachmentCount: snap.attachmentCount,
      });
      if (!mountedRef.current || genRef.current !== gen) return false;
      if (result === false) return false;
      setText('');
      setReplacingSteerIdState(null);
      setEditKeptCount(0);
      if (closeOnSuccessRef.current) {
        if (isControlledRef.current) {
          onOpenChangeRef.current?.(false);
        } else {
          setInnerOpen(false);
        }
      }
      return true;
    } finally {
      if (genRef.current === gen) {
        sendingRef.current = false;
        if (mountedRef.current) {
          setInnerSending(false);
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!steerable) {
      if (isControlledRef.current) {
        onOpenChangeRef.current?.(false);
      } else {
        setInnerOpen(false);
      }
    }
  }, [steerable]);

  useEffect(() => {
    if (Object.is(prevResetKeyRef.current, resetKey)) return;
    prevResetKeyRef.current = resetKey;
    reset();
  }, [reset, resetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
      sendingRef.current = false;
    };
  }, []);

  return {
    open,
    setOpen,
    toggleOpen,
    options,
    mode,
    setMode,
    isInterrupt,
    text,
    setText,
    replacingSteerId: replacingSteerIdState,
    setReplacingSteerId,
    attachmentSummary,
    sending,
    canSubmit,
    submit,
    beginEdit,
    clearDraft,
    reset,
  };
}
