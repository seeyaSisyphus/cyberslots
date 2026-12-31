/** SessionPage — 会话详情（规格 §5.4）。
 *  - 打开即 warmUp + markRead；busy 时发送委托桌面队列（同桌面 outbox），桌面回合结束自动出队；
 *  - 发送 nonce 一次一换；session.send 即时返回（桌面后台投递、状态走事件推送）；
 *  - turnEnded 三段式 refetch：150ms / 1000ms / 3500ms；
 *  - 空会话显示引导文案而非加载态（tailLoaded 区分），首次拉取失败每 2.5s 韧性补拉；
 *  - 回前台 visibilitychange 对账补拉（后台错过的 turnEnded/invalidate 事件自愈）；
 *  - ＋ 菜单支持从系统相册选图片 / 从系统文件选择器选文档作附件发送。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

import { useQueueDrag } from '../hooks/useQueueDrag';
import { PERF_BUDGETS } from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';
import { useForeground } from '../hooks/useForeground';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useComposerExpand } from '../hooks/useComposerExpand';
import { useDocumentDrafts, useDraftInputActions } from '../hooks/useDocumentDrafts';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useAnchoredPopup } from '../hooks/useAnchoredPopup';
import { MOBILE_Z } from '../layers/zIndex';
import { useMobileXAgentBridge } from '../hooks/useMobileXAgentComposerPresence';
import { useEngineSettingsCatalog } from '../hooks/useEngineSettingsCatalog';
import { useTurnCosts } from '../hooks/useTurnCosts';
import { TurnChangeDiffSheet } from '../components/TurnChangeDiffSheet';
import { activeTurnDiffFor, useMobileTurnPromptIds, type MobileTurnDiffTarget } from './session/mobileTurnChanges';
import { useLinger } from '../hooks/useLinger';
import { useSessionApproval } from '../hooks/useSessionApproval';
import type {
  RemoteSessionChangeEntry,
  RemoteSwarmBoardView,
  RemoteTowerInboxView,
  RemoteTowerSnapshot,
  SessionLocateResult,
  SessionRuntimeView,
  WorkflowAgentTranscript,
  WorktreeMergePrecheckRpcResult,
} from '../rpc/protocol';
import { getRuntimePushGen, normalizeMobileRuntimeRetry } from '../store/remoteRuntimePush';
import { getToolActivityLocalAt } from '../store/taskProgressOverlay';
import {
  client,
  emitMobilePerfWarn,
  useRemoteStore,
  type DraftFileRef,
  type LocalImage as DraftImage,
} from '../store/remoteStore';
import { DRAFT_DOCUMENT_ACCEPT, draftDocumentsToPayload } from '../services/attachments';
import { haptics } from '../services/haptics';
import { addImageFiles } from '../services/images';
import { invalidateMobilePendingSummaryCache } from '../services/mobileHostCaches';
import {
  CHANGES_SETTLE_DELAYS_MS,
  mergeChangesListMode,
  resolveVisibleChanges,
  type ChangesListMode,
} from '@shared/changesVisibility';
import type { RaceArtifactSelection } from '@shared/types';
import { selectionChipLabeler, selectionChipMarker } from '@shared/selectionChips';
import { dshPresetLabel } from '@shared/dshPresets';
import { engineDefaultsToGoalSupported, engineSupportsAgentPreset, engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { imageLimitForEngine } from '@shared/mobileImagePolicy';
import { resolveVisiblePlan } from '@shared/planVisibility';
import { type RaceCloneSource } from '@shared/raceM3Ui';
import { useSessionRaceRelay } from './useSessionRaceRelay';
import { shadowRefusalSignature } from '@shared/shadowGitNotice';
import { isSessionArchiveBlocked } from '@shared/sessionActivity';
import { isSwarmSnapshot } from '@shared/swarmRail';
import {
  MAX_SESSION_LINK_READ_TARGETS,
  createSessionLinkDraftFromCandidate,
  type SessionLinkCandidate,
  type SessionLinkMode,
} from '@shared/sessionLink';
import { insertPromptText, type PromptItem } from '@shared/prompts';
import { appendDraftText } from '@shared/text';
import { SessionLinkPickerSheet } from '../components/AtSessionSheet';
import { PromptPickerSheet } from '../components/PromptPickerSheet';
import { useMobilePromptsStore } from '../store/promptsStore';
import { SessionLinkEditSheet } from '../components/SessionLinkEditSheet';
import { openMobileLinkedSession } from '../components/sessionLink/mobileSessionLinkJump';
import { SessionLinkLoopPill, useMobileSessionLinkLoopVisible } from '../components/SessionLinkLoopPill';
import { useMobileSessionLinkStore } from '../store/sessionLinkStore';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import type { TurnChangesSummaryResult } from '@shared/turnChanges';
import { buildTurnConclusions } from '@shared/turnFold';
import { foldDefaults, resolveFoldProfile } from '@shared/transcriptFold';
import { normalizeEngineId, planModeSupported, engineLabel, type EngineId } from '@shared/types';
import { canSessionTriggerXAgent } from '@shared/xagentDispatch';
import { canMobileSessionTriggerXAgent } from './session/xagentMobileCapability';
import { xagentOverrideModelLabel } from '../components/engineTargetModel';
import { effortLabel } from '@shared/format';
import { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { summarizeTurnMetrics } from '@shared/usageSummary';
import { computeWorkflowRailState, resolveVisibleWorkflowRail } from '@shared/workflowRailState';
import { deriveWorktreeMergeRail, hasDirtyWorktreeEntries } from '@shared/worktreeMergeRail';
import { HiddenAttachmentInput } from '../components/AttachmentDraftRow';
import BackgroundRailPill, { useBackgroundRailVisible } from '../components/BackgroundRailPill';
import { BackToBottom } from '../components/BackToBottom';
import { BrandHero } from '../components/BrandHero';
import { BrandSpinner } from '../components/BrandSpinner';
import { ChangesStatusPill } from '../components/ChangesStatusPill';
import { ContextOverflowPill, useContextOverflowView } from '../components/ContextOverflowPill';
import CronRail, { useCronRailView } from '../components/CronRail';
import GoalStatusPill from '../components/GoalStatusPill';
import { InterruptedResumePill, useInterruptedResumeView } from '../components/InterruptedResumePill';
import { KeyboardInsetSpacer } from '../components/KeyboardInsetSpacer';
import { Lightbox } from '../components/Lightbox';
import {
  ImageFileLightbox,
  resolveImageFileTargetPath,
  type ImageFileLightboxTarget,
} from '../components/workspace/ImageFileLightbox';
import { LiveScreenPill } from '../components/LiveScreenPill';
import { OverlayScrollThumb } from '../components/OverlayScrollThumb';
import PlanWidget from '../components/PlanWidget';
import { QuestionPin } from '../components/QuestionPin';
import { buildMobileRailSlots } from '@shared/topRailsRegistry';
import MobileRaceStatusPill, { useVisibleMobileRace } from '../components/RaceStatusPill';
import { QueueRailPill } from '../components/QueueRailPill';
import { WorktreeMergePill } from '../components/WorktreeMergePill';
import { anyRailSlotActive, RailStack, type RailSlot } from '../components/RailStack';
import { RowIconSlot } from '../components/RowIconSlot';
import { SessionIdContext } from '../components/sessionScope';
import { ShadowGitPill } from '../components/ShadowGitPill';
import { StreamRenderCtxContext, findActiveRetryCardId, usePreSwitchErrorIds } from '../components/streamContext';
import { RenderItemNode, buildRenderItems, type StreamRenderContext } from '../components/StreamItems';
import { SwarmPill, SwarmPillSheets, useSwarmPillView } from '../components/SwarmPill';
import { TowerPill, useTowerPillView } from '../components/TowerPill';
import { renderToolStandalone, useTurnTexts } from '../components/TurnParts';
import WorkflowRailPill from '../components/WorkflowRailPill';
import { hasInFlightTurn, shouldShowTailIndicator, turnActiveOf } from '../components/activityTail';
import { useLiveStreamMessages } from '../hooks/useLiveStream';
import { translate, useI18nStore, useT } from '../i18n';
import { findGapAnchorKey, hasOlderMessages, renderItemHeadId, renderItemKey, renderItemMessageIds, type MessageWindow } from './messageWindow';
import { useBackIntercept, useSessionSearchReturn } from './sessionSearchReturn';
import { runAfterBackInterceptSettled } from '../hooks/useBackIntercept';
import { useMessageLightbox, useStableMessageKeys } from '../hooks/useMessageLightbox';
import { SessionComposerFooter } from './session/SessionComposerFooter';
import { SessionHeader } from './session/SessionHeader';
import { SessionOverlays } from './session/SessionOverlays';
import {
  EMPTY_ARR,
  LIVE_PILL_LINGER_MS,
  MAX_FILE_CHIPS,
  anchorPoint,
  popupAboveAnchor,
} from './session/sessionScrollHelpers';
import { useSessionSharedRefs } from './session/sessionSharedRefs';
import { useJumpLock } from './session/useJumpLock';
import { useQueueTransitions } from './session/useQueueTransitions';
import { useSessionActions } from './session/useSessionActions';
import { useSessionEngines } from './session/useSessionEngines';
import { useSessionMessages } from './session/useSessionMessages';
import { useSessionScroll } from './session/useSessionScroll';
import { useSessionSendAndQueue } from './session/useSessionSendAndQueue';
import { deliverOrQueueMobilePrompt } from './session/mobilePromptDelivery';
import { useWorktreeIsolateAction } from './session/useWorktreeIsolateAction';
import { useSessionActivity } from '../hooks/useSessionActivity';

export default function SessionPage({ sessionId, archivedView = false }: { sessionId: string; archivedView?: boolean }): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';
  const sessionActivity = useSessionActivity(sessionId);

  const sessions = useRemoteStore((s) => (Array.isArray(s.sessions) ? s.sessions : (EMPTY_ARR as never)));
  const archivedSessions = useRemoteStore((s) => (Array.isArray(s.archivedSessions) ? s.archivedSessions : (EMPTY_ARR as never)));
  const archivedLoaded = useRemoteStore((s) => s.archivedLoaded ?? false);
  const restoreArchivedSession = useRemoteStore((s) => s.restoreArchivedSession);
  const deleteArchivedSession = useRemoteStore((s) => s.deleteArchivedSession);
  const crons = useRemoteStore((s) => (Array.isArray(s.crons) ? s.crons : (EMPTY_ARR as never)));
  const runtimeBySession = useRemoteStore((s) => s.runtimeBySession);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const messagesInvalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  // 详细过程（CLI 风格）· 手机端独立开关（按引擎；undefined = 桌面版本旧、不支持）。
  const mobileVerboseTranscript = useRemoteStore((s) => s.settings?.mobileVerboseTranscript);
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const pinSession = useRemoteStore((s) => s.pinSession);
  const lockSession = useRemoteStore((s) => s.lockSession);
  const archiveSession = useRemoteStore((s) => s.archiveSession);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const connState = useRemoteStore((s) => s.connState);
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  const queue = useRemoteStore((s) => s.queues[sessionId]);
  const consumedQueuedList = useRemoteStore((s) => s.consumedQueued[sessionId]);
  const moveQueued = useRemoteStore((s) => s.moveQueued);
  const dismissConsumedQueued = useRemoteStore((s) => s.dismissConsumedQueued);

  // ── 权威归档状态校验 ──
  const isLiveActive = sessions.some((s) => s.id === sessionId);
  const isArchived = archivedSessions.some((s) => s.id === sessionId);
  const effectiveArchivedView = isLiveActive ? false : isArchived ? true : archivedView;

  useEffect(() => {
    if (archivedView && isLiveActive) {
      history.replaceState(null, '', `#session/${sessionId}`);
    }
  }, [archivedView, isLiveActive, sessionId]);

  const listLoaded = effectiveArchivedView ? archivedLoaded : sessionsLoaded;

  const activeRace = useVisibleMobileRace(sessionId);
  const hasRace = activeRace != null;
  const liveActivity = useRemoteStore((s) => s.toolActivity[sessionId]);
  const liveCap = settings?.screencast;
  const liveCapable = !!liveCap && (liveCap.browserEnabled || liveCap.computerEnabled);
  const liveHasRecord = !!(liveActivity?.browser || liveActivity?.computer);
  const liveActingNow = !!(liveActivity?.browser?.acting || liveActivity?.computer?.acting);
  const liveRecentAt = liveHasRecord ? getToolActivityLocalAt(sessionId) : undefined;
  const livePillLinger = useLinger(liveActingNow, LIVE_PILL_LINGER_MS, {
    resetKey: sessionId,
    recentAt: liveRecentAt,
  });
  const showLivePill = liveCapable && liveHasRecord && livePillLinger;

  const {
    raceFireClone,
    raceFirePrefill,
    setRaceFireClone,
    unlockRaceHostOnce,
    finishedHostRaces,
    unfinishedRace,
    lastFinishedRace,
    hostRaceLock,
    hostRaceLocked,
    openPlanCritique,
  } = useSessionRaceRelay(sessionId, effectiveArchivedView);

  // ── 草稿（文字 / 图片 / 非图片文档 / 文件引用魔法贴）──
  const draft = useRemoteStore((s) => s.drafts[sessionId] ?? '');
  const setDraft = useRemoteStore((s) => s.setDraft);
  const draftImages = useRemoteStore((s) => s.draftImages[sessionId]);
  const setDraftImages = useRemoteStore((s) => s.setDraftImages);
  const { docs, setDocs, docInputRef, pickDocuments, addFiles: addDocFiles, removeDocument, ensureDocsSendable } = useDocumentDrafts(sessionId, showToast);
  const docPayload = draftDocumentsToPayload(docs);
  const draftFiles = useRemoteStore((s) => s.draftFiles[sessionId]);
  const setDraftFiles = useRemoteStore((s) => s.setDraftFiles);
  const draftSelections = useRemoteStore((s) => s.draftSelections[sessionId]);
  const setDraftSelections = useRemoteStore((s) => s.setDraftSelections);
  const removeDraftSelection = useRemoteStore((s) => s.removeDraftSelection);
  const draftSessionLinks = useMobileSessionLinkStore((s) => s.drafts[sessionId]);
  const sessionLinkSettings = useMobileSessionLinkStore((s) => s.settings);
  const sessionLinkHostSupported = useMobileSessionLinkStore((s) => s.hostSupported);
  const [atSessionDismissedStart, setAtSessionDismissedStart] = useState<number | null>(null);
  const [sessionLinkPickerOpen, setSessionLinkPickerOpen] = useState(false);
  const [promptPickerOpen, setPromptPickerOpen] = useState(false);
  const promptsHostSupported = useMobilePromptsStore((s) => s.hostSupported);
  const [editingLinkId, setEditingLinkId] = useState<string | null>(null);
  useEffect(() => {
    setAtSessionDismissedStart(null);
    setSessionLinkPickerOpen(false);
    setPromptPickerOpen(false);
    setEditingLinkId(null);
  }, [sessionId]);
  const [goalMode, setGoalMode] = useState(false);
  const [swarmMode, setSwarmMode] = useState(false);
  const xagentSpec = useRemoteStore((s) => s.draftXAgent[sessionId]);
  const setDraftXAgent = useRemoteStore((s) => s.setDraftXAgent);
  const onXAgentSpecChange = useCallback((next: typeof xagentSpec): void => {
    if (next) {
      setGoalMode(false);
      setSwarmMode(false);
    }
    setDraftXAgent(sessionId, next);
  }, [sessionId, setDraftXAgent]);
  const input = draft;
  const setInput = useCallback((v: string): void => setDraft(sessionId, v), [sessionId, setDraft]);

  const appendDraftSnippet = useCallback(
    (snippet: string): void => {
      const cur = useRemoteStore.getState().drafts[sessionId] ?? '';
      setDraft(sessionId, appendDraftText(cur, snippet));
      showToast(isZh ? '已添加到输入框' : 'Added to draft');
    },
    [sessionId, setDraft, showToast, isZh],
  );
  const addDraftFileRef = useCallback(
    (ref: DraftFileRef): void => {
      const cur = useRemoteStore.getState().draftFiles[sessionId] ?? [];
      if (cur.length >= MAX_FILE_CHIPS) {
        showToast(t('fileRefLimit'));
        return;
      }
      setDraftFiles(sessionId, [...cur, ref]);
      showToast(t('addedToDraft'));
    },
    [sessionId, setDraftFiles, showToast, t],
  );

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [caretPos, setCaretPos] = useState<number | null>(null);
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const slashQuery = /^\/[^\s]*$/.test(input) ? input.slice(1) : null;
  const slashOpen = slashQuery !== null && slashDismissed !== input;
  const atSessionCaret = inputRef.current?.selectionStart ?? caretPos ?? input.length;
  const atSessionMatch =
    !effectiveArchivedView &&
    !slashOpen &&
    !goalMode &&
    sessionLinkHostSupported &&
    sessionLinkSettings.enabled
      ? /(?:^|[\s\n])@@([^\s]*)$/.exec(input.slice(0, atSessionCaret))
      : null;
  const atSessionStart = atSessionMatch ? atSessionMatch.index + atSessionMatch[0].lastIndexOf('@@') : null;
  const atSessionQuery =
    atSessionMatch && atSessionStart !== atSessionDismissedStart ? (atSessionMatch[1] ?? '') : null;
  useEffect(() => {
    if (atSessionDismissedStart !== null && input.slice(atSessionDismissedStart, atSessionDismissedStart + 2) !== '@@') {
      setAtSessionDismissedStart(null);
    }
  }, [atSessionDismissedStart, input]);
  const images = draftImages ?? [];
  const fileChips = useMemo(() => draftFiles ?? [], [draftFiles]);
  const selectionChips = useMemo(() => draftSelections ?? [], [draftSelections]);
  const sessionLinks = useMemo(() => draftSessionLinks ?? [], [draftSessionLinks]);
  const editingSessionLink = useMemo(
    () => (editingLinkId ? sessionLinks.find((l) => l.id === editingLinkId) ?? null : null),
    [editingLinkId, sessionLinks],
  );
  const setImages = useCallback(
    (update: DraftImage[] | ((prev: DraftImage[]) => DraftImage[])): void => {
      setDraftImages(sessionId, update);
    },
    [sessionId, setDraftImages],
  );
  const {
    expanded: showExpandedInput,
    collapsedSlotHeight,
    isOverThreeLines,
    slotRef: composerSlotRef,
    rememberInputCaret,
    collapse: collapseExpandedInput,
    toggle: toggleExpandedInput,
  } = useComposerExpand({
    sessionId,
    input,
    inputRef,
    disabled: effectiveArchivedView,
  });
  const { clear: clearDraftStorage, restore: restoreDrafts } = useDraftInputActions(sessionId, setInput, setImages, setDraftFiles, setDocs, setDraftSelections);
  const clearDrafts = useCallback((): void => {
    clearDraftStorage();
    onXAgentSpecChange(undefined);
    useMobileSessionLinkStore.getState().clearDraftLinks(sessionId);
    setAtSessionDismissedStart(null);
    setEditingLinkId(null);
    collapseExpandedInput();
  }, [clearDraftStorage, collapseExpandedInput, onXAgentSpecChange, sessionId]);
  const removeDraftImage = useCallback(
    (previewUrl: string): void => {
      haptics.impact('light');
      if (previewUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(previewUrl);
        } catch {
          /* ignore */
        }
      }
      setImages((list) => list.filter((x) => x.previewUrl !== previewUrl));
    },
    [setImages],
  );

  const {
    sttActive,
    sttReady,
    sttVolume,
    sttLiveText,
    toggleVoiceInput,
    stopVoiceInput,
    completeVoiceFinish,
    recordSelection,
    isVoiceBusy,
  } = useVoiceInput({
    sessionId,
    getBaseText: (ownerSessionId) => useRemoteStore.getState().drafts[ownerSessionId] ?? '',
    commitText: (ownerSessionId, next, cursor) => {
      const ownerIsCurrent = ownerSessionId === sessionId;
      setDraft(ownerSessionId, next);
      const targetEl = ownerIsCurrent ? inputRef.current : null;
      if (targetEl) {
        requestAnimationFrame(() => {
          try {
            targetEl.setSelectionRange(cursor, cursor);
          } catch {
            /* ignore */
          }
        });
      }
    },
    getSelection: () => {
      const el = inputRef.current;
      return el ? { start: el.selectionStart, end: el.selectionEnd } : null;
    },
    onError: (message, phase) => {
      showToast(message || (phase === 'start' ? t('sttStartFailed') : t('sttError')));
    },
  });
  const trackCaret = useCallback(
    (el: HTMLTextAreaElement) => {
      recordSelection(el);
      rememberInputCaret(el);
      const pos = el.selectionStart ?? null;
      setCaretPos((prev) => (prev === pos ? prev : pos));
    },
    [recordSelection, rememberInputCaret],
  );

  // ── 共享可变状态 ref 袋 + 会话/能力派生 ──
  const refs = useSessionSharedRefs(sessionId);
  const {
    listRef,
    contentRef,
    tailLoadedRef,
    jumpLockRef,
    stickToBottomRef,
    touchActiveRef,
    upwardGestureRef,
    userInterruptRef,
    gapAnchorKeyRef,
    countVisibleItemsRef,
  } = refs;

  const session = sessions.find((s) => s.id === sessionId) ?? (effectiveArchivedView ? archivedSessions.find((s) => s.id === sessionId) : undefined);
  const imageLimit = imageLimitForEngine(session?.engine);
  const runtime = runtimeBySession[sessionId];
  const steerCancelCapable = runtime?.capabilities?.steerCancel === true;
  const isPlan = !!(runtime?.modes?.planMode ?? session?.planMode);
  const returnFromSession = useSessionSearchReturn(sessionId, effectiveArchivedView);
  const sessionCrons = useMemo(() => crons.filter((c) => c.sessionId === sessionId), [crons, sessionId]);

  const [xagentOpen, setXagentOpen] = useState(false);
  const [xagentFocusEngine, setXagentFocusEngine] = useState<EngineId | undefined>();
  const goalCapable = runtime?.capabilities?.goal ?? engineDefaultsToGoalSupported(session?.engine);
  const goalLiveEdit = runtime?.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(session?.engine);
  const planCapable = session ? planModeSupported(session.engine as EngineId, session.agentPreset) : false;
  const sessionEngineId = normalizeEngineId(session?.engine);
  const canXAgent = canMobileSessionTriggerXAgent(session, settings, effectiveArchivedView);
  const xagentSessionCapable = canSessionTriggerXAgent({
    ...session,
    engine: sessionEngineId,
    archived: effectiveArchivedView,
    xagentEnabled: true,
    hostDispatchVersion: 1,
  });
  const xagentCatalog = useEngineSettingsCatalog(xagentOpen || !!xagentSpec);
  const xagentController = useXAgentDraftController({
    spec: xagentSpec,
    onChange: onXAgentSpecChange,
    engineLabel: (engine) => engineLabel(engine, { short: true }),
    modelLabel: (target) => xagentOverrideModelLabel(target, xagentCatalog, locale),
    effortLabel,
  });
  useEffect(() => {
    setXagentOpen(false);
  }, [sessionId]);
  useEffect(() => {
    if (canXAgent) return;
    setXagentOpen(false);
    if (session && settings && !xagentSessionCapable) onXAgentSpecChange(undefined);
  }, [canXAgent, onXAgentSpecChange, session, settings, xagentSessionCapable]);

  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const { openLightbox, closeLightbox, lightboxProps } = useMessageLightbox(sessionId);
  const [imageFileOpen, setImageFileOpen] = useState<ImageFileLightboxTarget | null>(null);
  const imageFileNonceRef = useRef(0);
  const cancelPendingOpenWorkspaceRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      cancelPendingOpenWorkspaceRef.current?.();
      cancelPendingOpenWorkspaceRef.current = null;
    },
    [],
  );
  const { noteIdAlias, resolveReactKey } = useStableMessageKeys(sessionId);
  const [showEnginePicker, setShowEnginePicker] = useState(false);
  const { engines, enginesLoading, retryEngines } = useSessionEngines({
    sessionId,
    effectiveArchivedView,
    connState,
    sessionStatus: session?.status,
    showEnginePicker,
  });
  const [showPlanTip, setShowPlanTip] = useState(false);
  const [showGoalTip, setShowGoalTip] = useState(false);
  const [showSwarmTip, setShowSwarmTip] = useState(false);
  const cancelSkipRef = useRef<Set<string>>(new Set());

  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const engineBtnRef = useRef<HTMLButtonElement>(null);
  const planBtnRef = useRef<HTMLButtonElement>(null);
  const goalBtnRef = useRef<HTMLButtonElement>(null);
  const swarmBtnRef = useRef<HTMLButtonElement>(null);

  const curHeaderMeta = sessions.find((s) => s.id === sessionId);
  const headerDshPresetId = engineSupportsAgentPreset(curHeaderMeta?.engine) ? (curHeaderMeta?.agentPreset ?? '') : '';

  const onSessionSwitchUIResetRef = useRef<() => void>(() => {});
  const onSessionSwitchUIReset = useCallback(() => onSessionSwitchUIResetRef.current(), []);

  // ── 消息窗口 / 滚动 / 定位事务 / 队列动效 / 发送与排队 / 动作协调 Hooks ──
  const {
    msgWindow,
    messages,
    prependFreshIds,
    tailLoaded,
    initialLoadError,
    loadingOlder,
    syncState,
    shownSyncState,
    pending,
    setPending,
    previews,
    setPreviews,
    userImages,
    commitWindow,
    enqueueWindowUpdate,
    clearOlderAutoRetry,
    queueAutoLoad,
    loadOlder,
    startInitialLoad,
    refetch,
    syncForeground,
    refetchLadder,
    loadUserImages,
  } = useSessionMessages({
    sessionId,
    effectiveArchivedView,
    listLoaded,
    isZh,
    refs,
    onSessionSwitchUIReset,
    noteIdAlias,
  });

  const sessionLoadStartedAtRef = useRef(perfNow());
  useEffect(() => {
    sessionLoadStartedAtRef.current = perfNow();
  }, [sessionId]);
  useEffect(() => {
    if (!tailLoaded) return;
    const switchMs = Math.max(0, perfNow() - sessionLoadStartedAtRef.current);
    if (switchMs >= PERF_BUDGETS['mobile.sessionSwitch'].warnMs) {
      emitMobilePerfWarn('sessionSwitch', 'session switch slow', { sessionId, switchMs: Math.round(switchMs * 10) / 10 });
    }
  }, [sessionId, tailLoaded]);

  const {
    atBottom,
    setAtBottom,
    hasScrolledTop,
    onListUserIntent,
    onListWheel,
    onListScroll,
    scrollToBottom,
  } = useSessionScroll({
    sessionId,
    messages,
    hasMessages: messages.length > 0,
    listLoaded,
    sessionReady: !!session,
    refs,
    loadOlder,
    clearOlderAutoRetry,
  });

  const onJumpError = useCallback(() => {
    showToast(translate('jumpOlderFailed'));
  }, [showToast]);

  const {
    jumping,
    pagingOlder,
    handleJumpToTurn,
    handleJumpToQuestion,
  } = useJumpLock({
    sessionId,
    refs,
    loadOlder,
    enqueueWindowUpdate,
    queueAutoLoad,
    setAtBottom,
    onJumpError,
  });

  const {
    queueExpanded,
    setQueueExpanded,
    steeringId,
    setSteeringId,
    cancellingId,
    setCancellingId,
    steerBridgeSkipRef,
    leavingIds,
    dispatchedIdsRef,
    curQueueIds,
    queueVis,
    syncVis,
    shownQueue,
    displayQueue,
    queueBump,
    lastQueueRef,
    prevQueueLenRef,
  } = useQueueTransitions({
    sessionId,
    queue,
    consumedQueuedList,
    dismissConsumedQueued,
    setPending,
    refs,
    syncState,
  });

  const {
    sending,
    enqueuing,
    queueBusy,
    turnBusy,
    busy,
    isStarting,
    inFlight,
    awaiting,
    send,
    refreshQueuedSnapshot,
    deleteQueuedItem,
    editQueuedItem,
    steerQueuedItem,
    cancelQueuedItem,
  } = useSessionSendAndQueue({
    sessionId,
    session,
    runtime,
    isZh,
    tailLoaded,
    tailLoadedRef,
    goalMode,
    setGoalMode,
    swarmMode,
    setSwarmMode,
    setXagentOpen,
    goalCapable,
    goalLiveEdit,
    cancelSkipRef,
    input,
    setInput,
    images,
    setImages,
    fileChips,
    setDraftFiles,
    selectionChips,
    setDraftSelections,
    docs,
    docPayload,
    setDocs,
    ensureDocsSendable,
    clearDrafts,
    restoreDrafts,
    inputRef,
    isVoiceBusy,
    completeVoiceFinish,
    setPending,
    setPreviews,
    noteIdAlias,
    refetch,
    refetchLadder,
    setQueueExpanded,
    steeringId,
    setSteeringId,
    cancellingId,
    setCancellingId,
    dispatchedIdsRef,
    steerBridgeSkipRef,
    queue,
  });

  const bg = runtime?.bg;
  const bgRunning = !busy && !isStarting && hasActiveBackgroundWork(bg, runtime?.backgroundTasks);
  const taskRunSettled = !!session && !busy && !hasActiveBackgroundWork(bg, runtime?.backgroundTasks);
  const engineStarting =
    sending ||
    (!!session &&
      (session.status === 'starting' ||
        (!!dispatching[sessionId] && session.status !== 'running' && !awaiting)));

  const busyLabel = sending
    ? isZh
      ? '派发中'
      : 'Sending'
    : enqueuing
      ? isZh
        ? '排队中'
        : 'Queued'
      : engineStarting
        ? isZh
          ? '启动中'
          : 'Starting'
        : isZh
          ? '执行中'
          : 'Running';

  const hasAttachmentRows =
    images.length > 0 || fileChips.length > 0 || docs.length > 0 || selectionChips.length > 0 || sessionLinks.length > 0;
  const hasSendableContent = !!(input.trim() || sttActive || hasAttachmentRows);
  const hasComposerActivity = hasSendableContent || xagentOpen || xagentController.active || sessionLinkPickerOpen;
  const hasDraft = hasSendableContent;
  const canFlipStop = inFlight && hasDraft && !!(turnBusy && session && (session.status === 'running' || awaiting));

  const {
    dshPresets,
    showWs,
    setShowWs,
    wsMeta,
    setWsMeta,
    showFiles,
    setShowFiles,
    filesInitialTab,
    forking,
    forkingEngine,
    engineSwitchPlanning,
    engineSwitchOver,
    engineSwitchOverOpen,
    setEngineSwitchOverOpen,
    showMore,
    setShowMore,
    archivedBusy,
    confirmArchivedDelete,
    setConfirmArchivedDelete,
    runArchivedOp,
    raceFireOpen,
    setRaceFireOpen,
    showExport,
    setShowExport,
    showTitleMenu,
    setShowTitleMenu,
    showRename,
    setShowRename,
    renameDraft,
    setRenameDraft,
    renaming,
    renameInputRef,
    submitRename,
    manualSyncing,
    handleManualRefresh,
    showUsageSheet,
    setShowUsageSheet,
    showTurnOutline,
    setShowTurnOutline,
    showTerm,
    setShowTerm,
    showLive,
    setShowLive,
    sidechat,
    sidechatOpening,
    sidechatVisible,
    runSidechatOpen,
    openSidechat,
    closeSidechat,
    onSidechatPromoted,
    resetSidechatOnSwitch,
    showCron,
    setShowCron,
    cronInitialCreate,
    setCronInitialCreate,
    fileRefOpen,
    openFileRefPreview,
    selView,
    setSelView,
    openSelectionView,
    forkToEngine,
    requestEngineSwitch,
    forkChat,
    openWorkspaceSheet,
    openFilesSheet,
    openChangesSheet,
    togglePlanMode,
    toggleGoalMode,
    toggleSwarmMode,
    setTowerMode,
    stopping,
    stopTurn,
    stopFlipped,
    flipBack,
    setFlipBack,
    actionBtnRef,
    onActionTouchStart,
    onActionTouchMove,
    onActionTouchEnd,
    onActionContextMenu,
    onActionClick,
    undoTarget,
    setUndoTarget,
    undoPreview,
    setUndoPreview,
    undoing,
    handleCopyQuestion,
    handleRequestUndo,
    handleConfirmUndo,
  } = useSessionActions({
    sessionId,
    engine: session?.engine,
    runtime,
    isZh,
    isPlan,
    goalCapable,
    goalMode,
    swarmMode,
    setGoalMode,
    setSwarmMode,
    setXagentOpen,
    showEnginePicker,
    setShowEnginePicker,
    headerDshPresetId,
    setShowPlanTip,
    setShowGoalTip,
    setShowSwarmTip,
    busy,
    sending,
    canFlipStop,
    cancelSkipRef,
    refs,
    inputRef,
    setInput,
    commitWindow,
    syncForeground,
    refreshQueuedSnapshot,
    send,
  });

  useEffect(() => {
    if (
      !effectiveArchivedView &&
      (raceFireClone?.parentSessionId === sessionId || raceFirePrefill?.parentSessionId === sessionId)
    ) {
      setRaceFireOpen(true);
    }
  }, [effectiveArchivedView, raceFireClone, raceFirePrefill, sessionId, setRaceFireOpen]);

  const dshModeLabel =
    engineSupportsAgentPreset(session?.engine) && session?.agentPreset
      ? dshPresetLabel(dshPresets.find((p) => p.id === session.agentPreset) ?? { id: session.agentPreset }, locale)
      : '';

  const acceptSlash = (name: string): void => {
    setInput(`/${name} `);
    setSlashDismissed(null);
    inputRef.current?.focus();
  };

  const commitSessionLinkPick = (
    candidate: SessionLinkCandidate,
    mode: SessionLinkMode = 'read',
    stripAtMention = true,
  ): void => {
    if (mode === 'dispatch' && candidate.archived) return;
    const item = createSessionLinkDraftFromCandidate(candidate, mode, {
      defaultReadScope: sessionLinkSettings.defaultReadScope,
      defaultAwaitReturn: sessionLinkSettings.defaultAwaitReturn,
      defaultDispatchIncludeSourceContext: sessionLinkSettings.defaultDispatchIncludeSourceContext,
      defaultDispatchSourceScope: sessionLinkSettings.defaultDispatchSourceScope,
    });
    if (!useMobileSessionLinkStore.getState().upsertDraftLink(sessionId, item)) {
      showToast(t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }));
      return;
    }
    if (stripAtMention) {
      const cursor = inputRef.current?.selectionStart ?? input.length;
      const before = input.slice(0, cursor);
      const after = input.slice(cursor);
      const idx = before.lastIndexOf('@@');
      if (idx >= 0) {
        const next = `${before.slice(0, idx)}${after.startsWith(' ') ? after.slice(1) : after}`;
        setInput(next);
      }
      setAtSessionDismissedStart(null);
      inputRef.current?.focus();
    }
  };

  const acceptAtSession = (candidate: SessionLinkCandidate, mode: SessionLinkMode = 'read'): void => {
    commitSessionLinkPick(candidate, mode, true);
  };

  const insertPromptIntoInput = (item: PromptItem): boolean => {
    if (effectiveArchivedView || hostRaceLocked) return false;
    const el = inputRef.current;
    const curText = useRemoteStore.getState().drafts[sessionId] ?? input;
    const start = el?.selectionStart ?? caretPos ?? curText.length;
    const end = el?.selectionEnd ?? start;
    const { text: nextText, caretOffset } = insertPromptText(curText, start, end, item.content);
    setInput(nextText);
    showToast(t('promptsInserted'));
    requestAnimationFrame(() => {
      const target = inputRef.current;
      if (!target || target.disabled) return;
      target.focus();
      try {
        const clamped = Math.min(caretOffset, target.value.length);
        target.setSelectionRange(clamped, clamped);
        rememberInputCaret(target);
      } catch {
        /* 浏览器不支持选区时忽略 */
      }
    });
    return true;
  };

  const {
    dragIndex,
    dragDy,
    rowRefs,
    onGripTouchStart,
    onQueueTouchMove,
    onQueueTouchEnd,
    onQueueTouchCancel,
  } = useQueueDrag({
    sessionId,
    displayQueue,
    leavingIds,
    getQueue: () => useRemoteStore.getState().queues[sessionId] ?? [],
    hasSession: !!session,
    connState,
    moveQueued,
    call: client.call.bind(client),
    showToast,
    refreshQueuedSnapshot,
  });

  // ── 锚定弹层与返回键拦截 ──
  const moreMenu = useEnterLeave(showMore, 160);
  const planTipMenu = useEnterLeave(showPlanTip, 160);
  const goalTipMenu = useEnterLeave(showGoalTip, 160);
  const swarmTipMenu = useEnterLeave(showSwarmTip, 160);
  const termOverlay = useEnterLeave(showTerm, 220);
  const liveOverlay = useEnterLeave(showLive, 220);
  const engineMenu = useEnterLeave(showEnginePicker, 160);

  const planPopupStyle = (): CSSProperties =>
    popupAboveAnchor(planBtnRef.current, { gap: 6, leftOffset: 4, maxWidth: 270 }) ?? {};
  const goalPopupStyle = (): CSSProperties =>
    popupAboveAnchor(goalBtnRef.current, { gap: 6, leftOffset: 4, maxWidth: 270 }) ?? {};
  const swarmPopupStyle = (): CSSProperties =>
    popupAboveAnchor(swarmBtnRef.current, { gap: 6, leftOffset: 4, maxWidth: 270 }) ?? {};
  const enginePopupStyle = (): CSSProperties =>
    popupAboveAnchor(engineBtnRef.current, { gap: 4, leftOffset: 6, maxWidth: 420 }) ?? {
      position: 'fixed',
      bottom: 60,
      left: 8,
      width: Math.min(420, window.innerWidth - 16),
      zIndex: MOBILE_Z.sheet,
    };
  const titleMenuStyle = (): CSSProperties => {
    const a = anchorPoint(titleBtnRef.current);
    if (!a) return {};
    const width = 256;
    const left = Math.max(8, Math.min(a.left - 6, window.innerWidth - width - 8));
    return { position: 'fixed', top: a.bottom + 6, left, width, zIndex: MOBILE_Z.sheet };
  };
  const planPopupRef = useAnchoredPopup(planTipMenu.mounted, planPopupStyle);
  const goalPopupRef = useAnchoredPopup(goalTipMenu.mounted, goalPopupStyle);
  const swarmPopupRef = useAnchoredPopup(swarmTipMenu.mounted, swarmPopupStyle);
  const enginePopupRef = useAnchoredPopup(engineMenu.mounted, enginePopupStyle);

  // ── 审批/提问弹窗卡（含缺失自愈与点击对账兜底）──
  const {
    sessionApprovals,
    currentApproval,
    showApproval,
    setShowApproval,
    openApprovalFor,
    respondApproval,
    resetApprovalUI,
  } = useSessionApproval(sessionId, {
    messages,
    skipSelfHeal: effectiveArchivedView,
  });
  const implementingPlanRef = useRef(false);
  const deliverActionPrompt = useCallback(
    (text: string) => {
      const st = useRemoteStore.getState();
      const curSession = st.sessions.find((s) => s.id === sessionId) ?? session;
      return deliverOrQueueMobilePrompt({
        sessionId,
        text,
        connState: st.connState,
        session: curSession,
        dispatching: Boolean(st.dispatching[sessionId]),
        undoing,
        queue: st.queues[sessionId],
        onResumeLocalQueue: () => {
          cancelSkipRef.current.delete(sessionId);
        },
        sendRpc: (p, timeoutMs) => client.call('session.send', p, timeoutMs),
        enqueueRpc: (p, timeoutMs) => client.call('session.enqueue', p, timeoutMs),
        enqueueLocal: st.enqueueTo,
        showToast,
        t,
      });
    },
    [sessionId, session, undoing, showToast, t],
  );
  const handleImplementPlan = useCallback(
    (msgId?: string) => {
      const markImplemented = () => {
        if (!msgId) return;
        void enqueueWindowUpdate((cur) => {
          if (cur.sessionId !== sessionId) return null;
          return {
            ...cur,
            items: cur.items.map((m) => (m.kind === 'text' && m.id === msgId ? { ...m, planImplemented: true } : m)),
          };
        });
        void client.call('session.markPlanImplemented', { sessionId, messageId: msgId }, 10_000).catch(() => undefined);
      };
      if (sessionApprovals.length > 0) {
        markImplemented();
        openApprovalFor(sessionApprovals[0].requestId);
        return;
      }
      if (implementingPlanRef.current) return;
      implementingPlanRef.current = true;
      void (async () => {
        try {
          await client.call('session.setPlanMode', { sessionId, active: false }, 60_000);
          showToast(translate('planModeToastOff'));
          const outcome = await deliverActionPrompt(isZh ? '按此计划实施' : 'Please implement this plan');
          if (outcome === 'sent' || outcome === 'queued') {
            markImplemented();
          }
        } catch {
          showToast(translate('failed'));
        } finally {
          implementingPlanRef.current = false;
        }
      })();
    },
    [sessionId, enqueueWindowUpdate, sessionApprovals, openApprovalFor, isZh, showToast, deliverActionPrompt],
  );

  useBackIntercept(showMore, () => setShowMore(false), { modal: 'more-menu' });
  useBackIntercept(showPlanTip, () => setShowPlanTip(false), { modal: 'plan-tip' });
  useBackIntercept(showGoalTip, () => setShowGoalTip(false), { modal: 'goal-tip' });
  useBackIntercept(showSwarmTip, () => setShowSwarmTip(false), { modal: 'swarm-tip' });
  useBackIntercept(showTitleMenu, () => setShowTitleMenu(false), { modal: 'title-menu' });
  useBackIntercept(showTerm, () => setShowTerm(false), { modal: 'terminal' });
  useBackIntercept(showLive, () => setShowLive(false), { modal: 'live-screen' });
  useBackIntercept(showEnginePicker, () => setShowEnginePicker(false), { modal: 'engine-picker' });
  useBackIntercept(showRename, () => setShowRename(false), { modal: 'rename' });
  useBackIntercept(showFiles, () => setShowFiles(false), { modal: 'workspace-files' });
  useBackIntercept(showWs, () => setShowWs(false), { modal: 'workspace' });
  useBackIntercept(slashOpen, () => setSlashDismissed(input), { modal: 'slash' });
  useBackIntercept(showUsageSheet, () => setShowUsageSheet(false), { modal: 'session-usage' });
  useBackIntercept(showExport, () => setShowExport(false), { modal: 'export' });
  const planBusyRef = useRef(false);
  useBackIntercept(sttActive, stopVoiceInput, { modal: 'voice-input' });
  useBackIntercept(showApproval && !!currentApproval, () => {
    if (!planBusyRef.current) setShowApproval(false);
  }, { modal: 'approval' });

  onSessionSwitchUIResetRef.current = () => {
    const nextQueue = useRemoteStore.getState().queues[sessionId] ?? [];
    lastQueueRef.current = nextQueue;
    prevQueueLenRef.current = nextQueue.length;
    closeLightbox();
    cancelPendingOpenWorkspaceRef.current?.();
    cancelPendingOpenWorkspaceRef.current = null;
    setImageFileOpen(null);
    setTurnDiffTarget(null);
    resetApprovalUI();
    resetSidechatOnSwitch();
  };

  // ── TopRails 数据源（Goal / Worktree 合流 / 变更 / 影子 git / 塔 / 超窗 / Plan / Cron / Workflow / Background / Interrupted）──
  const activeGoal = runtime?.goal ?? null;
  const showGoalPill = !!activeGoal && !isPlan;

  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergePrecheck, setMergePrecheck] = useState<WorktreeMergePrecheckRpcResult | null>(null);
  const mergeReqSession = useRef<string | null>(null);
  const isWorktreeSession = !!session?.worktreeBranch && !effectiveArchivedView;
  const refreshMergePrecheck = useCallback((sid: string): void => {
    mergeReqSession.current = sid;
    client
      .call('worktree.mergePrecheck', { sessionId: sid })
      .then((r) => {
        if (mergeReqSession.current !== sid) return;
        const res = r as WorktreeMergePrecheckRpcResult;
        setMergePrecheck(res);
        const p = res.precheck;
        if (p) {
          const rail = deriveWorktreeMergeRail(p.entries);
          const ahead = rail?.totalAhead ?? 0;
          const merging = rail?.mergeInProgress ?? false;
          const dirty = hasDirtyWorktreeEntries(p.entries);
          const cur = useRemoteStore.getState().pendingMerge;
          useRemoteStore.setState({ pendingMerge: { ...(cur ?? {}), [sid]: { ahead, merging, dirty } } });
        }
      })
      .catch(() => {
        if (mergeReqSession.current === sid) setMergePrecheck(null);
      });
  }, []);
  useEffect(() => {
    setMergePrecheck(null);
    if (!isWorktreeSession) return;
    refreshMergePrecheck(sessionId);
  }, [sessionId, isWorktreeSession, refreshMergePrecheck]);
  useEffect(() => {
    if (messagesInvalidated === 0 || !isWorktreeSession) return;
    refreshMergePrecheck(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messagesInvalidated]);
  const mergeBar = useMemo(() => {
    const p = mergePrecheck?.precheck;
    if (!p || !isWorktreeSession) return null;
    return deriveWorktreeMergeRail(p.entries);
  }, [mergePrecheck, isWorktreeSession]);

  const wtPendingSeed = useRemoteStore((s) => (session?.worktreeBranch ? s.pendingMerge?.[sessionId] : undefined));
  const wtBadgeTone = useMemo<'conflict' | 'pending' | null>(() => {
    if (!isWorktreeSession || !wtPendingSeed) return null;
    if (wtPendingSeed.merging) return 'conflict';
    return wtPendingSeed.ahead > 0 || wtPendingSeed.dirty === true ? 'pending' : null;
  }, [isWorktreeSession, wtPendingSeed]);

  const workspaceRefreshKey = `${messagesInvalidated}|${session?.status ?? ''}`;
  // 按 sessionId 绑定变更快照：实例跨会话复用时零帧隔离，绝不把会话 A 的文件清单漏到会话 B。
  const [changesState, setChangesState] = useState<{
    sessionId: string;
    entries: RemoteSessionChangeEntry[];
    loaded: boolean;
  }>(() => ({ sessionId, entries: [], loaded: false }));
  const sessionChangesReady = changesState.sessionId === sessionId && changesState.loaded;
  const changes = useMemo(
    () => (changesState.sessionId === sessionId ? changesState.entries : []),
    [changesState, sessionId],
  );
  const [changesExternalTick, setChangesExternalTick] = useState(0);
  useEffect(() => {
    return client.onEvent((method, params) => {
      if (method !== 'session.changesInvalidated') return;
      const sid = (params as { sessionId?: unknown } | null)?.sessionId;
      if (sid !== sessionId) return;
      setChangesExternalTick((n) => n + 1);
    });
  }, [sessionId]);
  const prevShowTermForChangesRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevShowTermForChangesRef.current;
    prevShowTermForChangesRef.current = showTerm;
    if (wasOpen && !showTerm && !effectiveArchivedView && changes.length > 0) {
      setChangesExternalTick((n) => n + 1);
    }
  }, [showTerm, effectiveArchivedView, changes.length]);
  useForeground(
    () => {
      if (!effectiveArchivedView && (changes.length > 0 || showFiles)) {
        setChangesExternalTick((n) => n + 1);
      }
    },
    { enabled: !effectiveArchivedView && (changes.length > 0 || showFiles) },
  );
  const changesDismissed = useRemoteStore((s) => s.changesDismissed[sessionId]);
  const changesVisible = useMemo(
    () => resolveVisibleChanges(changes, changesDismissed, messages) !== null,
    [changes, changesDismissed, messages],
  );
  const showChangesPill = changesVisible && !effectiveArchivedView;
  const changesMountGenRef = useRef(0);
  const changesActiveSessionRef = useRef(sessionId);
  const changesArchivedRef = useRef(effectiveArchivedView);
  const changesMountedRef = useRef(true);
  changesActiveSessionRef.current = sessionId;
  changesArchivedRef.current = effectiveArchivedView;
  useEffect(() => {
    changesMountedRef.current = true;
    return () => {
      changesMountedRef.current = false;
      changesMountGenRef.current += 1;
    };
  }, []);
  const changesReqSeqRef = useRef(0);
  const changesFlightRef = useRef<{
    sessionId: string;
    mountGen: number;
    promise: Promise<{ entries: RemoteSessionChangeEntry[]; applied: boolean }>;
    pendingRefresh: boolean;
    pendingMode: ChangesListMode | null;
    pendingWaiters: Array<{
      throwOnError: boolean;
      resolve: (v: { entries: RemoteSessionChangeEntry[]; applied: boolean }) => void;
      reject: (err: unknown) => void;
    }>;
  } | null>(null);
  const fetchSessionChangesNow = useCallback(
    async (
      throwOnError = false,
      mode: ChangesListMode = 'cached',
    ): Promise<{ entries: RemoteSessionChangeEntry[]; applied: boolean }> => {
      const sid = sessionId;
      const mountGen = changesMountGenRef.current;
      const inFlight = changesFlightRef.current;
      if (inFlight && inFlight.sessionId === sid && inFlight.mountGen === mountGen) {
        inFlight.pendingRefresh = true;
        inFlight.pendingMode = mergeChangesListMode(inFlight.pendingMode, mode);
        if (!throwOnError) return inFlight.promise;
        return new Promise<{ entries: RemoteSessionChangeEntry[]; applied: boolean }>((resolve, reject) => {
          inFlight.pendingWaiters.push({ throwOnError: true, resolve, reject });
        });
      }
      const req = ++changesReqSeqRef.current;
      const flight = {
        sessionId: sid,
        mountGen,
        pendingRefresh: false,
        pendingMode: null as ChangesListMode | null,
        pendingWaiters: [] as Array<{
          throwOnError: boolean;
          resolve: (v: { entries: RemoteSessionChangeEntry[]; applied: boolean }) => void;
          reject: (err: unknown) => void;
        }>,
        promise: Promise.resolve({ entries: [] as RemoteSessionChangeEntry[], applied: false }),
      };
      flight.promise = (async () => {
        try {
          const entries = await client.call<RemoteSessionChangeEntry[]>(
            'session.changesList',
            {
              sessionId: sid,
              ...(mode !== 'cached' ? { mode } : {}),
              ...(mode === 'safetyGate' ? { fresh: true } : {}),
            },
            30_000,
          );
          if (mountGen !== changesMountGenRef.current || req !== changesReqSeqRef.current) {
            return { entries: [], applied: false };
          }
          const safe = Array.isArray(entries) ? entries : [];
          if (Array.isArray(entries)) {
            setChangesState({ sessionId: sid, entries: safe, loaded: true });
          }
          return { entries: safe, applied: true };
        } catch (err) {
          if (throwOnError && mountGen === changesMountGenRef.current && req === changesReqSeqRef.current) throw err;
          return { entries: [], applied: false };
        } finally {
          if (changesFlightRef.current === flight) {
            const rerun = flight.pendingRefresh;
            const waiters = flight.pendingWaiters;
            flight.pendingWaiters = [];
            changesFlightRef.current = null;
            const stillValid =
              changesMountedRef.current &&
              !changesArchivedRef.current &&
              changesActiveSessionRef.current === sid &&
              changesMountGenRef.current === mountGen;
            if (rerun && stillValid) {
              const needThrow = waiters.some((w) => w.throwOnError);
              const nextMode = flight.pendingMode ?? 'cached';
              const nextP = fetchSessionChangesNow(needThrow, nextMode);
              nextP.then(
                (res) => {
                  for (const w of waiters) w.resolve(res);
                },
                (err) => {
                  for (const w of waiters) {
                    if (w.throwOnError) w.reject(err);
                    else w.resolve({ entries: [], applied: false });
                  }
                },
              );
            } else {
              for (const w of waiters) w.resolve({ entries: [], applied: false });
            }
          }
        }
      })();
      changesFlightRef.current = flight;
      return flight.promise;
    },
    [sessionId],
  );
  const requestChangesRefresh = useCallback(() => fetchSessionChangesNow(true, 'safetyGate'), [fetchSessionChangesNow]);
  useEffect(() => {
    changesMountGenRef.current += 1;
    changesFlightRef.current = null;
    if (effectiveArchivedView) {
      changesReqSeqRef.current += 1;
      setChangesState({ sessionId, entries: [], loaded: true });
    }
  }, [sessionId, effectiveArchivedView]);
  useEffect(() => {
    if (effectiveArchivedView) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    // 自动挂载 / status / messagesInvalidated 刷新走 cached 单飞缓存；
    // 被动外部刷新走 revalidate；手动下拉刷新走 safetyGate（fresh:true）。
    void fetchSessionChangesNow(false, 'cached');
    CHANGES_SETTLE_DELAYS_MS.forEach((delay) =>
      timers.push(setTimeout(() => void fetchSessionChangesNow(false, 'cached'), delay)),
    );
    return () => {
      // 同会话 workspaceRefreshKey 变更只清理 settle timers，绝不递增失效代次（否则会杀死在途 trailing 补拉）。
      timers.forEach(clearTimeout);
    };
  }, [sessionId, workspaceRefreshKey, effectiveArchivedView, fetchSessionChangesNow]);
  // 外部提交/重置信号（终端关闭、回前台、Worktree 快捷提交/合流、changesInvalidated）：单拍 revalidate。
  const prevChangesExtRef = useRef({ sessionId, tick: changesExternalTick });
  useEffect(() => {
    const prev = prevChangesExtRef.current;
    prevChangesExtRef.current = { sessionId, tick: changesExternalTick };
    if (effectiveArchivedView || prev.sessionId !== sessionId || prev.tick === changesExternalTick) return;
    void fetchSessionChangesNow(false, 'revalidate');
  }, [sessionId, changesExternalTick, effectiveArchivedView, fetchSessionChangesNow]);

  const shadowRefusalDismissed = useRemoteStore((s) => s.shadowRefusalDismissed[sessionId]);
  const shadowRefusal =
    runtime?.shadowRefusal && shadowRefusalSignature(runtime.shadowRefusal) !== shadowRefusalDismissed
      ? runtime.shadowRefusal
      : null;
  const showShadowRefusalPill = !!shadowRefusal && !effectiveArchivedView;

  const towerActive = runtime?.tower === true;
  const towerSnapshot = runtime?.towerSnapshot;
  const towerCapable = runtime?.capabilities?.tower === true;
  const towerView = useTowerPillView(sessionId, towerActive, towerSnapshot, runtime?.towerRunning ?? 0);
  const showTowerPill = !!towerView && !effectiveArchivedView;

  const swarmSnapshot = runtime?.swarmSnapshot;
  const swarmView = useSwarmPillView(sessionId, swarmSnapshot, runtime?.swarmRunning ?? 0);
  const showSwarmPill = !!swarmView && !effectiveArchivedView;
  const swarmRefreshSeqRef = useRef(0);
  useEffect(() => {
    swarmRefreshSeqRef.current += 1;
  }, [sessionId]);
  const refreshSwarmSnapshot = useCallback(async () => {
    const reqSeq = ++swarmRefreshSeqRef.current;
    const reqSessionId = sessionId;
    const expectedPushGen = getRuntimePushGen(reqSessionId);
    const startMeta = useRemoteStore.getState().sessions.find((s) => s.id === reqSessionId);
    const startEngine = startMeta?.engine;
    const startSlot = startMeta?.antigravityAccountSlot;
    const snap = await client.call<unknown>('session.swarmSnapshot', { sessionId: reqSessionId }, 30_000);
    if (!isSwarmSnapshot(snap)) return;
    if (swarmRefreshSeqRef.current !== reqSeq) return;
    if (getRuntimePushGen(reqSessionId) !== expectedPushGen) return;
    const state = useRemoteStore.getState();
    const curMeta = state.sessions.find((s) => s.id === reqSessionId);
    if (!curMeta || curMeta.engine !== startEngine || curMeta.antigravityAccountSlot !== startSlot) return;
    const cur = state.runtimeBySession[reqSessionId];
    if (!cur) return;
    if (snap.status === 'not-initialized') {
      if (reqSessionId in state.swarmDismissed) state.dismissSwarm(reqSessionId, '');
      if (!cur.swarmSnapshot) return;
    }
    if (cur.swarmSnapshot && snap.readAt < cur.swarmSnapshot.readAt) return;
    setRuntime(reqSessionId, { ...cur, swarmSnapshot: snap }, { expectedPushGen });
  }, [sessionId, setRuntime]);

  const ctxOverflow = useContextOverflowView(sessionId, runtime?.usage);
  const showCtxOverflowPill = !!ctxOverflow && !effectiveArchivedView;

  const planDismissed = useRemoteStore((s) => s.planDismissed[sessionId]);
  const sessionRunning = session?.status === 'running' || session?.status === 'awaiting';
  const visiblePlan = useMemo(
    () => resolveVisiblePlan(messages, sessionRunning, planDismissed),
    [messages, sessionRunning, planDismissed],
  );
  const showPlanPill = visiblePlan !== null && !effectiveArchivedView;

  const cronRail = useCronRailView(sessionId);
  const [cronSheetVisibility, setCronSheetVisibility] = useState<{ sessionId: string | null; visible: boolean }>({
    sessionId: null,
    visible: false,
  });
  const handleCronSheetVisibility = useCallback((visible: boolean) => {
    setCronSheetVisibility({ sessionId, visible });
  }, [sessionId]);
  const workflowDismissed = useRemoteStore((s) => s.workflowDismissed[sessionId]);
  const workflowHasWorkflow = useMemo(
    () => resolveVisibleWorkflowRail(computeWorkflowRailState(msgWindow.items), workflowDismissed) !== null,
    [msgWindow.items, workflowDismissed],
  );
  const backgroundRailDismissed = useRemoteStore((s) => s.backgroundRailDismissed[sessionId]);
  const xagentBridge = useMobileXAgentBridge({
    sessionId,
    text: input,
    hasDraft: hasComposerActivity,
    paused: effectiveArchivedView || !session,
    runtimeAskCount: runtime?.xagentAskReturnCount,
    defaultReturnMode: settings?.xagent?.defaultReturnMode,
  });
  const xagentAskReturnCount = effectiveArchivedView ? 0 : xagentBridge.askReturnCount;
  const backgroundHasTasks = useBackgroundRailVisible({
    sessionId,
    tasks: runtime?.backgroundTasks,
    hasEngineLedger: runtime?.hasEngineBackgroundLedger,
    messages: msgWindow.items,
    bg: runtime?.bg,
    dismissed: backgroundRailDismissed,
    askReturnCount: xagentAskReturnCount,
    askReturnKey: effectiveArchivedView ? null : xagentBridge.askReturnKey,
  });

  // ── 展示列表与回合折叠管线（必须在早退分支之前）──
  const echo = useLiveStreamMessages(sessionId, messages, { enabled: tailLoaded && !effectiveArchivedView });
  const baseMessages = echo.base;
  const liveThinking = echo.liveThinking;
  const liveText = echo.live;
  const shown = useMemo(() => {
    const rawId = (id: string): string =>
      id.startsWith('steer-') ? id.slice(6) : id.startsWith('disp-') ? id.slice(5) : id;
    const baseIds = new Set(baseMessages.map((m) => m.id));
    const visiblePending = pending.filter((p) => !baseIds.has(p.id) && !baseIds.has(rawId(p.id)));
    const steerPending = visiblePending.filter((p) => p.id.startsWith('steer-'));
    const promptPending = visiblePending.filter((p) => !p.id.startsWith('steer-'));
    const liveTail = [
      ...(liveThinking ? [liveThinking] : []),
      ...(liveText ? [liveText] : []),
    ];
    if (liveTail.length === 0) return [...baseMessages, ...steerPending, ...promptPending];
    const anchor = liveText ?? liveThinking!;
    const liveTurnClosedInBase =
      baseMessages.some((m) => (m.kind === 'turn_end' || m.kind === 'user') && m.turnId === anchor.turnId) ||
      baseMessages.some((m) => m.turnId > anchor.turnId) ||
      (liveText !== null &&
        echo.streamEnded &&
        (baseMessages.some((m) => m.turnId === liveText.turnId) ||
          promptPending.some((p) => p.createdAt > liveText.createdAt)));
    if (liveTurnClosedInBase) return [...baseMessages, ...steerPending, ...liveTail, ...promptPending];
    return [...baseMessages, ...steerPending, ...promptPending, ...liveTail];
  }, [baseMessages, pending, liveThinking, liveText, echo.streamEnded]);

  const closeTitleMenu = useCallback(() => setShowTitleMenu(false), [setShowTitleMenu]);
  const closeApproval = useCallback(() => setShowApproval(false), []);
  const hasUnimplementedPlanDoc = useMemo(
    () => shown.some((m) => m.kind === 'text' && m.planDoc && !m.streaming && !m.planImplemented),
    [shown],
  );
  const {
    isolateSheetOpen,
    setIsolateSheetOpen,
    menuPrecheck,
    menuPrecheckLoading,
    planWorktreeEligible,
    planIsolateBusy,
    openIsolateSheet,
    onBranchSuccess,
    implementPlanDocInWorktree,
    implementApprovalPlanInWorktree,
  } = useWorktreeIsolateAction({
    sessionId,
    session,
    connState,
    messages: shown,
    effectiveArchivedView,
    showTitleMenu,
    showApproval,
    showTerm,
    currentApproval,
    hasUnimplementedPlanDoc,
    workspaceRefreshKey,
    showToast,
    onCloseTitleMenu: closeTitleMenu,
    onCloseApproval: closeApproval,
  });
  planBusyRef.current = planIsolateBusy;

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (jumpLockRef.current.active) return;
    if (stickToBottomRef.current && !touchActiveRef.current && !userInterruptRef.current && !upwardGestureRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, sending, enqueuing, turnBusy]);

  const tailState = useMemo(() => ({ open: hasInFlightTurn(shown) }), [shown]);

  const repaintScrollStrip = useCallback((): void => {
    const el = listRef.current;
    if (!el) return;
    el.style.opacity = '0.999';
    requestAnimationFrame(() => {
      if (listRef.current === el) el.style.opacity = '';
    });
  }, [listRef]);

  const missingUserImageIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of shown) {
      if (m.kind === 'user' && m.imageCount && !previews[m.id]?.length && !userImages[m.id]?.length) ids.push(m.id);
    }
    return ids;
  }, [shown, previews, userImages]);
  useEffect(() => {
    if (connState !== 'ready' || missingUserImageIds.length === 0) return;
    void loadUserImages(missingUserImageIds);
  }, [connState, missingUserImageIds, loadUserImages]);

  const items = useMemo(
    () =>
      buildRenderItems(shown, {
        taskRunSettled,
        goalActive: activeGoal?.status === 'active',
        retryPending: !!runtime?.retry && runtime.retry.phase !== 'exhausted',
        allowTaskRunFold: !msgWindow.gap,
        turnActive: turnActiveOf(session?.status),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shown, taskRunSettled, activeGoal?.status, runtime?.retry, msgWindow.gap, session?.status],
  );
  countVisibleItemsRef.current = (w: MessageWindow): number =>
    buildRenderItems(w.items, {
      taskRunSettled,
      goalActive: activeGoal?.status === 'active',
      retryPending: !!runtime?.retry && runtime.retry.phase !== 'exhausted',
      allowTaskRunFold: !w.gap,
      turnActive: turnActiveOf(session?.status),
    }).length;

  const tailVisible = useMemo(
      () =>
        shouldShowTailIndicator(shown, {
          status: session?.status,
          turnBusy,
          sending,
          enqueuing,
          tailLoaded,
          itemCount: items.length,
        }),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [shown, session?.status, turnBusy, sending, enqueuing, tailLoaded, items.length],
    ),
    tailLabel = enqueuing ? t('queueingTail') : sending ? t('dispatchingTail') : 'Working',
    tailVis = useEnterLeave(tailVisible, 50);
  const prevTailRef = useRef({ open: tailState.open, visible: tailVisible });
  useLayoutEffect(() => {
    const tailClosed = prevTailRef.current.open && !tailState.open;
    const indicatorGone = prevTailRef.current.visible && !tailVisible;
    prevTailRef.current = { open: tailState.open, visible: tailVisible };
    if (tailClosed || indicatorGone) repaintScrollStrip();
  }, [tailVisible, tailState.open, repaintScrollStrip]);

  const gapAnchorKey = useMemo(() => findGapAnchorKey(items, msgWindow), [items, msgWindow]);
  gapAnchorKeyRef.current = gapAnchorKey;

  const turnTexts = useTurnTexts(messages);
  const turnConclusions = useMemo(() => buildTurnConclusions(messages), [messages]);
  const turnMetrics = useMemo(() => summarizeTurnMetrics(messages), [messages]);
  const fetchTurnChangesSummary = useCallback(
    (sid: string) =>
      client.call<TurnChangesSummaryResult | null>('session.turnChangesSummary', { sessionId: sid }, 15_000),
    [],
  );
  const turnPromptIds = useMobileTurnPromptIds(
    session,
    msgWindow,
    changesExternalTick,
    connState === 'ready' ? fetchTurnChangesSummary : undefined,
  );
  const [turnDiffTarget, setTurnDiffTarget] = useState<MobileTurnDiffTarget | null>(null);
  const handleOpenTurnChangeDiff = useCallback(
    (target: { messageId: string; path: string }) => setTurnDiffTarget({ sessionId, ...target }),
    [sessionId],
  );
  const handleCloseTurnChangeDiff = useCallback(() => setTurnDiffTarget(null), []);
  const turnCosts = useTurnCosts(sessionId, messages);
  const preSwitchErrorIds = usePreSwitchErrorIds(messages);

  const [missingGraceOver, setMissingGraceOver] = useState(false);
  const [missingNote, setMissingNote] = useState<string | null>(null);
  useEffect(() => {
    setMissingGraceOver(false);
    setMissingNote(null);
    if (session || !listLoaded) return;
    const timer = setTimeout(() => {
      setMissingGraceOver(true);
      client
        .call<SessionLocateResult>('session.locate', { sessionId }, 10_000)
        .then((r) => {
          if (r.found && r.reason === 'archived') setMissingNote(t('archivedOnDesktop'));
          else if (r.found && r.reason) setMissingNote(t('unsupportedOnMobile'));
        })
        .catch(() => undefined);
    }, 4000);
    return () => clearTimeout(timer);
  }, [session, listLoaded, sessionId]);

  const handleOpenFileRef = useCallback(
    (path: string): void => {
      cancelPendingOpenWorkspaceRef.current?.();
      cancelPendingOpenWorkspaceRef.current = null;
      const imgPath = resolveImageFileTargetPath(path);
      if (imgPath) {
        haptics.impact('light');
        imageFileNonceRef.current += 1;
        setImageFileOpen({ sessionId, path: imgPath, nonce: imageFileNonceRef.current });
        return;
      }
      void openFileRefPreview(path);
    },
    [openFileRefPreview, sessionId],
  );
  const canOpenFileRef = session?.chatMode === 'work' && !effectiveArchivedView ? handleOpenFileRef : undefined;
  const activeImageFileTarget =
    imageFileOpen && imageFileOpen.sessionId === sessionId && !effectiveArchivedView ? imageFileOpen : null;
  const onBusyUndoClick = useCallback(() => showToast(translate('undoBusyToast')), [showToast]);
  const userPreviews = useCallback((id: string) => previews[id] ?? userImages[id], [previews, userImages]);
  const canUndo = !effectiveArchivedView && !busy && !undoing;
  const bgActive = hasActiveBackgroundWork(runtime?.bg, runtime?.backgroundTasks);
  const planActionBusy =
    sending ||
    Boolean(dispatching[sessionId]) ||
    session?.status === 'running' ||
    session?.status === 'starting' ||
    planIsolateBusy;

  const activeRetry = effectiveArchivedView ? undefined : runtime?.retry;
  const activeRetryCardId = useMemo(
    () => findActiveRetryCardId(shown, activeRetry),
    [shown, activeRetry],
  );
  const handleRetryNow = useCallback(() => {
    if (effectiveArchivedView) return;
    void client
      .call<{ triggered?: boolean }>('session.retryNow', { sessionId })
      .then((res) => {
        if (res?.triggered) return;
        showToast(t('errorRetryNowUnavailable'));
        const expectedPushGen = getRuntimePushGen(sessionId);
        void client
          .call<SessionRuntimeView>('session.getRuntime', { sessionId })
          .then((rt) => {
            if (rt) setRuntime(sessionId, normalizeMobileRuntimeRetry(rt), { expectedPushGen });
          })
          .catch(() => undefined);
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err));
      });
  }, [effectiveArchivedView, sessionId, showToast, t, setRuntime]);
  const handleCancelRetry = useCallback(() => {
    if (effectiveArchivedView) return;
    void client.call('session.retryCancel', { sessionId }).catch((err) => {
      showToast(err instanceof Error ? err.message : String(err));
    });
  }, [effectiveArchivedView, sessionId, showToast]);
  const handleContinueErrorTurn = useCallback(() => {
    if (effectiveArchivedView) return;
    void client
      .call<{ continued?: boolean }>('session.continue', { sessionId })
      .then((res) => {
        if (!res?.continued) return deliverActionPrompt(t('errorRetryContinuePrompt'));
        return undefined;
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err));
      });
  }, [effectiveArchivedView, sessionId, deliverActionPrompt, t, showToast]);

  const streamCtx = useMemo<StreamRenderContext>(
    () => ({
      sessionEngine: session?.engine,
      sessionModelId: session?.modelId,
      turnTexts,
      turnConclusions,
      turnMetrics,
      turnPromptIds,
      onOpenTurnChangeDiff: handleOpenTurnChangeDiff,
      turnCosts,
      onToast: showToast,
      onOpenApproval: openApprovalFor,
      onCopyUserPrompt: handleCopyQuestion,
      onRequestUndo: handleRequestUndo,
      canUndo,
      onBusyUndoClick,
      onImplementPlan: effectiveArchivedView ? undefined : handleImplementPlan,
      onImplementPlanInWorktree: planWorktreeEligible ? implementPlanDocInWorktree : undefined,
      onCritiquePlan:
        !effectiveArchivedView && session?.readOnlyPolicy?.allowWriteControlOps !== false
          ? (msgId, planText) => openPlanCritique(msgId, planText, () => setRaceFireOpen(true))
          : undefined,
      planWorktreeBusy: planIsolateBusy,
      planActionBusy,
      canReviewPlan: !effectiveArchivedView && session?.readOnlyPolicy?.allowWriteControlOps !== false,
      allowWriteControlOps: session?.readOnlyPolicy?.allowWriteControlOps !== false,
      onOpenFileRef: canOpenFileRef,
      onOpenSelection: openSelectionView,
      busy,
      awaiting,
      bgActive,
      userPreviews,
      onOpenLightbox: openLightbox,
      renderToolCall: renderToolStandalone,
      // 折叠默认值：本会话当前引擎 × 手机端独立开关（桌面 verboseTranscript 不参与）。
      fold: foldDefaults(resolveFoldProfile(mobileVerboseTranscript, session?.engine), 'mobile'),
      activeRetry,
      activeRetryCardId,
      preSwitchErrorIds,
      onRetryNow: effectiveArchivedView ? undefined : handleRetryNow,
      onCancelRetry: effectiveArchivedView ? undefined : handleCancelRetry,
      onContinueErrorTurn: effectiveArchivedView ? undefined : handleContinueErrorTurn,
    }),
    [
      session?.engine,
      session?.modelId,
      turnTexts,
      turnConclusions,
      turnMetrics,
      turnPromptIds,
      handleOpenTurnChangeDiff,
      turnCosts,
      preSwitchErrorIds,
      showToast,
      openApprovalFor,
      handleCopyQuestion,
      handleRequestUndo,
      canUndo,
      onBusyUndoClick,
      effectiveArchivedView,
      handleImplementPlan,
      planWorktreeEligible,
      implementPlanDocInWorktree,
      openPlanCritique,
      setRaceFireOpen,
      planIsolateBusy,
      planActionBusy,
      session?.readOnlyPolicy?.allowWriteControlOps,
      canOpenFileRef,
      openSelectionView,
      busy,
      awaiting,
      bgActive,
      userPreviews,
      openLightbox,
      mobileVerboseTranscript,
      activeRetry,
      activeRetryCardId,
      handleRetryNow,
      handleCancelRetry,
      handleContinueErrorTurn,
    ],
  );

  // ── 输入框上方行条栈（顺序 = @shared/topRailsRegistry.MOBILE_TOP_RAIL_ORDER · 契约 80 / 443 / 492）──
  const interruptedResume = useInterruptedResumeView(sessionId, session?.interrupted, busy || effectiveArchivedView);
  const sessionLinkLoopVisible = useMobileSessionLinkLoopVisible(sessionId);
  const railSlots: RailSlot[] = buildMobileRailSlots({
    merge: {
      active: !!mergeBar,
      render: (separator) =>
        mergeBar ? (
          <WorktreeMergePill
            mergeBar={mergeBar}
            separator={separator}
            onOpen={() => {
              haptics.impact('light');
              setMergeOpen(true);
            }}
          />
        ) : null,
    },
    cron: {
      active: !!cronRail || (cronSheetVisibility.visible && cronSheetVisibility.sessionId === sessionId),
      render: (separator) => (
        <CronRail key={sessionId} sessionId={sessionId} separator={separator} onSheetVisibilityChange={handleCronSheetVisibility} />
      ),
    },
    queue: {
      active: queueVis.mounted,
      render: (separator) => (
        <QueueRailPill
          separator={separator}
          leaving={queueVis.leaving}
          queueBump={queueBump}
          queueExpanded={queueExpanded}
          onToggleExpand={() => (haptics.impact('light'), setQueueExpanded((v) => !v))}
          shownQueue={shownQueue}
          displayQueue={displayQueue}
          leavingIds={leavingIds}
          curQueueIds={curQueueIds}
          dispatchedIdsRef={dispatchedIdsRef}
          steeringId={steeringId}
          cancellingId={cancellingId}
          steerCancelCapable={steerCancelCapable}
          dragIndex={dragIndex}
          dragDy={dragDy}
          rowRefs={rowRefs}
          onGripTouchStart={onGripTouchStart}
          onQueueTouchMove={onQueueTouchMove}
          onQueueTouchEnd={onQueueTouchEnd}
          onQueueTouchCancel={onQueueTouchCancel}
          onCancelQueuedItem={(q) => void cancelQueuedItem(q)}
          onSteerQueuedItem={(q) => void steerQueuedItem(q)}
          onEditQueuedItem={(q) => {
            if (q.webDebugCard) {
              showToast(t('desktopSelectionEditBlocked'));
              return;
            }
            editQueuedItem(q);
          }}
          onDeleteQueuedItem={(q) => void deleteQueuedItem(q)}
        />
      ),
    },
    plan: {
      active: showPlanPill,
      render: (separator) => (
        <PlanWidget sessionId={sessionId} messages={messages} running={sessionRunning} separator={separator} />
      ),
    },
    race: {
      active: hasRace,
      render: (separator) => (
        <MobileRaceStatusPill sessionId={sessionId} separator={separator} onOpenFile={canOpenFileRef} />
      ),
    },
    workflow: {
      active: workflowHasWorkflow,
      render: (separator) => (
        <WorkflowRailPill
          sessionId={sessionId}
          messages={msgWindow.items}
          separator={separator}
          onLocate={(msgId) => {
            void handleJumpToTurn(msgId, 'center');
          }}
        />
      ),
    },
    background: {
      active: backgroundHasTasks,
      render: (separator) => (
        <BackgroundRailPill
          sessionId={sessionId}
          messages={msgWindow.items}
          tasks={runtime?.backgroundTasks}
          hasEngineLedger={runtime?.hasEngineBackgroundLedger}
          bg={runtime?.bg}
          askReturnCount={xagentAskReturnCount}
          askReturnKey={effectiveArchivedView ? null : xagentBridge.askReturnKey}
          askReturnDispatching={xagentBridge.askReturnDispatching}
          onDispatchAskReturn={xagentBridge.dispatchAskReturn}
          separator={separator}
          onLocate={(msgId) => void handleJumpToTurn(msgId, 'center')}
        />
      ),
    },
    goal: {
      active: showGoalPill,
      render: (separator) => (
        <GoalStatusPill
          sessionId={sessionId}
          separator={separator}
          onEdit={(objective) => {
            setInput(appendDraftText(useRemoteStore.getState().drafts[sessionId] ?? '', objective));
            onXAgentSpecChange(undefined);
            setXagentOpen(false);
            if (goalCapable) setGoalMode(true);
            setTimeout(() => {
              const textarea = inputRef.current;
              if (textarea) {
                textarea.focus();
                textarea.setSelectionRange(objective.length, objective.length);
              }
            }, 50);
          }}
        />
      ),
    },
    live: {
      active: showLivePill,
      render: (separator) => (
        <LiveScreenPill sessionId={sessionId} separator={separator} onOpen={() => setShowLive(true)} />
      ),
    },
    tower: {
      active: showTowerPill,
      render: (separator) => (
        <TowerPill
          sessionId={sessionId}
          tower={towerActive}
          snapshot={towerSnapshot}
          runningMembers={runtime?.towerRunning ?? 0}
          onReport={() => {
            void deliverActionPrompt('Report the current tower status: call TowerStatus and give a compact summary.');
          }}
          onTeardown={() => {
            void deliverActionPrompt('Tear down the tower: call TowerTeardown and report what it did. It refuses to destroy dirty worktrees unless forced.');
          }}
          onLoadInbox={() =>
            client.call<RemoteTowerInboxView>('session.towerInbox', { sessionId }, 30_000)
          }
          onRefresh={async () => {
            const snap = await client.call<RemoteTowerSnapshot>('session.towerSnapshot', { sessionId }, 30_000);
            const cur = useRemoteStore.getState().runtimeBySession[sessionId];
            if (cur) setRuntime(sessionId, { ...cur, towerSnapshot: snap });
          }}
          separator={separator}
        />
      ),
    },
    swarm: {
      active: showSwarmPill,
      render: (separator) => (
        <SwarmPill
          sessionId={sessionId}
          snapshot={swarmSnapshot}
          runningMembers={runtime?.swarmRunning ?? 0}
          onRefresh={refreshSwarmSnapshot}
          onLoadBoard={() => client.call<RemoteSwarmBoardView>('session.swarmBoard', { sessionId }, 30_000)}
          onLoadTranscript={(agentId) =>
            client.call<WorkflowAgentTranscript>(
              'session.workflowTranscript',
              { sessionId, messageId: 'swarm-board', agentId },
              30_000,
            )
          }
          onOpenFileRef={canOpenFileRef}
          separator={separator}
        />
      ),
    },
    shadow: {
      active: showShadowRefusalPill && !!shadowRefusal,
      render: (separator) =>
        shadowRefusal ? <ShadowGitPill sessionId={sessionId} refusal={shadowRefusal} separator={separator} /> : null,
    },
    ctx: {
      active: showCtxOverflowPill && !!ctxOverflow,
      render: (separator) =>
        ctxOverflow ? (
          <ContextOverflowPill sessionId={sessionId} used={ctxOverflow.used} size={ctxOverflow.size} separator={separator} />
        ) : null,
    },
    changes: {
      active: showChangesPill,
      render: (separator) => (
        <ChangesStatusPill
          sessionId={sessionId}
          entries={changes}
          messages={messages}
          separator={separator}
          onOpen={() => {
            cancelPendingOpenWorkspaceRef.current?.();
            cancelPendingOpenWorkspaceRef.current = null;
            void openChangesSheet();
          }}
        />
      ),
    },
    interrupted: {
      active: !!interruptedResume,
      render: (separator) =>
        interruptedResume ? (
          <InterruptedResumePill sessionId={sessionId} interruptedAt={interruptedResume.at} separator={separator} />
        ) : null,
    },
    sessionLink: {
      active: sessionLinkLoopVisible,
      render: (separator) => <SessionLinkLoopPill sessionId={sessionId} separator={separator} />,
    },
  });
  const railsVis = useEnterLeave(anyRailSlotActive(railSlots), 200);

  if (!listLoaded) {
    return (
      <div className="view-enter flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        <div className="hero-in">
          <BrandHero size={56} />
        </div>
        <span className="hero-in text-[12px]" style={{ animationDelay: '120ms' }}>
          {connState === 'ready' ? t('connSyncingSessions') : t('connWaitingDesktop')}
        </span>
      </div>
    );
  }

  if (!session) {
    return (
      <div key={missingGraceOver ? 'gone' : 'sync'} className="view-enter flex h-full flex-col items-center justify-center gap-3" style={{ color: 'var(--ink-faint)' }}>
        {missingGraceOver ? (
          <>
            <span className="text-[13px]">{missingNote ?? t('sessionNotFound')}</span>
            <button onClick={() => (location.hash = '#home')} className="rounded-lg border border-line bg-bg px-3 py-1.5 text-[12px] text-ink-soft shadow-sm hover:bg-bg-hover">
              {t('backToHome')}
            </button>
          </>
        ) : (
          <>
            <div className="hero-in">
              <BrandHero size={56} />
            </div>
            <span className="hero-in text-[12px]" style={{ animationDelay: '120ms' }}>
              {t('loading')}
            </span>
          </>
        )}
      </div>
    );
  }

  const topRailsNode = railsVis.mounted ? (
    <div
      className={`mb-1.5 empty:hidden overflow-hidden rounded-[18px] backdrop-blur-xl ${railsVis.leaving ? 'rail-out' : 'rail-in'}`}
      style={{
        border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)',
        background: 'color-mix(in srgb, var(--bg-panel) 35%, transparent)',
        boxShadow: '0 2px 12px rgba(0,0,0,0.04)',
        pointerEvents: railsVis.leaving ? 'none' : undefined,
      }}
    >
      <RailStack slots={railSlots} />
    </div>
  ) : null;

  const usedReactKeys = new Set<string>();

  return (
    <div data-testid="mobile-session-page" className="flex h-full flex-col">
      <SessionHeader
        session={session}
        dshModeLabel={dshModeLabel}
        wtBadgeTone={wtBadgeTone}
        sessionCronsCount={sessionCrons.length}
        busy={busy}
        sending={sending}
        enqueuing={enqueuing}
        engineStarting={engineStarting}
        busyLabel={busyLabel}
        runtime={runtime}
        connState={connState}
        effectiveArchivedView={effectiveArchivedView}
        manualSyncing={manualSyncing}
        syncState={syncState}
        isZh={isZh}
        titleBtnRef={titleBtnRef}
        onReturn={returnFromSession}
        onOpenTitleMenu={() => {
          haptics.impact('light');
          setShowTitleMenu(true);
        }}
        onOpenMerge={() => {
          haptics.impact('light');
          setMergeOpen(true);
        }}
        onOpenCron={() => {
          haptics.impact('light');
          setCronInitialCreate(false);
          setShowCron(true);
        }}
        onOpenExport={() => {
          haptics.impact('light');
          setShowExport(true);
        }}
        onManualRefresh={() => void handleManualRefresh()}
      />

      <div className="relative flex min-h-0 min-w-0 w-full flex-1 flex-col">
        <div className="relative min-h-0 min-w-0 w-full flex-1">
          {syncVis.mounted && (
            <div className={`pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center px-4 ${syncVis.leaving ? 'sync-pill-out' : 'sync-pill-in'}`}>
              {shownSyncState === 'error' ? (
                <button
                  onClick={() => void syncForeground()}
                  className="pointer-events-auto flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] shadow-lg"
                  style={{
                    border: '1px solid var(--warn)',
                    background: 'var(--bg-panel)',
                    color: 'var(--ink)',
                  }}
                >
                  <span style={{ color: 'var(--warn)' }}>!</span>
                  {isZh ? '同步未完成 · 点此重试' : 'Sync incomplete · Tap to retry'}
                </button>
              ) : (
                <div
                  className="pointer-events-none flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] shadow-lg"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                >
                  <BrandSpinner size={11} color="var(--accent)" />
                  {isZh ? (connState === 'ready' ? '正在同步最新内容…' : '正在重新连接…') : connState === 'ready' ? 'Syncing latest…' : 'Reconnecting…'}
                </div>
              )}
            </div>
          )}
          <div
            ref={listRef}
            data-session-scroll=""
            onScroll={onListScroll}
            onPointerDown={onListUserIntent}
            onWheel={onListWheel}
            className="session-scroll no-scrollbar h-full overflow-y-auto overflow-x-hidden px-4 pt-2.5 pb-3"
            style={{
              WebkitMaskImage: hasScrolledTop
                ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
                : undefined,
              maskImage: hasScrolledTop
                ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 100%)'
                : undefined,
            }}
          >
            <div ref={contentRef} className={`space-y-2 ${items.length === 0 ? 'flex min-h-full flex-col items-center justify-center' : ''}`}>
              {tailLoaded && hasOlderMessages(msgWindow) && (
                <div className="history-loader-in flex justify-center py-1">
                  <button
                    onClick={() => void loadOlder({ manual: true })}
                    disabled={loadingOlder}
                    className="flex min-h-[26px] items-center gap-1.5 rounded-full px-3 py-1 text-[11px] leading-[16px]"
                    style={{
                      color: loadingOlder ? 'var(--ink-soft)' : 'var(--ink-faint)',
                      background: 'var(--bg-panel)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    {loadingOlder ? (
                      <>
                        <BrandSpinner size={11} color="var(--accent)" /> {t('loadingHistory')}
                      </>
                    ) : (
                      <span>{t('loadEarlierHint')}</span>
                    )}
                  </button>
                </div>
              )}
              {items.length === 0 ? (
                tailLoaded ? (
                  <div className="flex flex-col items-center justify-center gap-4 py-8">
                    <div className="hero-in">
                      <BrandHero size={64} />
                    </div>
                    <div className="hero-in flex flex-col items-center gap-1.5" style={{ animationDelay: '120ms' }}>
                      <span className="text-[14px] font-medium leading-[20px] text-ink-soft">
                        {session.status === 'starting' ? (isZh ? '引擎后台启动中' : 'Engine starting in background') : isZh ? '发送第一条消息开始对话' : 'Send a message to start chat'}
                      </span>
                      <span className="text-[11.5px] leading-[16px] text-ink-faint">
                        {session.status === 'starting' ? (isZh ? '就绪后自动投递，可先输入内容' : 'Will deliver once ready') : isZh ? '手机发送 · 桌面同步执行' : 'Sent from mobile · Executed on desktop'}
                      </span>
                    </div>
                  </div>
                ) : initialLoadError ? (
                  <div
                    role="alert"
                    data-testid="session-initial-load-error"
                    className="flex max-w-[300px] flex-col items-center justify-center gap-3 px-6 py-8 text-center"
                  >
                    <AlertTriangle size={24} className="text-warn" aria-hidden="true" />
                    <div className="flex flex-col items-center gap-1">
                      <span className="text-[14px] font-medium leading-[20px] text-ink">
                        {t('messagesLoadDegradedTitle')}
                      </span>
                      <span className="text-[12px] leading-[18px] text-ink-soft">
                        {t(initialLoadError === 'degraded' ? 'messagesLoadDegradedHint' : 'messagesLoadUnstableHint')}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void startInitialLoad()}
                      className="flex h-8 items-center gap-1.5 rounded-full bg-bg-panel px-4 text-[12px] font-medium text-ink transition-colors active:bg-bg-hover"
                    >
                      <RotateCw size={12} aria-hidden="true" />
                      <span>{t('retry')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-2 py-8 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                    <BrandSpinner size={32} color="var(--brand-star)" />
                    <span>{t('loading')}</span>
                  </div>
                )
              ) : (
                <StreamRenderCtxContext.Provider value={streamCtx}>
                  <div key={`${sessionId}-${tailLoaded}`} className="view-enter space-y-2">
                    {items.map((it) => {
                      const key = renderItemKey(it);
                      const reactKey = resolveReactKey(key, usedReactKeys);
                      const headId = renderItemHeadId(it);
                      const fresh = headId != null && prependFreshIds.has(headId);
                      return (
                        <div
                          key={reactKey}
                          data-item-key={key}
                          data-msg-id={headId ?? key}
                          data-message-ids={renderItemMessageIds(it).join(' ')}
                          className={`min-w-0 max-w-full ${fresh ? 'history-row-in' : ''}`}
                        >
                          <SessionIdContext.Provider value={sessionId}>
                            <RenderItemNode it={it} ctx={streamCtx} />
                          </SessionIdContext.Provider>
                        </div>
                      );
                    })}
                  </div>
                </StreamRenderCtxContext.Provider>
              )}
              {tailVis.mounted && (
                <div
                  data-tail-activity-exit={!tailVisible}
                  hidden={!tailVisible}
                  className="items-center gap-2 text-[13px]"
                  style={{ display: tailVisible ? 'flex' : 'none' }}
                >
                  <RowIconSlot>
                    <BrandSpinner size={14} color="var(--accent)" spinning={tailVisible} />
                  </RowIconSlot>
                  <span className="activity-text font-medium" data-text={tailLabel}>
                    {tailLabel}
                  </span>
                </div>
              )}
            </div>
          </div>
          <OverlayScrollThumb scrollRef={listRef} sessionId={sessionId} />
          <QuestionPin
            sessionId={sessionId}
            scrollRef={listRef}
            messages={shown}
            hidden={syncVis.mounted}
            jumping={jumping}
            loading={pagingOlder}
            windowStart={msgWindow.start}
            windowGapStart={msgWindow.gap?.start}
            windowGapEnd={msgWindow.gap?.end}
            windowGapTailKey={gapAnchorKey ?? undefined}
            windowTotal={msgWindow.total}
            onJump={handleJumpToQuestion}
          />
          <BackToBottom show={!atBottom} onClick={scrollToBottom} />
        </div>

        <SessionComposerFooter
          sessionId={sessionId}
          session={session}
          isZh={isZh}
          effectiveArchivedView={effectiveArchivedView}
          topRails={topRailsNode}
          showExpandedInput={showExpandedInput}
          collapsedSlotHeight={collapsedSlotHeight}
          composerSlotRef={composerSlotRef}
          collapseExpandedInput={collapseExpandedInput}
          toggleExpandedInput={toggleExpandedInput}
          isOverThreeLines={isOverThreeLines}
          images={images}
          setImages={setImages}
          imageLimit={imageLimit}
          previewIndex={previewIndex}
          setPreviewIndex={setPreviewIndex}
          removeDraftImage={removeDraftImage}
          docs={docs}
          removeDocument={removeDocument}
          fileChips={fileChips}
          onRemoveFileChip={(i) => {
            haptics.impact('light');
            setDraftFiles(sessionId, (list) => list.filter((_, j) => j !== i));
          }}
          selectionChips={selectionChips}
          onOpenSelectionChip={(sel: RaceArtifactSelection) => {
            haptics.impact('light');
            const ref = selectionChipMarker(sel, selectionChipLabeler(isZh ? 'zh' : 'en'));
            setSelView({ messageId: 'draft', ref, localSelection: sel });
          }}
          onRemoveSelectionChip={(id: string) => {
            haptics.impact('light');
            removeDraftSelection(sessionId, id);
          }}
          hasAttachmentRows={hasAttachmentRows}
          xagentCapable={canXAgent}
          xagentActive={xagentController.active}
          xagentSummary={xagentController.chips.map((chip) => chip.label).join(' · ') || undefined}
          xagentChips={xagentController.chips}
          onOpenXAgent={() => {
            if (!canXAgent) {
              showToast(t('xagentUnavailable'));
              return;
            }
            setXagentFocusEngine(undefined);
            setXagentOpen(true);
          }}
          onEditXAgentChip={(chip) => {
            if (!canXAgent) {
              showToast(t('xagentUnavailable'));
              return;
            }
            setXagentFocusEngine(chip.engine);
            setXagentOpen(true);
          }}
          onRemoveXAgentChip={(chip) => chip.engine ? xagentController.removeTarget(chip.engine) : xagentController.clear()}
          inputRef={inputRef}
          fileInputRef={fileInputRef}
          engineBtnRef={engineBtnRef}
          planBtnRef={planBtnRef}
          goalBtnRef={goalBtnRef}
          swarmBtnRef={swarmBtnRef}
          input={input}
          setInput={setInput}
          rememberInputCaret={rememberInputCaret}
          trackCaret={trackCaret}
          recordSelection={recordSelection}
          tailLoaded={tailLoaded}
          goalMode={goalMode}
          swarmMode={swarmMode}
          queueBusy={queueBusy}
          busy={busy}
          bgRunning={bgRunning}
          isPlan={isPlan}
          slashOpen={slashOpen}
          slashQuery={slashQuery}
          onAcceptSlash={acceptSlash}
          onDismissSlash={() => setSlashDismissed(input)}
          atSessionQuery={atSessionQuery}
          onPickAtSession={acceptAtSession}
          onDismissAtSession={() => setAtSessionDismissedStart(atSessionStart)}
          sessionLinks={sessionLinks}
          sessionLinkCapable={!effectiveArchivedView && !hostRaceLocked && sessionLinkHostSupported && sessionLinkSettings.enabled}
          onOpenSessionLink={() => setSessionLinkPickerOpen(true)}
          onOpenPrompts={!effectiveArchivedView && !hostRaceLocked && promptsHostSupported ? () => setPromptPickerOpen(true) : undefined}
          onEditSessionLink={(item) => setEditingLinkId(item.id)}
          onRemoveSessionLink={(linkId) => useMobileSessionLinkStore.getState().removeDraftLink(sessionId, linkId)}
          sttEnabled={!!settings?.stt?.enabled}
          sttActive={sttActive}
          sttReady={sttReady}
          sttLiveText={sttLiveText}
          sttVolume={sttVolume}
          onToggleVoiceInput={toggleVoiceInput}
          onStopVoiceInput={stopVoiceInput}
          onOpenEnginePicker={() => {
            haptics.impact('light');
            setShowEnginePicker(true);
          }}
          moreMenu={moreMenu}
          setShowMore={setShowMore}
          pickDocuments={pickDocuments}
          unfinishedRaceId={unfinishedRace?.id ?? null}
          doneRaces={finishedHostRaces}
          lastFinishedRaceId={lastFinishedRace?.id ?? null}
          hostRaceLock={hostRaceLock}
          hostRaceLocked={hostRaceLocked}
          onUnlockRaceHost={() => {
            if (hostRaceLock) unlockRaceHostOnce(hostRaceLock.lockKey);
          }}
          onCloneRace={(clone: RaceCloneSource) => {
            haptics.impact('light');
            setRaceFireClone(clone);
            setShowMore(false);
            setRaceFireOpen(true);
          }}
          onOpenRaceFire={() => {
            haptics.impact('light');
            setRaceFireClone(null);
            setShowMore(false);
            setRaceFireOpen(true);
          }}
          runtime={runtime}
          sessionRunning={sessionRunning}
          planCapable={planCapable}
          goalCapable={goalCapable}
          towerCapable={towerCapable}
          towerActive={towerActive}
          onTogglePlanMode={togglePlanMode}
          onToggleGoalMode={(active) => {
            if (active) setXagentOpen(false);
            toggleGoalMode(active);
          }}
          onToggleSwarmMode={toggleSwarmMode}
          onSetTowerMode={setTowerMode}
          setShowPlanTip={setShowPlanTip}
          setShowGoalTip={setShowGoalTip}
          setShowSwarmTip={setShowSwarmTip}
          turnBusy={turnBusy}
          sending={sending}
          enqueuing={enqueuing}
          inFlight={inFlight}
          hasDraft={hasDraft}
          isStarting={isStarting}
          awaiting={awaiting}
          stopping={stopping}
          stopFlipped={stopFlipped}
          flipBack={flipBack}
          setFlipBack={setFlipBack}
          actionBtnRef={actionBtnRef}
          onActionClick={onActionClick}
          onActionTouchStart={onActionTouchStart}
          onActionTouchMove={onActionTouchMove}
          onActionTouchEnd={onActionTouchEnd}
          onActionContextMenu={onActionContextMenu}
          onSend={() => void send()}
          onStopTurn={() => void stopTurn()}
          showToast={showToast}
          archivedBusy={archivedBusy}
          onRestoreArchived={() =>
            void runArchivedOp(restoreArchivedSession, () => {
              history.replaceState(null, '', `#session/${sessionId}`);
              window.dispatchEvent(new HashChangeEvent('hashchange'));
            })
          }
          onRequestDeleteArchived={() => setConfirmArchivedDelete(true)}
        />
      </div>

      <KeyboardInsetSpacer />
      <HiddenAttachmentInput
        inputRef={fileInputRef}
        accept="image/*"
        onFiles={(files) => addImageFiles(files, images, setImages, showToast, { limit: imageLimit })}
      />
      <HiddenAttachmentInput inputRef={docInputRef} accept={DRAFT_DOCUMENT_ACCEPT} onFiles={addDocFiles} />

      <SessionLinkEditSheet
        hostSessionId={sessionId}
        item={editingSessionLink}
        onClose={() => setEditingLinkId(null)}
        onUpdate={(linkId, patch) => {
          if (!useMobileSessionLinkStore.getState().updateDraftLink(sessionId, linkId, patch)) {
            showToast(t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }));
          }
        }}
        onRemove={(linkId) => {
          useMobileSessionLinkStore.getState().removeDraftLink(sessionId, linkId);
          setEditingLinkId(null);
        }}
        onNavigateTarget={(targetId) => {
          openMobileLinkedSession(targetId);
        }}
      />

      <SessionLinkPickerSheet
        sessionId={sessionId}
        open={sessionLinkPickerOpen && !effectiveArchivedView && !hostRaceLocked && sessionLinkHostSupported && sessionLinkSettings.enabled}
        onClose={() => setSessionLinkPickerOpen(false)}
        draftLinks={sessionLinks}
        onPick={(candidate, mode) => commitSessionLinkPick(candidate, mode, false)}
        onRemoveLink={(linkId) => useMobileSessionLinkStore.getState().removeDraftLink(sessionId, linkId)}
        onClearLinks={() => useMobileSessionLinkStore.getState().clearDraftLinks(sessionId)}
      />

      <PromptPickerSheet
        open={promptPickerOpen && !effectiveArchivedView && !hostRaceLocked}
        onClose={() => setPromptPickerOpen(false)}
        onInsert={insertPromptIntoInput}
        onToast={showToast}
      />

      <Lightbox {...lightboxProps} />
      <ImageFileLightbox
        sessionId={sessionId}
        target={activeImageFileTarget}
        onClose={() => setImageFileOpen(null)}
        onAddFileRef={addDraftFileRef}
        onOpenInWorkspace={(resolvedPath) => {
          setImageFileOpen(null);
          cancelPendingOpenWorkspaceRef.current?.();
          // 等待 Lightbox 虚拟历史回退落定后再开文件抽屉，避免与异步 getMeta / 1→N 返回栈竞争
          cancelPendingOpenWorkspaceRef.current = runAfterBackInterceptSettled(
            () => {
              cancelPendingOpenWorkspaceRef.current = null;
              void openFileRefPreview(resolvedPath);
            },
            { expectClose: true },
          );
        }}
      />
      <TurnChangeDiffSheet
        sessionId={sessionId}
        target={activeTurnDiffFor(turnDiffTarget, sessionId)}
        onClose={handleCloseTurnChangeDiff}
      />
      <SessionOverlays
        sessionId={sessionId}
        session={session}
        isZh={isZh}
        effectiveArchivedView={effectiveArchivedView}
        liveCapable={liveCapable}
        shown={shown}
        messages={messages}
        msgWindow={msgWindow}
        turnBusy={turnBusy}
        listRef={listRef}
        planTipMenu={planTipMenu}
        planPopupRef={planPopupRef}
        setShowPlanTip={setShowPlanTip}
        togglePlanMode={togglePlanMode}
        goalTipMenu={goalTipMenu}
        goalPopupRef={goalPopupRef}
        setShowGoalTip={setShowGoalTip}
        setGoalMode={setGoalMode}
        goalMode={goalMode}
        activeGoal={activeGoal}
        swarmTipMenu={swarmTipMenu}
        swarmPopupRef={swarmPopupRef}
        setShowSwarmTip={setShowSwarmTip}
        onToggleSwarmMode={toggleSwarmMode}
        swarmIsNative={runtime?.capabilities?.swarm === true}
        showTitleMenu={showTitleMenu}
        setShowTitleMenu={setShowTitleMenu}
        titleMenuStyle={titleMenuStyle}
        forking={forking}
        showRename={showRename}
        setShowRename={setShowRename}
        renameDraft={renameDraft}
        setRenameDraft={setRenameDraft}
        renaming={renaming}
        renameInputRef={renameInputRef}
        onSubmitRename={() => void submitRename()}
        onOpenWorkspaceSheet={() => {
          cancelPendingOpenWorkspaceRef.current?.();
          cancelPendingOpenWorkspaceRef.current = null;
          void openWorkspaceSheet();
        }}
        onOpenFilesSheet={() => {
          cancelPendingOpenWorkspaceRef.current?.();
          cancelPendingOpenWorkspaceRef.current = null;
          void openFilesSheet();
        }}
        setShowTerm={setShowTerm}
        setShowLive={setShowLive}
        onTogglePin={() => {
          setShowTitleMenu(false);
          void pinSession(sessionId, !session?.pinned);
        }}
        onToggleLock={() => {
          setShowTitleMenu(false);
          void lockSession(sessionId, !session?.locked);
        }}
        onOpenSidechat={() => {
          setShowTitleMenu(false);
          openSidechat();
        }}
        onForkChat={() => {
          setShowTitleMenu(false);
          void forkChat();
        }}
        onArchiveSession={() => {
          if (session?.locked) {
            showToast(t('archiveLockedToast'));
            return;
          }
          if (
            isSessionArchiveBlocked({
              status: session?.status ?? 'idle',
              dispatching: sessionActivity.inFlight,
              undoing,
              raceActive: sessionActivity.raceActive,
            })
          ) {
            showToast(session?.status === 'starting' ? t('archiveStartingToast') : t('archiveBusyToast'));
            return;
          }
          haptics.impact('light');
          setShowTitleMenu(false);
          void archiveSession(sessionId).then(() => {
            window.location.hash = '#/';
          });
        }}
        setCronInitialCreate={setCronInitialCreate}
        setShowCron={setShowCron}
        setShowTurnOutline={setShowTurnOutline}
        setShowExport={setShowExport}
        setShowUsageSheet={setShowUsageSheet}
        engineMenu={engineMenu}
        enginePopupRef={enginePopupRef}
        setShowEnginePicker={setShowEnginePicker}
        showEnginePicker={showEnginePicker}
        engines={engines}
        connState={connState}
        enginesLoading={enginesLoading}
        onRetryLoadEngines={retryEngines}
        xagentOpen={xagentOpen}
        onCloseXAgent={() => setXagentOpen(false)}
        xagentSpec={xagentSpec}
        onXAgentSpecChange={onXAgentSpecChange}
        xagentFocusEngine={xagentFocusEngine}
        dshPresets={dshPresets}
        forkingEngine={forkingEngine}
        engineSwitchPlanning={engineSwitchPlanning}
        onRequestEngineSwitch={requestEngineSwitch}
        showApproval={showApproval}
        setShowApproval={setShowApproval}
        currentApproval={currentApproval}
        canOpenFileRef={canOpenFileRef}
        onRespondApproval={respondApproval}
        wsMeta={wsMeta}
        setWsMeta={setWsMeta}
        showFiles={showFiles}
        setShowFiles={setShowFiles}
        filesInitialTab={filesInitialTab}
        workspaceRefreshKey={workspaceRefreshKey}
        changesRefreshTick={changesExternalTick}
        sessionChanges={sessionChangesReady ? changesState.entries : undefined}
        sessionChangesReady={sessionChangesReady}
        onRequestRefreshChanges={requestChangesRefresh}
        appendDraftSnippet={appendDraftSnippet}
        addDraftFileRef={addDraftFileRef}
        fileRefOpen={fileRefOpen}
        selView={selView}
        setSelView={setSelView}
        showWs={showWs}
        setShowWs={setShowWs}
        onWorkspaceChanged={() => {
          void refreshSessions();
        }}
        showUsageSheet={showUsageSheet}
        showExport={showExport}
        showTurnOutline={showTurnOutline}
        onJumpToTurn={(msgId) => void handleJumpToTurn(msgId)}
        termOverlay={termOverlay}
        liveOverlay={liveOverlay}
        sidechatVisible={sidechatVisible}
        sidechat={sidechat}
        sidechatOpening={sidechatOpening}
        onRetrySidechat={() => void runSidechatOpen()}
        onCloseSidechat={closeSidechat}
        onSidechatPromoted={onSidechatPromoted}
        showToast={showToast}
        undoTarget={undoTarget}
        setUndoTarget={setUndoTarget}
        undoPreview={undoPreview}
        setUndoPreview={setUndoPreview}
        undoing={undoing}
        onConfirmUndo={handleConfirmUndo}
        raceFireOpen={raceFireOpen}
        setRaceFireOpen={setRaceFireOpen}
        showCron={showCron}
        cronInitialCreate={cronInitialCreate}
        mergeOpen={mergeOpen}
        setMergeOpen={setMergeOpen}
        onMergeChanged={() => {
          invalidateMobilePendingSummaryCache();
          refreshMergePrecheck(sessionId);
          setChangesExternalTick((n) => n + 1);
        }}
        onMergeFinalized={() => {
          invalidateMobilePendingSummaryCache();
          useRemoteStore.getState().invalidateMessages(sessionId);
          refreshMergePrecheck(sessionId);
        }}
        worktreeIsolatePrecheck={menuPrecheck}
        worktreeIsolateChecking={menuPrecheckLoading}
        onOpenWorktreeIsolate={openIsolateSheet}
        isolateSheetOpen={isolateSheetOpen}
        setIsolateSheetOpen={setIsolateSheetOpen}
        onWorktreeBranchSuccess={onBranchSuccess}
        planWorktreeEligible={planWorktreeEligible}
        planWorktreeBusy={planIsolateBusy}
        onImplementPlanInWorktree={implementApprovalPlanInWorktree}
        confirmArchivedDelete={confirmArchivedDelete}
        setConfirmArchivedDelete={setConfirmArchivedDelete}
        archivedBusy={archivedBusy}
        onConfirmArchivedDelete={() =>
          void runArchivedOp(deleteArchivedSession, () => {
            setConfirmArchivedDelete(false);
            returnFromSession({ replace: true });
          })
        }
        engineSwitchOver={engineSwitchOver}
        engineSwitchOverOpen={engineSwitchOverOpen}
        setEngineSwitchOverOpen={setEngineSwitchOverOpen}
        onForkToEngine={forkToEngine}
      />
      <SwarmPillSheets
        sessionId={sessionId}
        snapshot={swarmSnapshot}
        runningMembers={runtime?.swarmRunning ?? 0}
        onRefresh={refreshSwarmSnapshot}
        onLoadBoard={() => client.call<RemoteSwarmBoardView>('session.swarmBoard', { sessionId }, 30_000)}
        onLoadTranscript={(agentId) =>
          client.call<WorkflowAgentTranscript>(
            'session.workflowTranscript',
            { sessionId, messageId: 'swarm-board', agentId },
            30_000,
          )
        }
        onOpenFileRef={canOpenFileRef}
      />
    </div>
  );
}
