import { useRef, type MutableRefObject } from 'react';
import type { PrependAnchorSnapshot, ViewAnchorEntry } from '../prependAnchor';
import { emptyWindow, type MessageWindow } from '../messageWindow';
import { createInitialJumpLock, type JumpAlign, type JumpLock, type JumpReason } from './sessionScrollHelpers';
import type { RemoteMessage } from '../../rpc/protocol';

export interface ScrollCallbacks {
  shouldPinWindowCommit: () => boolean;
  capturePrependAnchor: (preferredKey?: string | null, viewport?: boolean) => void;
  waitForScrollIdleBeforePrepend: (
    opGen: number,
    snap: MessageWindow,
    fetchStart: number,
    slice: readonly RemoteMessage[],
    resolvedStart?: number,
  ) => Promise<boolean>;
  sampleViewAnchor: () => void;
  resetOnSwitch: () => void;
}

export interface JumpCallbacks {
  assertJumpPosition: () => void;
  clearAllJumpFlash: () => void;
  beginJumpToMessage: (messageId: string, opts?: { align?: JumpAlign; pagingOlder?: boolean }) => boolean;
  handleJumpToTurn: (msgId: string, align?: JumpAlign) => Promise<void>;
}

export interface SessionSharedRefs {
  listRef: MutableRefObject<HTMLDivElement | null>;
  contentRef: MutableRefObject<HTMLDivElement | null>;
  sessionGenRef: MutableRefObject<number>;
  activeSessionIdRef: MutableRefObject<string>;
  windowRef: MutableRefObject<MessageWindow>;
  tailLoadedRef: MutableRefObject<boolean>;
  windowMergeChainRef: MutableRefObject<Promise<void>>;
  loadingOlderRef: MutableRefObject<boolean>;
  olderInFlightRef: MutableRefObject<Promise<void> | null>;
  olderRetryCooldownUntilRef: MutableRefObject<number>;
  olderFailStreakRef: MutableRefObject<number>;
  initialLoadGenRef: MutableRefObject<number | null>;
  autoLoadTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  pendingOlderLoadRef: MutableRefObject<boolean>;
  foregroundSyncRunRef: MutableRefObject<number>;
  foregroundSyncBusyRef: MutableRefObject<boolean>;
  foregroundAutoRetryAtRef: MutableRefObject<number>;
  prependSnapRef: MutableRefObject<PrependAnchorSnapshot | null>;
  gapAnchorKeyRef: MutableRefObject<string | null>;
  windowCommitPinRef: MutableRefObject<boolean>;
  touchActiveRef: MutableRefObject<boolean>;
  touchStartTopRef: MutableRefObject<number | null>;
  touchEpochRef: MutableRefObject<number>;
  touchStartNearBottomRef: MutableRefObject<boolean>;
  touchPrependShiftRef: MutableRefObject<number>;
  stickToBottomRef: MutableRefObject<boolean>;
  switchGuardRef: MutableRefObject<boolean>;
  lastScrollTopRef: MutableRefObject<number | null>;
  lastScrollHeightRef: MutableRefObject<number | null>;
  lastViewportHeightRef: MutableRefObject<number | null>;
  programmaticScrollTopRef: MutableRefObject<number | null>;
  restoreWrittenTopRef: MutableRefObject<number | null>;
  nearSettleTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  nearSettleTopRef: MutableRefObject<number | null>;
  nearSettleHeightRef: MutableRefObject<number | null>;
  downwardAccumRef: MutableRefObject<number>;
  upwardGestureRef: MutableRefObject<boolean>;
  userInterruptRef: MutableRefObject<boolean>;
  downwardIntentRef: MutableRefObject<boolean>;
  restoredRef: MutableRefObject<boolean>;
  viewAnchorRef: MutableRefObject<ViewAnchorEntry[]>;
  viewAnchorRafRef: MutableRefObject<number>;
  lastScrollAtRef: MutableRefObject<number>;
  jumpEpochRef: MutableRefObject<number>;
  jumpLockRef: MutableRefObject<JumpLock>;
  refetchRef: MutableRefObject<() => Promise<boolean>>;
  countVisibleItemsRef: MutableRefObject<(w: MessageWindow) => number>;
  cancelJumpRef: MutableRefObject<(reason: JumpReason) => void>;
  scrollCallbacksRef: MutableRefObject<ScrollCallbacks>;
  jumpCallbacksRef: MutableRefObject<JumpCallbacks>;
}

const NOOP_SCROLL_CALLBACKS: ScrollCallbacks = {
  shouldPinWindowCommit: () => false,
  capturePrependAnchor: () => undefined,
  waitForScrollIdleBeforePrepend: async () => true,
  sampleViewAnchor: () => undefined,
  resetOnSwitch: () => undefined,
};

