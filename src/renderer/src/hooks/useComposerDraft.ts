/**
 * useComposerDraft — 桌面输入框草稿层（Composer / SideChatPanel 共用）：
 * 按会话初始化未发送文本与附件、卸载写回 store、恢复附件路径并异步回填图片预览。
 * 行内文件胶囊 / 选区 segments 是 Composer 独有通道，仍由调用方处理。
 */

import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';

import type { ChipDraftSnapshot } from '../chipMarkers';
import { IMAGE_RE } from '../components/attachments';
import { useChatStore, type DraftAttachment } from '../store/chatStore';

/** Composer 的有序草稿快照（与 `chatStore.draftSegments` 同型）。 */
export type DraftSegments = ChipDraftSnapshot;

export interface UseComposerDraftOptions {
  /** true = 只接受图片附件（SideChatPanel）；缺省 false。 */
  imagesOnly?: boolean;
  /**
   * 卸载时额外写 draftSegments 快照（Composer 的有序胶囊草稿）。
   * 返回 undefined = 本次不写；返回快照 = 按 Composer 原 flushDraft 语义写。
   */
  getDraftSegments?: () => DraftSegments | undefined;
  /**
   * 挂载时对缺预览的初始附件读盘回填（SideChatPanel 既有行为）。
   * 缺省 false：Composer 原本不在挂载时读盘，保持行为不变。
   */
  restoreInitialPreviews?: boolean;
}

export interface ComposerDraftState {
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  attachments: DraftAttachment[];
  setAttachments: Dispatch<SetStateAction<DraftAttachment[]>>;
  textRef: MutableRefObject<string>;
  attachmentsRef: MutableRefObject<DraftAttachment[]>;
  /** 只做附件去重 + 图片预览回填；不插文件胶囊（调用方按需处理）。 */
  restoreAttachmentPaths(paths: string[]): void;
  /** 图片路径读盘回填预览；读盘失败登记 previewFailed。 */
  loadImagePreview(path: string): void;
  /** 立即把当前草稿写回 store（切引擎前与卸载共用）。 */
  flushDraft(): void;
}

