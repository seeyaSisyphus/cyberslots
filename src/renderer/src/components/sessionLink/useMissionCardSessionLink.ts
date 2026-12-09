/**
 * useMissionCardSessionLink — 总控台 `SessionCard` 与 `LiveSessionCard` 共用的跨对话拖放、租约防粘连与弹层状态钩子。
 */

import { useEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import {
  MAX_SESSION_LINK_READ_TARGETS,
  type SessionLinkDraftItem,
  type SessionLinkSettings,
} from '@shared/sessionLink';
import { resolveEffectiveHostRaceLock } from '@shared/raceM3Ui';
import type { SessionMeta } from '@shared/types';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { showToast } from '../../store/toastStore';
import {
  clearActiveSessionDrag,
  getActiveSessionDrag,
  isActiveSessionDragAllowed,
  isSessionDragTransfer,
  parseSessionDragPayload,
  resolveDroppedSessionLinkDraft,
} from '../../utils/sessionDrag';

export interface MissionCardLeaseDropBridge {
  onDragLeave: () => void;
  onDrop: () => void;
}

export function useMissionCardSessionLink({
  meta,
  leaseHandlers,
  suppressInspect = false,
}: {
  meta: SessionMeta;
  leaseHandlers: MissionCardLeaseDropBridge;
  suppressInspect?: boolean;
}): {
  slSettings: SessionLinkSettings;
  slDrafts: SessionLinkDraftItem[] | undefined;
  slHostLocked: boolean;
  slInspectId: string | null;
  setSlInspectId: (id: string | null) => void;
  slDragOver: boolean;
  onSessionLinkDragOver: (e: ReactDragEvent<HTMLDivElement>) => void;
  onSessionLinkDragLeave: (e: ReactDragEvent<HTMLDivElement>) => void;
  onSessionLinkDrop: (e: ReactDragEvent<HTMLDivElement>) => void;
  onSessionLinkUpdate: (linkId: string, patch: Partial<SessionLinkDraftItem>) => void;
} {
  const t = useT();
  const slSettings = useSessionLinkStore((s) => s.settings);
  const slDrafts = useSessionLinkStore((s) => s.drafts[meta.id]);
  const races = useRaceStore((s) => s.races);
  const hostLockUnlockedKeys = useRaceStore((s) => s.hostLockUnlockedKeys);
  const slHostLocked =
    !meta.archived &&
    Boolean(resolveEffectiveHostRaceLock(Object.values(races), meta.id, hostLockUnlockedKeys)?.locked);
  const [slInspectId, setSlInspectId] = useState<string | null>(null);
  const [slDragOver, setSlDragOver] = useState(false);

  const leaseRef = useRef(leaseHandlers);
  leaseRef.current = leaseHandlers;

  useEffect(() => {
    if (suppressInspect && slInspectId !== null) {
      setSlInspectId(null);
    }
  }, [suppressInspect, slInspectId]);

  useEffect(() => {
    if (slInspectId !== null && !slDrafts?.some((l) => l.id === slInspectId)) {
      setSlInspectId(null);
    }
  }, [slInspectId, slDrafts]);

  // 内嵌 Composer 会 stopPropagation drop，原生取消也会吞 leave：capture 阶段监听 window 的 drop/dragend 保证高亮与租约双清。
  useEffect(() => {
    if (!slDragOver) return;
    const clear = (): void => {
      setSlDragOver(false);
      leaseRef.current.onDrop();
    };
    window.addEventListener('dragend', clear);
    window.addEventListener('drop', clear, true);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('drop', clear, true);
    };
  }, [slDragOver]);

  const onSessionLinkDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (meta.archived || slHostLocked || !slSettings.enabled || !isSessionDragTransfer(e.dataTransfer)) return;
    if (!isActiveSessionDragAllowed(getActiveSessionDrag(), meta.id, meta, slSettings.allowCrossWorkspace)) {
      e.dataTransfer.dropEffect = 'none';
      if (slDragOver) setSlDragOver(false);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!slDragOver) setSlDragOver(true);
  };

  const onSessionLinkDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setSlDragOver(false);
    leaseHandlers.onDragLeave();
  };

  const onSessionLinkDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
    setSlDragOver(false);
    leaseHandlers.onDrop();
    if (meta.archived || slHostLocked || !slSettings.enabled || !isSessionDragTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    clearActiveSessionDrag();
    const payload = parseSessionDragPayload(e.dataTransfer);
    if (!payload) return;
    const targetMeta = useChatStore.getState().sessions.find((s) => s.id === payload.sessionId);
    const resolved = resolveDroppedSessionLinkDraft(payload, meta, 'read', {
      defaultReadScope: slSettings.defaultReadScope,
      defaultAwaitReturn: slSettings.defaultAwaitReturn,
      defaultDispatchIncludeSourceContext: slSettings.defaultDispatchIncludeSourceContext,
      defaultDispatchSourceScope: slSettings.defaultDispatchSourceScope,
      allowCrossWorkspace: slSettings.allowCrossWorkspace,
      targetMeta,
    });
    if (!resolved.ok) {
      if (resolved.reason === 'cross_workspace') {
        showToast({ message: t('sessionLinkCrossWsDisabledToast'), kind: 'warn' });
      } else if (resolved.reason === 'hidden') {
        showToast({ message: t('sessionLinkHiddenTargetToast'), kind: 'warn' });
      }
      return;
    }
    if (!useSessionLinkStore.getState().upsertDraftLink(meta.id, resolved.item)) {
      showToast({
        message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }),
        kind: 'warn',
      });
    }
  };

  const onSessionLinkUpdate = (linkId: string, patch: Partial<SessionLinkDraftItem>): void => {
    if (!useSessionLinkStore.getState().updateDraftLink(meta.id, linkId, patch)) {
      showToast({
        message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }),
        kind: 'warn',
      });
    }
  };

  return {
    slSettings,
    slDrafts,
    slHostLocked,
    slInspectId,
    setSlInspectId,
    slDragOver,
    onSessionLinkDragOver,
    onSessionLinkDragLeave,
    onSessionLinkDrop,
    onSessionLinkUpdate,
  };
}