const NOOP_JUMP_CALLBACKS: JumpCallbacks = {
  assertJumpPosition: () => undefined,
  clearAllJumpFlash: () => undefined,
  beginJumpToMessage: () => false,
  handleJumpToTurn: async () => undefined,
};

export function useSessionSharedRefs(sessionId: string): SessionSharedRefs {
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sessionGenRef = useRef(0);
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const windowRef = useRef<MessageWindow>(emptyWindow(sessionId));
  const tailLoadedRef = useRef(false);
  const windowMergeChainRef = useRef<Promise<void>>(Promise.resolve());
  const loadingOlderRef = useRef(false);
  const olderInFlightRef = useRef<Promise<void> | null>(null);
  const olderRetryCooldownUntilRef = useRef(0);
  const olderFailStreakRef = useRef(0);
  const initialLoadGenRef = useRef<number | null>(null);
  const autoLoadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingOlderLoadRef = useRef(false);
  const foregroundSyncRunRef = useRef(0);
  const foregroundSyncBusyRef = useRef(false);
  const foregroundAutoRetryAtRef = useRef(0);
  const prependSnapRef = useRef<PrependAnchorSnapshot | null>(null);
  const gapAnchorKeyRef = useRef<string | null>(null);
  const windowCommitPinRef = useRef(false);
  const touchActiveRef = useRef(false);
  const touchStartTopRef = useRef<number | null>(null);
  const touchEpochRef = useRef(0);
  const touchStartNearBottomRef = useRef(false);
  const touchPrependShiftRef = useRef(0);
  const stickToBottomRef = useRef(true);
  const switchGuardRef = useRef(false);
  const lastScrollTopRef = useRef<number | null>(null);
  const lastScrollHeightRef = useRef<number | null>(null);
  const lastViewportHeightRef = useRef<number | null>(null);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const restoreWrittenTopRef = useRef<number | null>(null);
  const nearSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nearSettleTopRef = useRef<number | null>(null);
  const nearSettleHeightRef = useRef<number | null>(null);
  const downwardAccumRef = useRef(0);
  const upwardGestureRef = useRef(false);
  const userInterruptRef = useRef(false);
  const downwardIntentRef = useRef(false);
  const restoredRef = useRef(false);
  const viewAnchorRef = useRef<ViewAnchorEntry[]>([]);
  const viewAnchorRafRef = useRef(0);
  const lastScrollAtRef = useRef(0);
  const jumpEpochRef = useRef(0);
  const jumpLockRef = useRef<JumpLock>(createInitialJumpLock());
  const refetchRef = useRef<() => Promise<boolean>>(async () => false);
  const countVisibleItemsRef = useRef<(w: MessageWindow) => number>((w) => w.items.length);
  const cancelJumpRef = useRef<(reason: JumpReason) => void>(() => undefined);
  const scrollCallbacksRef = useRef<ScrollCallbacks>(NOOP_SCROLL_CALLBACKS);
  const jumpCallbacksRef = useRef<JumpCallbacks>(NOOP_JUMP_CALLBACKS);

  const bundleRef = useRef<SessionSharedRefs | null>(null);
  if (!bundleRef.current) {
    bundleRef.current = {
      listRef,
      contentRef,
      sessionGenRef,
      activeSessionIdRef,
      windowRef,
      tailLoadedRef,
      windowMergeChainRef,
      loadingOlderRef,
      olderInFlightRef,
      olderRetryCooldownUntilRef,
      olderFailStreakRef,
      initialLoadGenRef,
      autoLoadTimerRef,
      pendingOlderLoadRef,
      foregroundSyncRunRef,
      foregroundSyncBusyRef,
      foregroundAutoRetryAtRef,
      prependSnapRef,
      gapAnchorKeyRef,
      windowCommitPinRef,
      touchActiveRef,
      touchStartTopRef,
      touchEpochRef,
      touchStartNearBottomRef,
      touchPrependShiftRef,
      stickToBottomRef,
      switchGuardRef,
      lastScrollTopRef,
      lastScrollHeightRef,
      lastViewportHeightRef,
      programmaticScrollTopRef,
      restoreWrittenTopRef,
      nearSettleTimerRef,
      nearSettleTopRef,
      nearSettleHeightRef,
      downwardAccumRef,
      upwardGestureRef,
      userInterruptRef,
      downwardIntentRef,
      restoredRef,
      viewAnchorRef,
      viewAnchorRafRef,
      lastScrollAtRef,
      jumpEpochRef,
      jumpLockRef,
      refetchRef,
      countVisibleItemsRef,
      cancelJumpRef,
      scrollCallbacksRef,
      jumpCallbacksRef,
    };
  }
  return bundleRef.current;
}
