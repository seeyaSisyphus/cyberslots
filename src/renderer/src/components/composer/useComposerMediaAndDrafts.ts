import { useEffect, useRef, type MutableRefObject } from 'react';
import { selectionChipMarker } from '@shared/selectionChips';
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import type { ChatSelection } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import { appendDraftText } from '@shared/text';
import type { ChipDraftSnapshot, ChipSegment } from '../../chipMarkers';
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
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { useAttachmentDraftPipeline } from '../../hooks/useAttachmentDraftPipeline';
import { IMAGE_RE } from '../attachments';
import type { ChipInputHandle } from '../ChipInput';
import { annotationAttachmentPaths, stripChipRefs, type Attachment } from './composerHelpers';
import { applySubmittedDraftClearToComposer, registerActiveComposerReconcile } from './composerSendAction';

export interface UseComposerMediaAndDraftsInput {
  sessionId: string;
  archived: boolean;
  hostRaceLocked?: boolean;
  goalCapable: boolean;
  text: string;
  attachments: Attachment[];
  selections: ChatSelection[];
  setText: (v: string) => void;
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  restoreAttachmentPaths: (paths: string[]) => void;
  setGoalMode: (v: boolean) => void;
  setXagentOpen: (open: boolean) => void;
  onXAgentSpecChange: (spec?: XAgentDispatchSpec) => void;
  chipRef: MutableRefObject<ChipInputHandle | null>;
  draftSnapshotRef: MutableRefObject<ChipDraftSnapshot | null>;
  restoredDraft: MutableRefObject<boolean>;
  t: (k: MsgKey, params?: TParams) => string;
}

