import { useEffect, useRef, type MutableRefObject } from 'react';
import type { ChatSelection } from '@shared/types';
import type { ChipDraftSnapshot } from '../../chipMarkers';
import { escapeAttr, splitChipMarkers } from '../../chipMarkers';
import type { MsgKey, TParams } from '../../i18n';
import { copyRich, copyText } from '../../lib/clipboard';
import {
  isAnnotationSelection,
  isRaceArtifactSelection,
  isTerminalSelection,
  selectionLineCount,
  selectionRangeLabel,
} from '../../selections';
import { useChatStore } from '../../store/chatStore';
import { IMAGE_RE } from '../attachments';
import type { ChipInputHandle } from '../ChipInput';
import { TREE_NODE_MIME } from '../workspace/FileTree';
import { stripChipRefs, type Attachment } from './composerHelpers';

export interface UseComposerMediaAndDraftsInput {
  sessionId: string;
  archived: boolean;
  goalCapable: boolean;
  text: string;
  attachments: Attachment[];
  selections: ChatSelection[];
  setText: (v: string) => void;
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  restoreAttachmentPaths: (paths: string[]) => void;
  setGoalMode: (v: boolean) => void;
  chipRef: MutableRefObject<ChipInputHandle | null>;
  draftSnapshotRef: MutableRefObject<ChipDraftSnapshot | null>;
  restoredDraft: MutableRefObject<boolean>;
  t: (k: MsgKey, params?: TParams) => string;
}

