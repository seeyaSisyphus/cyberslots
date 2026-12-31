/**
 * useDocumentDrafts — 主对话 / 长文放大框的非图片附件草稿接线（P2）。
 *
 * 为什么单独成 hook：`SessionPage.tsx` 已远超通用体量预算（契约 452 祖父基线），
 * 新增的「草稿状态 / 选择器唤起 / 读取 / 发送前判据」一律不得堆在页面里。本 hook
 * 把状态与行为收口，页面只保留 `docs` 与几个回调的接线。
 *
 * 判据唯一真源仍是 `@shared/mobileAttachmentPolicy`（经 `services/attachments`
 * 转发）：本文件不写任何额度常量，也不自己读文件。
 */

import { useCallback, useRef, type RefObject } from 'react';

import { imageLimitForEngine } from '@shared/mobileImagePolicy';
import { appendDraftText } from '@shared/text';
import type { RaceArtifactSelection } from '@shared/types';
import type { RemoteUserAttachment } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import type { DraftDocument, DraftFileRef, LocalImage } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { translate } from '../i18n';
import {
  addDocumentFiles,
  appendUniqueDraftItems,
  documentDraftIssue,
  documentIssueText,
  draftDocumentsFromPayload,
  triggerDocumentPicker,
  type SetDocuments,
} from '../services/attachments';
import { haptics } from '../services/haptics';

/** 空数组常量：避免每次 selector 返回新 `[]` 触发无意义重渲染。 */
const EMPTY_DOCS: DraftDocument[] = [];

/**
 * 输入草稿的清空 / 失败恢复动作（主对话发送状态机共用）。
 *
 * 为什么收在这里：一次发送的「清空」与「失败恢复」都要同时处理正文、图片、
 * 文件引用、文档四类草稿；原先每个失败分支各写四行 setter，既容易漏掉新加的
 * 文档通道，也把 SessionPage 的语句数一路抬高（契约 452）。四类草稿的写入口
 * 只在这里出现一次，调用点只表达意图。
 */
export interface DraftInputActions {
  /** 清空全部输入草稿（发送成功 / 已入队 / 已入本机队列）。 */
  clear: () => void;
  /** 失败恢复：正文 + 图片 + 文件引用 + 文档（文档由 base64 反算 size） + 赛马产物选区。 */
  restore: (
    text: string,
    images: LocalImage[],
    files: DraftFileRef[],
    docs: RemoteUserAttachment[],
    selections?: RaceArtifactSelection[],
  ) => void;
}

