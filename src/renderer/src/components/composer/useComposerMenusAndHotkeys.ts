import { useCallback, useEffect, useMemo, useState, type MutableRefObject } from 'react';
import { resolveCodexCatalogForSession } from '@shared/codexProvider';
import { shouldTriggerSendKey } from '@shared/sendKey';
import type { FsNode, SlashItem } from '@shared/ipc';
import {
  MAX_SESSION_LINK_READ_TARGETS,
  createSessionLinkDraftFromCandidate,
  type SessionLinkCandidate,
  type SessionLinkMode,
} from '@shared/sessionLink';
import { planModeSupported, type SessionMeta } from '@shared/types';
import { resolveEffectiveEffort } from '../../effort';
import { useT } from '../../i18n';
import { anyNonZoomOverlayOpen, registerComposerHandler } from '../../shortcuts';
import { antigravityModelsForSession } from '../../store/antigravityCatalogLoader';
import { useChatStore } from '../../store/chatStore';
import { getEngineConfigsSnapshot } from '../../store/engineConfigsSnapshot';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { showToast } from '../../store/toastStore';
import { changeSessionEffort, changeSessionModel } from '../../store/sessionSettingController';
import { activeFirstRoots } from '../../workspaceContext';
import type { ChipInputHandle } from '../ChipInput';
import { hiddenModelSlugs, modelPickerFallback } from '../modelPickerFallback';
import {
  useSessionLinkCandidateSearch,
  useSessionLinkCandidateTree,
} from '../sessionLink/AtSessionMenu';
import type { ComposerHostMode } from './composerHostPolicy';

export interface UseComposerMenusAndHotkeysInput {
  sessionId: string;
  archived: boolean;
  hostLocked?: boolean;
  hostMode?: ComposerHostMode;
  autoFocusOnMount?: boolean;
  initialCaretOffset?: number | null;
  goalMode: boolean;
  starting: boolean;
  meta: SessionMeta | undefined;
  text: string;
  sendKey: string;
  chipRef: MutableRefObject<ChipInputHandle | null>;
  setGoalMode: (v: boolean) => void;
  collapseExpanded: () => void;
  canEscapeCollapse: () => boolean;
  onOpenPrompts: () => boolean;
  onSend: () => void;
}