export function useComposerMediaAndDrafts(input: UseComposerMediaAndDraftsInput) {
  const {
    sessionId,
    archived,
    hostRaceLocked = false,
    goalCapable,
    text,
    attachments,
    selections,
    setText,
    setAttachments,
    restoreAttachmentPaths,
    setGoalMode,
    setXagentOpen,
    onXAgentSpecChange,
    chipRef,
    draftSnapshotRef,
    restoredDraft,
    t,
  } = input;

  const restoringDraft = useRef(false);
  const knownSelIds = useRef<Set<string>>(new Set());
  const selSessionRef = useRef(sessionId);
  const draftSessionRef = useRef(sessionId);
  const prevLockedRef = useRef(hostRaceLocked);
  const skipSelInsert = useRef(false);

  const removeSelection = useChatStore((s) => s.removeSelection);
  const undoDraft = useChatStore((s) => s.composerDrafts[sessionId]);
  const appendDraft = useChatStore((s) => s.composerAppends[sessionId]);
  const pendingComposerFiles = useChatStore((s) => s.pendingComposerFiles[sessionId]);

  const hasDraftContent = (segments: ChipSegment[]): boolean =>
    segments.some((seg) => seg.type !== 'text' || seg.text.trim().length > 0);
  const draftSegmentKey = (seg: ChipSegment): string | null =>
    seg.type === 'file'
      ? `file:${seg.path}`
      : seg.type === 'sel' || seg.type === 'ann'
        ? `${seg.type}:${seg.id}`
        : seg.type === 'sessionLink'
          ? `sessionLink:${seg.id}`
          : null;

  /** 回退路径列表（回退/队列编辑）：先按 path 去重进附件并回填图片预览，非图片按 insertChips 插行内胶囊。 */
  const restorePaths = (paths: string[], insertChips = true): void => {
    if (!paths.length) return;
    restoreAttachmentPaths(paths);
    if (insertChips) {
      const known = new Set(
        (chipRef.current?.getDraftSnapshot().segments ?? []).flatMap((seg) =>
          seg.type === 'file' ? [seg.path] : [],
        ),
      );
      for (const p of paths) {
        if (IMAGE_RE.test(p) || known.has(p)) continue;
        known.add(p);
        chipRef.current?.insertFileChip(p.split(/[\\/]/).pop() ?? p, p, undefined, true);
      }
    }
  };

  const appendSegments = (incoming: ChipSegment[]): void => {
    const chip = chipRef.current;
    if (!chip) return;
    const existing = chip.getDraftSnapshot().segments;
    const seen = new Set<string>();
    for (const seg of existing) {
      const key = draftSegmentKey(seg);
      if (key) seen.add(key);
    }
    const filtered: ChipSegment[] = [];
    for (const seg of incoming) {
      const key = draftSegmentKey(seg);
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      filtered.push(seg);
    }
    if (!hasDraftContent(filtered)) return;
    if (!hasDraftContent(existing)) {
      chip.setSegments(filtered);
      return;
    }
    const base = [...existing];
    const last = base[base.length - 1];
    if (last?.type === 'text') {
      const trimmed = last.text.replace(/\s+$/, '');
      if (trimmed) base[base.length - 1] = { ...last, text: trimmed };
      else base.pop();
    }
    chip.setSegments([...base, { type: 'text', text: '\n\n' }, ...filtered]);
  };

  /** 按消息全文追加回填输入框（回退/队列编辑共用），保留现有正文与胶囊。 */
  const restoreMessage = (
    msgText: string,
    msgAttachments?: string[],
    msgSelections?: ChatSelection[],
    msgSessionLinks?: SessionLinkDraftItem[],
  ): void => {
    // 批注自带的裁剪图/粘贴图会在重发时由 annotationAttachmentPaths 自动带出，
    // 回填时从普通附件列表里剔除，避免重发附件翻倍或删胶囊后留孤儿图。
    const annPathSet = new Set(annotationAttachmentPaths(msgSelections ?? []));
    const extraAttachments = (msgAttachments ?? []).filter((p) => !annPathSet.has(p));
    const linkStore = useSessionLinkStore.getState();
    const existingLinks = linkStore.getDraftLinks(sessionId);
    const existingLinkIds = new Set(existingLinks.map((link) => link.id));
    linkStore.setDraftLinks(sessionId, [
      ...existingLinks,
      ...(msgSessionLinks ?? []).filter((link) => !existingLinkIds.has(link.id)),
    ]);
    const cleanText = extraAttachments.length ? stripChipRefs(msgText, extraAttachments) : msgText;
    const parts =
      extraAttachments.length || msgSelections?.length || msgSessionLinks?.length
        ? splitChipMarkers(msgText, extraAttachments, msgSelections, t, msgSessionLinks)
        : null;
    const presentSelIds = new Set(
      (parts ?? []).flatMap((seg) => (seg.type === 'sel' || seg.type === 'ann' ? [seg.id] : [])),
    );
    const presentLinkIds = new Set(
      (parts ?? []).flatMap((seg) => (seg.type === 'sessionLink' ? [seg.id] : [])),
    );
    const existingSegments = chipRef.current?.getDraftSnapshot().segments ?? [];
    const existingKeys = new Set(
      existingSegments.flatMap((seg) => {
        const key = draftSegmentKey(seg);
        return key ? [key] : [];
      }),
    );
    const missingSels = (msgSelections ?? []).filter(
      (s) =>
        !presentSelIds.has(s.id) &&
        !existingKeys.has(`sel:${s.id}`) &&
        !existingKeys.has(`ann:${s.id}`),
    );
    const missingLinks = (msgSessionLinks ?? []).filter(
      (l) =>
        !presentLinkIds.has(l.id) &&
        !existingLinkIds.has(l.id) &&
        !existingKeys.has(`sessionLink:${l.id}`),
    );
    const missingSegs: ChipSegment[] = [];
    for (let i = 0; i < missingSels.length; i += 1) {
      if (i > 0) missingSegs.push({ type: 'text', text: ' ' });
      const ref = selectionChipMarker(missingSels[i]!, t);
      missingSegs.push(
        ref.kind === 'annotation'
          ? { type: 'ann', id: ref.id, name: ref.name, path: ref.path }
          : { type: 'sel', id: ref.id, name: ref.name, rangeLabel: ref.rangeLabel ?? '', path: ref.path },
      );
    }
    for (const link of missingLinks) {
      if (missingSegs.length > 0) missingSegs.push({ type: 'text', text: ' ' });
      missingSegs.push({
        type: 'sessionLink',
        id: link.id,
        targetSessionId: link.targetSessionId,
        title: link.targetTitle || link.targetSessionId,
        mode: link.mode,
      });
    }
    const willSetSegments = !!(chipRef.current && (parts || missingSegs.length > 0));
    if (msgSelections?.length) {
      const beforeIds = new Set((useChatStore.getState().selections[sessionId] ?? []).map((s) => s.id));
      for (const sel of msgSelections) useChatStore.getState().addSelection(sessionId, sel);
      // 仅当 store 确实新增了未登记 id（将触发下方 selections effect）时才置 skipSelInsert，
      // 防止全部 id 已存在导致 effect 不消耗标志而吞掉下一次新选区自动插入。
      const afterSels = useChatStore.getState().selections[sessionId] ?? [];
      const actuallyAdded = afterSels.some((s) => !knownSelIds.current.has(s.id) && !beforeIds.has(s.id));
      if (willSetSegments && actuallyAdded) skipSelInsert.current = true;
    }
    if (willSetSegments) {
      const restoredSegments = parts
        ? missingSegs.length
          ? [...missingSegs, { type: 'text' as const, text: ' ' }, ...parts]
          : parts
        : cleanText
          ? [...missingSegs, { type: 'text' as const, text: ` ${cleanText}` }]
          : missingSegs;
      appendSegments(restoredSegments);
      restorePaths(extraAttachments, !parts);
    } else if (chipRef.current) {
      appendSegments(cleanText ? [{ type: 'text', text: cleanText }] : []);
      restorePaths(extraAttachments);
    } else {
      setText(appendDraftText(text, cleanText));
      restorePaths(extraAttachments);
    }
  };

  // 回退后把被移除的提问追加到输入框末尾（nonce 驱动，消费即清）。
  useEffect(() => {
    if (!undoDraft) return;
    if (archived) {
      useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
      return;
    }
    restoredDraft.current = true;
    restoreMessage(undoDraft.text, undoDraft.attachments, undoDraft.selections, undoDraft.sessionLinks);
    if (undoDraft.goal) {
      onXAgentSpecChange(undefined);
      setXagentOpen(false);
    } else {
      onXAgentSpecChange(undoDraft.xagentDispatch);
    }
    setGoalMode(!!undoDraft.goal && goalCapable);
    chipRef.current?.focus();
    useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
  }, [undoDraft, sessionId, archived, goalCapable, onXAgentSpecChange]);

  // 普通草稿恢复：有序快照优先，旧附件清单仅作兼容。
  // 无 key 复用实例切会话时重置恢复标记与胶囊缓存，防止旧会话 DOM 胶囊串进新会话。
  useEffect(() => {
    const isSessionSwitch = draftSessionRef.current !== sessionId;
    const isUnlock = prevLockedRef.current && !hostRaceLocked;
    prevLockedRef.current = hostRaceLocked;
    if (isSessionSwitch) {
      draftSessionRef.current = sessionId;
      restoredDraft.current = false;
      knownSelIds.current = new Set();
      draftSnapshotRef.current = null;
    }
    if (archived || hostRaceLocked) {
      if (isSessionSwitch) chipRef.current?.clearForSessionSwitch?.();
      return;
    }
    if (restoredDraft.current) return;
    restoredDraft.current = true;
    const state = useChatStore.getState();
    const snapshot = state.draftSegments[sessionId];
    if (snapshot && snapshot.text === (state.drafts[sessionId] ?? '')) {
      const ids = new Set((state.selections[sessionId] ?? []).map((s) => s.id));
      const storeLinkIds = new Set(useSessionLinkStore.getState().getDraftLinks(sessionId).map((l) => l.id));
      const parts = snapshot.segments.filter(
        (s) =>
          (s.type !== 'sel' && s.type !== 'ann' && s.type !== 'sessionLink') ||
          (s.type === 'sessionLink' ? storeLinkIds.has(s.id) : ids.has(s.id)),
      );
      knownSelIds.current = new Set(parts.flatMap((s) => (s.type === 'sel' || s.type === 'ann' ? [s.id] : [])));
      restoringDraft.current = true;
      let applied = true;
      try {
        applied = chipRef.current?.setSegments(parts, true) ?? true;
      } finally {
        restoringDraft.current = false;
      }
      if (!applied) {
        restoredDraft.current = false;
        if (isSessionSwitch) chipRef.current?.clearForSessionSwitch?.();
        return;
      }
    } else {
      const storedText = state.drafts[sessionId] ?? '';
      // 同拍跨区重挂（running → done）时，新实例 useState 会先于旧实例 passive cleanup 读到旧值；
      // 若 draftSegments 缺失或文本失配，仍须按最新 store drafts 回填。
      const staleFreshMount = storedText !== text;
      if (isSessionSwitch || isUnlock || staleFreshMount) {
        const nextText = storedText;
        const initSegments: ChipSegment[] = [];
        if (nextText) initSegments.push({ type: 'text', text: nextText });
        for (const f of state.draftAttachments[sessionId] ?? []) {
          if (!f.isImage) initSegments.push({ type: 'file', name: f.name, path: f.path, dir: Boolean(f.dir) });
        }
        restoringDraft.current = true;
        let applied = true;
        try {
          applied = chipRef.current?.setSegments(initSegments, true) ?? true;
        } finally {
          restoringDraft.current = false;
        }
        if (!applied) {
          restoredDraft.current = false;
          if (isSessionSwitch) chipRef.current?.clearForSessionSwitch?.();
          return;
        }
      } else {
        for (const f of state.draftAttachments[sessionId] ?? []) {
          if (!f.isImage) chipRef.current?.insertFileChip(f.name, f.path, f.dir, true);
        }
      }
      draftSnapshotRef.current = chipRef.current?.getDraftSnapshot() ?? null;
    }
    // 看板卡片/其他宿主提前挂进 sessionLinkStore 的草稿：打开 Composer 时补插行内胶囊
    const pendingLinks = useSessionLinkStore.getState().getDraftLinks(sessionId);
    if (pendingLinks.length && chipRef.current) {
      const existing = new Set(
        chipRef.current
          .getDraftSnapshot()
          .segments.flatMap((s) => (s.type === 'sessionLink' ? [s.id] : [])),
      );
      restoringDraft.current = true;
      try {
        for (const link of pendingLinks) {
          if (!existing.has(link.id)) chipRef.current.insertSessionLinkChip(link, true);
        }
      } finally {
        restoringDraft.current = false;
      }
    }
  }, [sessionId, archived, hostRaceLocked]);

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

  const { addFiles, onDrop, handleImagePaste, removeAttachment } = useAttachmentDraftPipeline({
    attachments,
    setAttachments,
    disabled: archived,
    revokeOnUnmount: false,
    scopeKey: sessionId,
    pastedImageLabel: t('pastedImage'),
    onNonImageFiles: insertFileChips,
    hydrateDroppedTreeImagePreview: true,
  });

  const activeReconcileTargetRef = useRef({ chipRef, setText, setAttachments });
  activeReconcileTargetRef.current = { chipRef, setText, setAttachments };
  useEffect(
    () =>
      registerActiveComposerReconcile(sessionId, (spec) => {
        applySubmittedDraftClearToComposer(activeReconcileTargetRef.current, spec);
      }),
    [sessionId],
  );

  const syncSelChips = (ids: string[]): void => {
    if (restoringDraft.current) return;
    const cur = useChatStore.getState().selections[sessionId] ?? [];
    for (const s of cur) if (!ids.includes(s.id)) removeSelection(sessionId, s.id);
  };

  const syncSessionLinkChips = (ids: string[]): void => {
    if (restoringDraft.current) return;
    const store = useSessionLinkStore.getState();
    const cur = store.getDraftLinks(sessionId);
    if (!cur.length) return;
    const keep = cur.filter((item) => ids.includes(item.id));
    if (keep.length !== cur.length) store.setDraftLinks(sessionId, keep);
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
    syncSessionLinkChips,
    onSelectionsPaste,
    onFullCopyCut,
  };
}