export function useDraftInputActions(
  sessionId: string,
  setInput: (text: string) => void,
  setImages: (images: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => void,
  setDraftFiles: (sessionId: string, files: DraftFileRef[] | ((prev: DraftFileRef[]) => DraftFileRef[])) => void,
  setDocs: SetDocuments,
  setDraftSelections?: (sessionId: string, selections: RaceArtifactSelection[]) => void,
): DraftInputActions {
  return {
    clear: () => {
      setInput('');
      setImages([]);
      setDraftFiles(sessionId, []);
      setDocs([]);
      setDraftSelections?.(sessionId, []);
    },
    restore: (text, images, files, docs, selections) => {
      setInput(text);
      setImages(images);
      setDraftFiles(sessionId, files);
      setDocs(draftDocumentsFromPayload(docs));
      setDraftSelections?.(sessionId, selections ?? []);
    },
  };
}

/**
 * 队列项「编辑回填」的文档部分：本机内存有载荷就完整回填；只有张数（桌面来源）
 * 时如实提示「部分附件保留在桌面队列中，仅回填了正文」，不假装完整。
 */
export function restoreQueuedDocuments(
  docs: RemoteUserAttachment[] | undefined,
  count: number | undefined,
  setDocs: SetDocuments,
  toast: (msg: string) => void,
): void {
  if (docs?.length) {
    const restored = draftDocumentsFromPayload(docs);
    setDocs((current) =>
      appendUniqueDraftItems(current, restored, (item) => `${item.name}\0${item.mime}\0${item.dataBase64}`),
    );
    return;
  }
  if (count) toast(translate('documentsQueuedOnDesktop'));
}

/**
 * session.undo 回包超时基线：响应体含手机上传文档的完整 base64（单条合计可达
 * 10MiB，JSON 后约 13.4MB）。30s 在 ~1Mbps 链路上对 ≥2.7MiB 文档必然超时；
 * 与 steerQueued / skill.proposalSave 等重操作同档 120s。
 */
export const UNDO_TIMEOUT_MS = 120_000;

/** 每份文档在基线之上的追加预算（10MiB base64 ≈ 13.4MB JSON ≈ 1Mbps 下 107s）。 */
const UNDO_TIMEOUT_PER_DOCUMENT_MS = 90_000;
/** 硬上限：再慢的链路也不让「回退」无限挂在界面上（用户随时可关确认框）。 */
const UNDO_TIMEOUT_MAX_MS = 600_000;

/**
 * 回退回包超时（按被回退消息携带的文档张数放大）。
 *
 * 为什么不能只用一个固定值：`session.undo` 的响应体里，图片是 data URL、文档是
 * **完整 base64**，体积随附件线性增长；固定 120s 对「3 份 PDF」这类完全合法的
 * 提问仍会超时。而超时的代价很硬 —— 服务端已截断消息并推 invalidate，手机端
 * 却拿不到正文/文档，只能走 `stopLossOnUndoTimeout` 的止损（正文按预览回填、
 * 文档无法恢复）。
 *
 * 张数来自消息投影的 `documentCount`（不读 base64，主机不向手机端下发附件本体）。
 * 无文档时恒等于基线，行为与旧版完全一致。
 */
export function makeUndoTimeoutMs(documentCount = 0): number {
  const docs = Number.isFinite(documentCount) ? Math.max(0, Math.floor(documentCount)) : 0;
  return Math.min(UNDO_TIMEOUT_MAX_MS, UNDO_TIMEOUT_MS + docs * UNDO_TIMEOUT_PER_DOCUMENT_MS);
}

/**
 * RPC 超时判据：`RpcClient.call` 的定时器统一 reject `RpcError(-32000, 'timeout')`。
 * 与「未连接」的 -32000 区分开（后者请求根本没发出，不能按回包超时处理）。
 */
export function isRpcTimeoutError(err: unknown): boolean {
  return err instanceof RpcError && err.code === -32000 && err.message === 'timeout';
}

/** 回填正文后把光标落到末尾（回退成功/超时止损共用；50ms 等 React 提交后聚焦）。 */
export function focusInputAtEnd(inputRef: RefObject<HTMLTextAreaElement>, length: number): void {
  setTimeout(() => {
    const textarea = inputRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(length, length);
  }, 50);
}

/**
 * 回退回包超时止损（契约 452：逻辑不堆进 SessionPage）。
 *
 * session.undo 的响应体含手机上传文档的完整 base64（单条合计可达 10MiB，JSON 后
 * 约 13.4MB）。服务端在响应前已截断消息并 push `session.invalidate`；若回包在
 * 慢链路上超时，手机端拿不到正文/文档，随后的 invalidate 对账还会把本地残留消息
 * 刷掉，用户已输入的内容凭空消失。此时按确认框里的预览正文回填输入框并关闭确认框
 * （再次 undo 必然 4000 not found），文档附件无法恢复，由 toast 如实告知需重新选择。
 *
 * 返回 true = 已按超时处理（调用方不再走失败 toast/rethrow）。
 */
export function stopLossOnUndoTimeout(options: {
  err: unknown;
  promptText: string | undefined;
  setInput: (text: string) => void;
  getInput?: () => string;
  inputRef: RefObject<HTMLTextAreaElement>;
  close: () => void;
  toast: (msg: string) => void;
}): boolean {
  if (!isRpcTimeoutError(options.err)) return false;
  const text = options.promptText ?? '';
  if (text) {
    const current = options.getInput?.() ?? options.inputRef.current?.value ?? '';
    const next = appendDraftText(current, text);
    options.setInput(next);
    focusInputAtEnd(options.inputRef, next.length);
  }
  options.close();
  options.toast(translate('undoTimeoutRestored'));
  return true;
}

export interface DocumentDraftsApi {
  /** 当前会话的文档草稿（纯内存，切会话不丢）。 */
  docs: DraftDocument[];
  /** 直接替换/函数式更新草稿（失败恢复、撤销回填用）。 */
  setDocs: SetDocuments;
  /** 隐藏文件 input 的 ref（选择器派发锚点）。 */
  docInputRef: RefObject<HTMLInputElement>;
  /** 唤起系统文件选择器（click 单一通道；`onAfterTrigger` 在派发后 30ms 执行）。 */
  pickDocuments: (onAfterTrigger?: () => void) => void;
  /** 文件选择结果入草稿（类型/张数/体积拦截 + 顺序读取）。 */
  addFiles: (files: FileList | File[] | null) => void;
  /** 移除单个文档草稿（触觉反馈与出列同源）。 */
  removeDocument: (key: string) => void;
  /** 发送前判据：有阻碍时 toast 并返回 false（草稿保留，绝不静默丢弃）。 */
  ensureDocsSendable: () => boolean;
}

export function useDocumentDrafts(
  sessionId: string,
  toast: (msg: string) => void,
  engine?: string,
): DocumentDraftsApi {
  const docs = useRemoteStore((s) => s.draftDocs[sessionId] ?? EMPTY_DOCS);
  const docInputRef = useRef<HTMLInputElement>(null);

  // 一律经 store 动作写入（与主输入框草稿同源）；`setDraftDocs` 内部按最新值
  // 解析函数式更新，避免闭包里的过期草稿覆盖刚加入的另一份文件。
  const setDocs = useCallback<SetDocuments>(
    (update) => {
      useRemoteStore.getState().setDraftDocs(sessionId, update);
    },
    [sessionId],
  );

  const pickDocuments = useCallback((onAfterTrigger?: () => void) => {
    triggerDocumentPicker(docInputRef.current, onAfterTrigger);
  }, []);

  const addFiles = useCallback(
    (files: FileList | File[] | null) => {
      // 读取当前草稿而不是渲染闭包：连续两次选择时第二次必须看到第一次的结果。
      const state = useRemoteStore.getState();
      const current = state.draftDocs[sessionId] ?? [];
      const currentImages = state.draftImages[sessionId] ?? [];
      const resolvedEngine =
        engine ??
        state.sessions.find((s) => s.id === sessionId)?.engine ??
        state.archivedSessions.find((s) => s.id === sessionId)?.engine;
      addDocumentFiles(files, current, setDocs, toast, {
        imageTarget: {
          images: currentImages,
          setImages: (update) => useRemoteStore.getState().setDraftImages(sessionId, update),
          limit: imageLimitForEngine(resolvedEngine),
        },
      });
    },
    [sessionId, setDocs, toast, engine],
  );

  const removeDocument = useCallback(
    (key: string) => {
      haptics.impact('light');
      setDocs((list) => list.filter((doc) => doc.key !== key));
    },
    [setDocs],
  );

  const ensureDocsSendable = useCallback((): boolean => {
    // 与发送载荷同源：直接读 store 当前草稿（排队期间可能刚被撤销回填改写）。
    const issue = documentDraftIssue(useRemoteStore.getState().draftDocs[sessionId] ?? []);
    if (!issue) return true;
    toast(documentIssueText(issue));
    return false;
  }, [sessionId, toast]);

  return { docs, setDocs, docInputRef, pickDocuments, addFiles, removeDocument, ensureDocsSendable };
}