export function useComposerMediaAndDrafts(input: UseComposerMediaAndDraftsInput) {
  const {
    sessionId,
    archived,
    goalCapable,
    text,
    attachments,
    selections,
    setText,
    setAttachments,
    restoreAttachmentPaths,
    setGoalMode,
    chipRef,
    draftSnapshotRef,
    restoredDraft,
    t,
  } = input;

  const restoringDraft = useRef(false);
  const knownSelIds = useRef<Set<string>>(new Set());
  const selSessionRef = useRef(sessionId);
  const skipSelInsert = useRef(false);

  const removeSelection = useChatStore((s) => s.removeSelection);
  const undoDraft = useChatStore((s) => s.composerDrafts[sessionId]);
  const appendDraft = useChatStore((s) => s.composerAppends[sessionId]);
  const pendingComposerFiles = useChatStore((s) => s.pendingComposerFiles[sessionId]);

  /** 回退路径列表（回退/队列编辑）：先按 path 去重进附件并回填图片预览，非图片按 insertChips 插行内胶囊。 */
  const restorePaths = (paths: string[], insertChips = true): void => {
    if (!paths.length) return;
    restoreAttachmentPaths(paths);
    if (insertChips) {
      for (const p of paths) {
        if (!IMAGE_RE.test(p)) chipRef.current?.insertFileChip(p.split(/[\\/]/).pop() ?? p, p, undefined, true);
      }
    }
  };

  /** 按消息全文原位回填输入框（回退/队列编辑共用）。 */
  const restoreMessage = (msgText: string, msgAttachments?: string[], msgSelections?: ChatSelection[]): void => {
    const parts =
      msgAttachments?.length || msgSelections?.length
        ? splitChipMarkers(msgText, msgAttachments, msgSelections, t)
        : null;
    if (msgSelections?.length) {
      skipSelInsert.current = true;
      for (const sel of msgSelections) useChatStore.getState().addSelection(sessionId, sel);
    }
    if (parts && chipRef.current) {
      restorePaths(msgAttachments ?? [], false);
      chipRef.current.setSegments(parts);
    } else {
      const cleanText = msgAttachments?.length ? stripChipRefs(msgText, msgAttachments) : msgText;
      setText(cleanText);
      restorePaths(msgAttachments ?? []);
    }
  };

  // 回退后把被移除的提问回填输入框（nonce 驱动，消费即清）。
  useEffect(() => {
    if (!undoDraft) return;
    if (archived) {
      useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
      return;
    }
    restoredDraft.current = true;
    restoreMessage(undoDraft.text, undoDraft.attachments, undoDraft.selections);
    if (undoDraft.goal && goalCapable) setGoalMode(true);
    chipRef.current?.focus();
    useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
  }, [undoDraft, sessionId, archived, goalCapable]);

  // 普通草稿恢复：有序快照优先，旧附件清单仅作兼容。
  useEffect(() => {
    if (restoredDraft.current || archived) return;
    restoredDraft.current = true;
    const state = useChatStore.getState();
    const snapshot = state.draftSegments[sessionId];
    if (snapshot && snapshot.text === (state.drafts[sessionId] ?? '')) {
      const ids = new Set((state.selections[sessionId] ?? []).map((s) => s.id));
      const parts = snapshot.segments.filter((s) => (s.type !== 'sel' && s.type !== 'ann') || ids.has(s.id));
      knownSelIds.current = new Set(parts.flatMap((s) => (s.type === 'sel' || s.type === 'ann' ? [s.id] : [])));
      restoringDraft.current = true;
      try {
        chipRef.current?.setSegments(parts, true);
      } finally {
        restoringDraft.current = false;
      }
    } else {
      for (const f of state.draftAttachments[sessionId] ?? []) {
        if (!f.isImage) chipRef.current?.insertFileChip(f.name, f.path, f.dir, true);
      }
      draftSnapshotRef.current = chipRef.current?.getDraftSnapshot() ?? null;
    }
  }, [sessionId, archived]);

  // 新选区到达 → 行内胶囊插到输入框光标处。
  useEffect(() => {
    const isSwitch = selSessionRef.current !== sessionId;
    selSessionRef.current = sessionId;
    const prev = knownSelIds.current;
    knownSelIds.current = new Set(selections.map((s) => s.id));
    if (isSwitch) return;
    const added = selections.filter((s) => !prev.has(s.id));
    if (!added.length) return;
    if (skipSelInsert.current) {
      skipSelInsert.current = false;
      return;
    }
    restoringDraft.current = true;
    try {
      for (const s of added) {
        if (isAnnotationSelection(s)) {
          chipRef.current?.insertAnnotationChip(s, t('annChipLabel', { text: s.instruction }));
          continue;
        }
        if (isRaceArtifactSelection(s)) {
          chipRef.current?.insertSelectionChip({
            id: s.id,
            fileName: s.title,
            rangeLabel: s.roleLabel ? ` (${s.roleLabel})` : '',
            path: `race:${s.raceId}:${s.artifactKind}`,
          });
          continue;
        }
        chipRef.current?.insertSelectionChip({
          id: s.id,
          fileName: s.fileName,
          rangeLabel: isTerminalSelection(s) ? ` ${t('selLineCount', { n: selectionLineCount(s) })}` : selectionRangeLabel(s),
          path: isTerminalSelection(s) ? s.cwd : s.path,
        });
      }
    } finally {
      restoringDraft.current = false;
      const el = chipRef.current;
      if (el) {
        const ids = el.getDraftSnapshot().segments.flatMap((s) => (s.type === 'sel' || s.type === 'ann' ? [s.id] : []));
        const cur = useChatStore.getState().selections[sessionId] ?? [];
        for (const s of cur) if (!ids.includes(s.id)) removeSelection(sessionId, s.id);
      }
    }
  }, [selections, sessionId, t]);

  // 录制复核「放入输入框」的追加交付（store.composerAppends）。
  useEffect(() => {
    if (!appendDraft) return;
    useChatStore.setState((s) => ({ composerAppends: { ...s.composerAppends, [sessionId]: undefined } }));
    if (archived) return;
    if (appendDraft.text) {
      const hasContent = (chipRef.current?.getSerializedText() ?? text).trim().length > 0;
      const prefix = hasContent ? '\n\n' : '';
      chipRef.current?.insertTextAtCaret(prefix + appendDraft.text);
    }
    if (appendDraft.images?.length) restorePaths(appendDraft.images, false);
  }, [appendDraft, sessionId, archived]);

  // FileTree 右键「添加到对话」→ 自动插入行内文件胶囊。
  useEffect(() => {
    if (!pendingComposerFiles?.length) return;
    if (archived) {
      useChatStore.setState((s) => ({ pendingComposerFiles: { ...s.pendingComposerFiles, [sessionId]: [] } }));
      return;
    }
    for (const it of pendingComposerFiles) chipRef.current?.insertFileChip(it.name, it.path, it.dir);
    useChatStore.setState((s) => ({ pendingComposerFiles: { ...s.pendingComposerFiles, [sessionId]: [] } }));
  }, [pendingComposerFiles, sessionId, archived]);

  const insertFileChips = (items: Array<{ name: string; path: string; dir?: boolean }>): void => {
    for (const it of items) chipRef.current?.insertFileChip(it.name, it.path, it.dir);
  };

  const addFiles = (fileList: File[]): void => {
    if (archived) return;
    const imgs: Attachment[] = [];
    const refs: Array<{ name: string; path: string }> = [];
    for (const file of fileList) {
      const path = window.cyberslots.getPathForFile(file);
      if (!path) continue;
      if (IMAGE_RE.test(path)) {
        if (attachments.some((a) => a.path === path)) continue;
        imgs.push({ path, name: file.name, isImage: true, preview: URL.createObjectURL(file) });
      } else {
        refs.push({ name: file.name, path });
      }
    }
    if (imgs.length) setAttachments((prev) => [...prev, ...imgs]);
    if (refs.length) insertFileChips(refs);
  };

  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault();
    if (archived) return;
    const rawNode = e.dataTransfer.getData(TREE_NODE_MIME);
    if (rawNode) {
      try {
        const node = JSON.parse(rawNode) as { name: string; path: string; dir: boolean };
        if (!node.dir && IMAGE_RE.test(node.path)) {
          if (!attachments.some((a) => a.path === node.path)) {
            setAttachments((prev) =>
              prev.some((a) => a.path === node.path) ? prev : [...prev, { path: node.path, name: node.name, isImage: true }],
            );
            void window.cyberslots.attachmentDataUrl(node.path).then((dataUrl) => {
              if (!dataUrl) return;
              setAttachments((prev) =>
                prev.map((a) => (a.path === node.path && !a.preview ? { ...a, preview: dataUrl } : a)),
              );
            });
          }
        } else {
          insertFileChips([{ name: node.name, path: node.path, dir: node.dir }]);
        }
      } catch {
        // 损坏的拖拽数据 → 忽略。
      }
      return;
    }
    addFiles(Array.from(e.dataTransfer.files));
  };

  const handleImagePaste = (items: DataTransferItem[]): boolean => {
    if (archived) return true;
    const imageItems = items.filter((it) => it.type.startsWith('image/'));
    if (imageItems.length === 0) return false;
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const preview = URL.createObjectURL(file);
      void file.arrayBuffer().then(async (buf) => {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
        setAttachments((prev) =>
          prev.some((a) => a.path === path)
            ? prev
            : [...prev, { path, name: `${t('pastedImage')}.${ext}`, isImage: true, preview }],
        );
      });
    }
    return true;
  };

  const removeAttachment = (path: string): void =>
    setAttachments((prev) => {
      const hit = prev.find((a) => a.path === path);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((a) => a.path !== path);
    });

  const syncSelChips = (ids: string[]): void => {
    if (restoringDraft.current) return;
    const cur = useChatStore.getState().selections[sessionId] ?? [];
    for (const s of cur) if (!ids.includes(s.id)) removeSelection(sessionId, s.id);
  };

  const syncFileChips = (refs: Array<{ name: string; path: string; dir: boolean }>): void => {
    setAttachments((prev) => {
      const imgs = prev.filter((a) => a.isImage);
      const files = refs.map((r) => ({ path: r.path, name: r.name, isImage: false, dir: r.dir || undefined }));
      const next = [...imgs, ...files];
      if (next.length === prev.length && next.every((a, i) => a.path === prev[i]!.path)) return prev;
      return next;
    });
  };

  const onSelectionsPaste = (sels: ChatSelection[]): void => {
    if (archived) return;
    skipSelInsert.current = true;
    for (const sel of sels) useChatStore.getState().addSelection(sessionId, sel);
  };

  const onFullCopyCut = (
    e: React.ClipboardEvent<HTMLDivElement>,
    { text: copyBody, html, selids, cut }: { text: string; html: string; selids: string[]; cut: boolean },
  ): void => {
    const images = attachments.filter((a) => a.isImage);
    if (!copyBody && !images.length) return;
    e.preventDefault();
    const sels = selids.length ? selections.filter((s) => selids.includes(s.id)) : [];
    void (async () => {
      const imgDataUrls: string[] = [];
      for (const img of images) {
        const dataUrl = await window.cyberslots.attachmentDataUrl(img.path).catch(() => null);
        if (dataUrl) imgDataUrls.push(dataUrl);
      }
      const imgTags = imgDataUrls.map((d) => `<img data-copy-img="1" src="${d}" alt="">`);
      const selsAttr = sels.length ? ` data-sels="${escapeAttr(JSON.stringify(sels))}"` : '';
      const container = `<div data-cyberslots-copy="1"${selsAttr}>${imgTags.join('')}${html}</div>`;
      const ok = await copyRich({
        text: copyBody,
        html: container,
        imageDataUrl: imgDataUrls.length === 1 ? imgDataUrls[0] : undefined,
      });
      if (cut && ok) {
        for (const img of images) if (img.preview) URL.revokeObjectURL(img.preview);
        setAttachments((prev) => prev.filter((a) => !a.isImage));
      }
    })().catch(() => {
      void copyText(copyBody);
    });
  };

  return {
    restoreMessage,
    addFiles,
    onDrop,
    handleImagePaste,
    removeAttachment,
    syncFileChips,
    syncSelChips,
    onSelectionsPaste,
    onFullCopyCut,
  };
}