export function useComposerDraft(
  sessionId: string,
  options?: UseComposerDraftOptions,
): ComposerDraftState {
  const imagesOnly = options?.imagesOnly ?? false;
  // 初值取会话草稿 — 切会话时 ChatView 按 key 整树重建，本地 state 会丢；
  // 未发送文本 + 附件靠 store 按会话保留（卸载时写回，见下方 flushDraft）。
  const [text, setText] = useState(() => useChatStore.getState().drafts[sessionId] ?? '');
  const [attachments, setAttachments] = useState<DraftAttachment[]>(() => {
    const stored = useChatStore.getState().draftAttachments?.[sessionId] ?? [];
    return imagesOnly ? stored.filter((a) => a.isImage) : stored;
  });
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  // options 每渲染重建（调用方常传内联对象/闭包），用 ref 读最新值；
  // 卸载 effect 只按 sessionId 重挂，避免快照回调被旧闭包钉死。
  const optionsRef = useRef(options);
  optionsRef.current = options;
  /** 同一实例被复用到另一个会话时用于「先存旧会话、再载新会话」。 */
  const prevSessionRef = useRef(sessionId);

  /** 图片路径读盘回填预览：读盘失败登记 previewFailed（缩略图显「不可用」而非永久占位）。 */
  const loadImagePreview = (path: string): void => {
    window.cyberslots
      .attachmentDataUrl(path)
      .then((dataUrl) => {
        setAttachments((prev) =>
          prev.map((x) => {
            if (x.path !== path || x.preview) return x;
            return dataUrl ? { ...x, preview: dataUrl, previewFailed: false } : { ...x, previewFailed: true };
          }),
        );
      })
      .catch(() => {
        setAttachments((prev) => prev.map((x) => (x.path === path && !x.preview ? { ...x, previewFailed: true } : x)));
      });
  };

  /** 回填路径列表：按 path 去重进附件行，图片异步回填预览；不插文件胶囊。 */
  const restoreAttachmentPaths = (paths: string[]): void => {
    const accepted = imagesOnly ? paths.filter((p) => IMAGE_RE.test(p)) : paths;
    if (!accepted.length) return;
    setAttachments((prev) => {
      const known = new Set(prev.map((a) => a.path));
      const fresh = accepted
        .filter((p) => !known.has(p))
        .map((p) => ({
          path: p,
          name: p.split(/[\\/]/).pop() ?? p,
          isImage: IMAGE_RE.test(p),
        }));
      return fresh.length ? [...prev, ...fresh] : prev;
    });
    // 异步加载图片预览：回退/队列回填时只有磁盘路径，需读盘转 data URL
    // 才能让缩略图显示实际内容（否则 ImageThumb 退化为空白图标占位）。
    for (const p of accepted) {
      if (IMAGE_RE.test(p)) loadImagePreview(p);
    }
  };

  /** 把未发送内容存为会话草稿（纯内存，重启不保留）：卸载清理与切引擎前共用。
   *  DOM 已在卸载 layout 阶段 detach，只能使用输入期间同步缓存的快照。 */
  const flushDraft = (): void => {
    // 会话已删除时不再回写，避免卸载清理把刚清掉的草稿/附件复活（同原实现）。
    if (!useChatStore.getState().sessions.some((m) => m.id === sessionId)) return;
    const snapshot = optionsRef.current?.getDraftSegments?.();
    const plain = snapshot?.text ?? textRef.current;
    const files = snapshot?.segments.flatMap((s) => s.type === 'file'
      ? [{ name: s.name, path: s.path, dir: s.dir, isImage: false }] : []);
    useChatStore.setState((s) => ({
      drafts: { ...s.drafts, [sessionId]: plain },
      draftAttachments: { ...s.draftAttachments, [sessionId]: files
        ? [...attachmentsRef.current.filter((a) => a.isImage), ...files] : attachmentsRef.current },
      draftSegments: snapshot
        ? { ...s.draftSegments, [sessionId]: snapshot.segments.length ? snapshot : undefined }
        : s.draftSegments,
    }));
  };
  useEffect(() => () => flushDraft(), [sessionId]);

  // SideChatPanel 既有行为：恢复的图片草稿缺预览时（object URL 已失效）读盘转
  // data URL 回填，否则 ImageThumb 退化为空白图标占位。Composer 原本不做，故按需开启。
  const restoredPreviews = useRef(false);
  // 同一实例被复用到另一个会话（SideChat 多分支 Tab 直接切换时 RightDock 复用组件）：
  // 必须先把旧会话草稿按旧 id 写回 store，再加载新会话草稿并重置预览回填门闩；
  // 否则 A 分支的未发送文字/图片会留在 B 分支输入框，离开 B 时还会覆盖 drafts[B]。
  useEffect(() => {
    const prev = prevSessionRef.current;
    if (prev === sessionId) return;
    prevSessionRef.current = sessionId;
    const state = useChatStore.getState();
    if (state.sessions.some((m) => m.id === prev)) {
      useChatStore.setState((s) => ({
        drafts: { ...s.drafts, [prev]: textRef.current },
        draftAttachments: { ...s.draftAttachments, [prev]: attachmentsRef.current },
      }));
    }
    const stored = useChatStore.getState().draftAttachments?.[sessionId] ?? [];
    const nextAttachments = imagesOnly ? stored.filter((a) => a.isImage) : stored;
    setText(useChatStore.getState().drafts[sessionId] ?? '');
    setAttachments(nextAttachments);
    restoredPreviews.current = false;
    // 无 key 的实例复用路径也要为新会话补图片预览回填（有 key 时组件重建走下面的
    // 首次挂载 effect；这里覆盖无 key 的 Hook 自身契约）。
    if (optionsRef.current?.restoreInitialPreviews) {
      for (const a of nextAttachments) {
        if (!a.preview) loadImagePreview(a.path);
      }
      restoredPreviews.current = true;
    }
  }, [sessionId, imagesOnly]);
  useEffect(() => {
    if (!optionsRef.current?.restoreInitialPreviews) return;
    if (restoredPreviews.current) return;
    restoredPreviews.current = true;
    for (const a of attachmentsRef.current) {
      if (a.preview) continue;
      loadImagePreview(a.path);
    }
  }, []);

  return {
    text,
    setText,
    attachments,
    setAttachments,
    textRef,
    attachmentsRef,
    restoreAttachmentPaths,
    loadImagePreview,
    flushDraft,
  };
}