export function useComposerMenusAndHotkeys(input: UseComposerMenusAndHotkeysInput) {
  const {
    sessionId,
    archived,
    hostLocked = false,
    hostMode = 'chat',
    autoFocusOnMount = true,
    initialCaretOffset = null,
    goalMode,
    starting,
    meta,
    text,
    sendKey,
    chipRef,
    setGoalMode,
    collapseExpanded,
    canEscapeCollapse,
    onOpenPrompts,
    onSend,
  } = input;

  // 快捷键体系（shortcuts.ts）：注册输入框聚焦/插字/提示词选择器能力。
  useEffect(() => {
    if (!archived) {
      if (initialCaretOffset !== null && initialCaretOffset !== undefined) {
        chipRef.current?.restoreCaretAtOffset(initialCaretOffset);
      } else if (autoFocusOnMount) {
        chipRef.current?.focus();
      }
    }
    return registerComposerHandler({
      focus: () => chipRef.current?.focus(),
      insertText: (s) => chipRef.current?.insertTextAtCaret(s),
      openPrompts: onOpenPrompts,
    });
  }, [sessionId, archived, autoFocusOnMount, initialCaretOffset, onOpenPrompts]);

  // Ctrl+Tab / Shift+Tab 全局切 Agent/Plan。
  useEffect(() => {
    const togglePlanMode = (): void => {
      const m = useChatStore.getState().sessions.find((x) => x.id === sessionId);
      if (m?.archived || (m && !planModeSupported(m.engine, m.agentPreset))) return;
      const next = !(useChatStore.getState().ui[sessionId]?.modes.planMode === true);
      if (next) setGoalMode(false);
      void useChatStore.getState().setPlanMode(next, sessionId);
    };
    const onGlobalKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return;
      const ctrlTab = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      const shiftTab = e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
      if (!ctrlTab && !shiftTab) return;
      if (anyNonZoomOverlayOpen()) return;
      if (hostMode === 'mission-card' && useChatStore.getState().missionZoomSessionId) return;
      e.preventDefault();
      togglePlanMode();
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [sessionId, hostMode]);

  // Ctrl+M / Ctrl+Shift+M 循环模型、Ctrl+E / Ctrl+Shift+E 循环思考深度。
  useEffect(() => {
    type ChatSnapshot = ReturnType<typeof useChatStore.getState>;
    const fallbackFor = (s: ChatSnapshot, m: ChatSnapshot['sessions'][number]) => {
      const uiModels = s.ui[sessionId]?.models;
      const sessionCodex = resolveCodexCatalogForSession({
        engine: m.engine,
        sessionProviderId: m.codexProviderId,
        codexSnap: getEngineConfigsSnapshot()?.codex,
        codexProviderCatalogs: s.codexProviderCatalogs,
        globalCatalog: s.codexCatalog,
        globalDefaultEffort: s.codexDefaultEffort,
        globalDefaultModel: s.codexDefaultModel,
      });
      const fb = modelPickerFallback({
        engine: m.engine,
        current: uiModels?.current || m.modelId || '',
        runtimeAvailable: uiModels?.available ?? [],
        codexSlugs: sessionCodex.catalog.map((c) => c.slug),
        codexCatalog: sessionCodex.catalog,
        codexDefaultModel: sessionCodex.defaultModel || sessionCodex.catalog.find((c) => c.isDefault)?.slug,
        ompCatalog: s.ompCatalog,
        opencodeCatalog: s.opencodeCatalog,
        piModels: s.piModels,
        antigravityModels: antigravityModelsForSession(s, m.antigravityAccountSlot),
        hidden: hiddenModelSlugs(s.settings, m.engine),
        settings: s.settings,
        dshCatalog: s.dshCatalog,
      });
      return { ...fb, sessionCodex, hasRuntimeAvailable: Boolean(uiModels?.available?.length) };
    };

    const cycleModel = (dir: 1 | -1): void => {
      const s = useChatStore.getState();
      const m = s.sessions.find((x) => x.id === sessionId);
      if (!m || m.archived) return;
      const { current, active, available, sessionCodex, hasRuntimeAvailable } = fallbackFor(s, m);
      if (!sessionCodex.catalogReady && !hasRuntimeAvailable) return;
      if (available.length < 2) return;
      const base = current || active;
      const idx = available.indexOf(base);
      const next =
        idx >= 0 ? available[(idx + dir + available.length) % available.length]! : available[dir === 1 ? 0 : available.length - 1]!;
      if (next !== base) void changeSessionModel(sessionId, next);
    };

    const cycleEffort = (dir: 1 | -1): void => {
      const s = useChatStore.getState();
      const m = s.sessions.find((x) => x.id === sessionId);
      if (!m || m.archived) return;
      const uiState = s.ui[sessionId];
      const { current, active, available, sessionCodex } = fallbackFor(s, m);
      if (!sessionCodex.catalogReady) return;
      const activeModel = current || active || available[0] || m.modelId || '';
      const resolved = resolveEffectiveEffort({
        engine: m.engine,
        override: s.efforts[sessionId],
        activeModel,
        kimiModels: s.kimiModels,
        kimiCatalog: uiState?.models?.catalog,
        codexCatalog: sessionCodex.catalog,
        codexDefaultEffort: sessionCodex.defaultEffort,
        codexCatalogReady: sessionCodex.catalogReady,
        opencodeCatalog: s.opencodeCatalog,
        ompCatalog: s.ompCatalog,
        dshCatalog: s.dshCatalog,
        piModels: s.piModels,
        antigravityModels: antigravityModelsForSession(s, m.antigravityAccountSlot),
        ompThinking: uiState?.thinking,
      });
      if (!resolved || resolved.options.length < 2) return;
      const next = resolved.options[(resolved.index + dir + resolved.options.length) % resolved.options.length]!;
      void changeSessionEffort(sessionId, next, {
        currentEffective: resolved.value,
        followDefault: !resolved.explicit,
      });
    };

    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      if (anyNonZoomOverlayOpen()) return;
      if (hostMode === 'mission-card' && useChatStore.getState().missionZoomSessionId) return;
      const dir: 1 | -1 = e.shiftKey ? -1 : 1;
      const key = e.key.toLowerCase();
      if (key === 'm') {
        e.preventDefault();
        cycleModel(dir);
      } else if (key === 'e') {
        e.preventDefault();
        cycleEffort(dir);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sessionId, hostMode]);

  // 斜线命令菜单状态
  const [slashItems, setSlashItems] = useState<SlashItem[]>([]);
  const [slashActive, setSlashActive] = useState(0);
  const engineCmds = useChatStore((s) => s.ui[sessionId]?.commands);
  const t = useT();
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const slashQuery = !goalMode && /^\/[^\s]*$/.test(text) ? text.slice(1) : null;
  const slashOpen = !archived && slashQuery !== null && slashDismissed !== text;

  // @@ 对话引用/委派补全状态（优先级高于单 @ 文件补全；全模式下可用）
  const [atSessionQuery, setAtSessionQuery] = useState<string | null>(null);
  const [atSessionActive, setAtSessionActive] = useState(0);
  const sessionLinkEnabled = useSessionLinkStore((s) => s.settings.enabled);
  const defaultReadScope = useSessionLinkStore((s) => s.settings.defaultReadScope);
  const defaultAwaitReturn = useSessionLinkStore((s) => s.settings.defaultAwaitReturn);
  const defaultDispatchIncludeSourceContext = useSessionLinkStore((s) => s.settings.defaultDispatchIncludeSourceContext);
  const defaultDispatchSourceScope = useSessionLinkStore((s) => s.settings.defaultDispatchSourceScope);

  // @ 文件补全状态
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [atItems, setAtItems] = useState<FsNode[]>([]);
  const [atActive, setAtActive] = useState(0);
  const [atLoading, setAtLoading] = useState(false);
  const settings = useChatStore((s) => s.settings);
  const workspace = meta?.workspaceId ? settings?.workspaces.find((w) => w.id === meta.workspaceId) : undefined;
  const atRoots = meta?.chatMode === 'work' ? activeFirstRoots(meta, workspace) : [];
  const atSessionOpen = !archived && !hostLocked && !slashOpen && !goalMode && sessionLinkEnabled && atSessionQuery !== null;
  const atOpen = !archived && !slashOpen && !goalMode && !atSessionOpen && atQuery !== null && atRoots.length > 0;
  const { items: atSessionRawItems, loading: atSessionLoading } = useSessionLinkCandidateSearch(
    sessionId,
    atSessionOpen,
    atSessionQuery,
  );
  const atSessionTree = useSessionLinkCandidateTree(sessionId, atSessionRawItems, atSessionOpen);
  const atSessionItems = atSessionTree.flatCandidates;

  const syncMentionQueries = useCallback((): void => {
    const slHit = chipRef.current?.atSessionQuery?.()?.query ?? null;
    setAtSessionQuery((prev) => (prev === slHit ? prev : slHit));
    const fileHit = slHit === null ? (chipRef.current?.atMentionQuery()?.query ?? null) : null;
    setAtQuery((prev) => (prev === fileHit ? prev : fileHit));
  }, [chipRef]);

  useEffect(() => {
    syncMentionQueries();
  }, [text, goalMode, sessionId, syncMentionQueries]);

  useEffect(() => setAtSessionActive(0), [atSessionQuery]);

  useEffect(() => {
    if (!atOpen || atQuery === null) {
      setAtItems([]);
      setAtLoading(false);
      return;
    }
    let live = true;
    setAtLoading(true);
    const q = atQuery.replace(/\\/g, '/');
    const sep = q.lastIndexOf('/');
    const dirPart = sep >= 0 ? q.slice(0, sep) : '';
    const namePart = sep >= 0 ? q.slice(sep + 1) : q;
    const lower = namePart.toLowerCase();
    void Promise.all(
      atRoots.map((root) => window.cyberslots.fsTree(root, dirPart).catch(() => [] as FsNode[])),
    )
      .then((groups) => {
        if (!live) return;
        const seen = new Set<string>();
        const nodes: FsNode[] = [];
        for (const group of groups) {
          for (const node of group) {
            if (seen.has(node.path)) continue;
            const name = node.name.toLowerCase();
            if (lower && !name.startsWith(lower) && !name.includes(lower)) continue;
            seen.add(node.path);
            nodes.push(node);
          }
        }
        const rank = (node: FsNode): number => (node.name.toLowerCase().startsWith(lower) ? 0 : 1);
        nodes.sort((a, b) => (a.dir === b.dir ? rank(a) - rank(b) || a.name.localeCompare(b.name) : a.dir ? -1 : 1));
        if (live) setAtItems(nodes.slice(0, 20));
      })
      .catch(() => live && setAtItems([]))
      .finally(() => live && setAtLoading(false));
    return () => {
      live = false;
    };
  }, [atOpen, atQuery, atRoots.join('\n')]);

  useEffect(() => setAtActive(0), [atQuery]);

  useEffect(() => {
    if (!slashOpen) return;
    let live = true;
    void window.cyberslots
      .slashList({ cwd: meta?.cwd ?? '', engine: meta?.engine ?? 'codex', pushedCommands: engineCmds ?? [], sessionId })
      .then((items) => live && setSlashItems(items))
      .catch(() => live && setSlashItems([]));
    return () => {
      live = false;
    };
  }, [slashOpen, starting, sessionId, meta?.cwd, meta?.engine, engineCmds]);

  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const q = slashQuery.toLowerCase();
    const rank = (it: SlashItem): number => {
      if (!q) return 0;
      const name = it.name.toLowerCase();
      if (name === q) return 0;
      if (name.startsWith(q)) return 1;
      if (name.includes(q)) return 2;
      return it.description.toLowerCase().includes(q) ? 3 : -1;
    };
    const hit = slashItems.filter((it) => rank(it) >= 0);
    hit.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    return [
      ...hit.filter((i) => i.kind === 'command'),
      ...hit.filter((i) => i.kind === 'skill'),
      ...hit.filter((i) => i.kind === 'builtin'),
    ];
  }, [slashItems, slashQuery]);

  useEffect(() => setSlashActive(0), [slashQuery]);

  const slashActiveClamped = slashMatches.length ? Math.min(slashActive, slashMatches.length - 1) : 0;
  const atSessionActiveClamped = atSessionItems.length ? Math.min(atSessionActive, atSessionItems.length - 1) : 0;
  const atActiveClamped = atItems.length ? Math.min(atActive, atItems.length - 1) : 0;

  const acceptSlash = (item: SlashItem): void => {
    chipRef.current?.setPlainText(`/${item.name} `);
    setSlashDismissed(null);
  };

  const pickSessionLinkCandidate = useCallback(
    (
      candidate: SessionLinkCandidate,
      mode: SessionLinkMode = 'read',
      completion: 'at-mention' | 'insert-chip' = 'at-mention',
    ): boolean => {
      if (mode === 'dispatch' && candidate.archived) return false;
      const item = createSessionLinkDraftFromCandidate(candidate, mode, {
        defaultReadScope,
        defaultAwaitReturn,
        defaultDispatchIncludeSourceContext,
        defaultDispatchSourceScope,
      });
      const store = useSessionLinkStore.getState();
      const prevIds = new Set(store.getDraftLinks(sessionId).map((x) => x.id));
      if (!store.upsertDraftLink(sessionId, item)) {
        showToast({
          message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }),
          kind: 'warn',
        });
        return false;
      }
      const nextIds = new Set(store.getDraftLinks(sessionId).map((x) => x.id));
      if (completion === 'at-mention') {
        chipRef.current?.completeAtMentionSession?.(item);
      } else {
        chipRef.current?.insertSessionLinkChip?.(item);
      }
      for (const oldId of prevIds) {
        if (oldId !== item.id && !nextIds.has(oldId)) chipRef.current?.removeSessionLinkChip?.(oldId, true);
      }
      setAtSessionQuery(null);
      return true;
    },
    [
      chipRef,
      defaultAwaitReturn,
      defaultDispatchIncludeSourceContext,
      defaultDispatchSourceScope,
      defaultReadScope,
      sessionId,
      t,
    ],
  );

  const acceptAtSession = (candidate: SessionLinkCandidate, mode: SessionLinkMode = 'read'): void => {
    pickSessionLinkCandidate(candidate, mode, 'at-mention');
  };

  const acceptAt = (node: FsNode): void => {
    if (node.dir) {
      chipRef.current?.completeAtMentionText(`@${node.name}/`);
    } else {
      chipRef.current?.completeAtMentionFile(node.name, node.path);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (archived) return;
    if (atSessionOpen && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = atSessionItems.length;
        if (n > 0) setAtSessionActive((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && atSessionItems.length > 0) {
        const picked = atSessionItems[atSessionActiveClamped]!;
        if (e.key === 'Tab' && picked.archived) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        acceptAtSession(picked, e.key === 'Tab' ? 'dispatch' : 'read');
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAtSessionQuery(null);
        return;
      }
    }
    if (atOpen && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = atItems.length;
        if (n > 0) setAtActive((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && atItems.length > 0) {
        e.preventDefault();
        acceptAt(atItems[atActiveClamped]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAtQuery(null);
        return;
      }
    }
    if (slashOpen && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = slashMatches.length;
        if (n > 0) setSlashActive((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && slashMatches.length > 0) {
        e.preventDefault();
        acceptSlash(slashMatches[slashActiveClamped]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSlashDismissed(text);
        return;
      }
    }
    if (e.key === 'Escape' && !e.nativeEvent.isComposing && canEscapeCollapse()) {
      e.preventDefault();
      e.stopPropagation();
      collapseExpanded();
      return;
    }
    if (e.nativeEvent.isComposing) return;
    if (shouldTriggerSendKey(e, sendKey)) {
      e.preventDefault();
      onSend();
    }
  };

  return {
    slashOpen,
    slashMatches,
    setSlashActive,
    slashActiveClamped,
    acceptSlash,
    atSessionOpen,
    atSessionQuery,
    atSessionItems,
    atSessionTree,
    setAtSessionActive,
    atSessionActiveClamped,
    atSessionLoading,
    acceptAtSession,
    pickSessionLinkCandidate,
    atOpen,
    atQuery,
    atItems,
    setAtActive,
    atActiveClamped,
    atLoading,
    acceptAt,
    syncMentionQueries,
    onKeyDown,
  };
}
