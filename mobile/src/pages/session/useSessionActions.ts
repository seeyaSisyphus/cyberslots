import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  type TouchEvent,
} from 'react';
import { composerSwarmKind } from '@shared/composerLayout';
import { fullHandoverBlocked } from '@shared/engineSwitch';
import { withoutXAgentDispatchId } from '@shared/xagentDispatch';
import { extractFileChips, FILE_CHIP_IMAGE_RE } from '@shared/fileChips';
import { extractSelections, isRaceArtifactSelection, selectionChipLabeler } from '@shared/selectionChips';
import { sanitizeSessionLinkDraftItems } from '@shared/sessionLink';
import { stripSessionLinkMarkers } from '@shared/sessionLinkChips';
import { engineDisplayLabel, type RaceArtifactSelection } from '@shared/types';
import { useMobileSessionLinkStore } from '../../store/sessionLinkStore';
import { describeTowerFailure } from '../../components/SessionToolbar';
import type { SelectionViewTarget } from '../../components/SelectionViewSheet';
import { focusInputAtEnd, makeUndoTimeoutMs, stopLossOnUndoTimeout } from '../../hooks/useDocumentDrafts';
import { runAfterBackInterceptSettled } from '../../hooks/useBackIntercept';
import { draftDocumentsFromPayload } from '../../services/attachments';
import { translate, useT } from '../../i18n';
import type {
  ForkChatResult,
  RemoteEngineSettingsCatalog,
  RemoteEngineSwitchHandover,
  RemoteEngineSwitchPlan,
  RemoteSelectionRef,
  RemoteUndoPreview,
  RemoteUndoResult,
  SafeSessionMeta,
  SessionForkResult,
  SessionRuntimeView,
  SidechatOpenResult,
} from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { copyText } from '../../services/clipboard';
import {
  client,
  loadRuntime,
  loadTailWindow,
  useRemoteStore,
  type DraftDocument,
  type DraftFileRef,
  type LocalImage as DraftImage,
} from '../../store/remoteStore';
import { getRuntimePushGen } from '../../store/remoteRuntimePush';
import { mergeTailWindow, type MessageWindow } from '../messageWindow';
import { submitRenameFlow } from '../sessionRename';
import { replaceSessionRoute } from '../sessionSearchReturn';
import { REFRESH_TAIL, STOP_CONFIRM_TIMEOUT_MS, isBridgeBubbleId } from './sessionScrollHelpers';
import type { SessionSharedRefs } from './sessionSharedRefs';

export interface UseSessionActionsParams {
  sessionId: string;
  engine?: string;
  runtime?: SessionRuntimeView;
  isZh: boolean;
  isPlan: boolean;
  goalCapable: boolean;
  goalMode: boolean;
  swarmMode?: boolean;
  setGoalMode: Dispatch<SetStateAction<boolean>>;
  setSwarmMode?: Dispatch<SetStateAction<boolean>>;
  setXagentOpen: Dispatch<SetStateAction<boolean>>;
  showEnginePicker: boolean;
  setShowEnginePicker: Dispatch<SetStateAction<boolean>>;
  headerDshPresetId: string;
  setShowPlanTip: Dispatch<SetStateAction<boolean>>;
  setShowGoalTip: Dispatch<SetStateAction<boolean>>;
  setShowSwarmTip?: Dispatch<SetStateAction<boolean>>;
  busy: boolean;
  sending: boolean;
  canFlipStop: boolean;
  cancelSkipRef: MutableRefObject<Set<string>>;
  refs: SessionSharedRefs;
  inputRef: RefObject<HTMLTextAreaElement>;
  setInput: (value: string) => void;
  setImages: (update: DraftImage[] | ((prev: DraftImage[]) => DraftImage[])) => void;
  setDraftFiles: (sessionId: string, files: DraftFileRef[]) => void;
  setDocs: Dispatch<SetStateAction<DraftDocument[]>>;
  commitWindow: (next: MessageWindow) => void;
  syncForeground: () => Promise<boolean>;
  refreshQueuedSnapshot: () => Promise<void>;
  send: (explicitText?: string) => Promise<void>;
}

export interface UseSessionActionsResult {
  dshPresets: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
  showWs: boolean;
  setShowWs: Dispatch<SetStateAction<boolean>>;
  wsMeta: SafeSessionMeta | null;
  setWsMeta: Dispatch<SetStateAction<SafeSessionMeta | null>>;
  showFiles: boolean;
  setShowFiles: Dispatch<SetStateAction<boolean>>;
  filesInitialTab: 'files' | 'changes';
  forking: boolean;
  forkingEngine: string | null;
  engineSwitchPlanning: string | null;
  engineSwitchOver: { engineId: string; plan: RemoteEngineSwitchPlan; agentPreset?: string } | null;
  engineSwitchOverOpen: boolean;
  setEngineSwitchOverOpen: Dispatch<SetStateAction<boolean>>;
  showMore: boolean;
  setShowMore: Dispatch<SetStateAction<boolean>>;
  archivedBusy: boolean;
  confirmArchivedDelete: boolean;
  setConfirmArchivedDelete: Dispatch<SetStateAction<boolean>>;
  runArchivedOp: (op: (id: string) => Promise<boolean>, onOk: () => void) => Promise<void>;
  raceFireOpen: boolean;
  setRaceFireOpen: Dispatch<SetStateAction<boolean>>;
  showExport: boolean;
  setShowExport: Dispatch<SetStateAction<boolean>>;
  showTitleMenu: boolean;
  setShowTitleMenu: Dispatch<SetStateAction<boolean>>;
  showRename: boolean;
  setShowRename: Dispatch<SetStateAction<boolean>>;
  renameDraft: string;
  setRenameDraft: Dispatch<SetStateAction<string>>;
  renaming: boolean;
  renameInputRef: RefObject<HTMLInputElement>;
  submitRename: () => Promise<void>;
  manualSyncing: boolean;
  handleManualRefresh: () => Promise<void>;
  showUsageSheet: boolean;
  setShowUsageSheet: Dispatch<SetStateAction<boolean>>;
  showTurnOutline: boolean;
  setShowTurnOutline: Dispatch<SetStateAction<boolean>>;
  showTerm: boolean;
  setShowTerm: Dispatch<SetStateAction<boolean>>;
  showLive: boolean;
  setShowLive: Dispatch<SetStateAction<boolean>>;
  sidechat: SidechatOpenResult | null;
  sidechatOpening: boolean;
  sidechatVisible: boolean;
  runSidechatOpen: () => Promise<void>;
  openSidechat: () => void;
  closeSidechat: () => void;
  onSidechatPromoted: (newSessionId: string) => void;
  resetSidechatOnSwitch: () => void;
  showCron: boolean;
  setShowCron: Dispatch<SetStateAction<boolean>>;
  cronInitialCreate: boolean;
  setCronInitialCreate: Dispatch<SetStateAction<boolean>>;
  fileRefOpen: { path: string; nonce: number } | null;
  openFileRefPreview: (path: string) => Promise<void>;
  selView: SelectionViewTarget | null;
  setSelView: Dispatch<SetStateAction<SelectionViewTarget | null>>;
  openSelectionView: (messageId: string, ref: RemoteSelectionRef) => void;
  forkToEngine: (
    engineId: string,
    handover: RemoteEngineSwitchHandover,
    progressMsg?: string,
    agentPreset?: string,
  ) => Promise<void>;
  requestEngineSwitch: (engineId: string, agentPreset?: string) => Promise<void>;
  forkChat: () => Promise<void>;
  openWorkspaceSheet: () => Promise<void>;
  openFilesSheet: (initialTab?: 'files' | 'changes') => Promise<void>;
  openChangesSheet: () => Promise<void>;
  togglePlanMode: (active: boolean) => void;
  toggleGoalMode: (active: boolean) => void;
  toggleSwarmMode: () => void;
  setTowerMode: (active: boolean) => void;
  stopping: boolean;
  stopTurn: () => Promise<void>;
  stopFlipped: boolean;
  flipBack: boolean;
  setFlipBack: Dispatch<SetStateAction<boolean>>;
  actionBtnRef: MutableRefObject<HTMLButtonElement | null>;
  onActionTouchStart: (e: TouchEvent<HTMLButtonElement>) => void;
  onActionTouchMove: (e: TouchEvent<HTMLButtonElement>) => void;
  onActionTouchEnd: () => void;
  onActionContextMenu: (e: MouseEvent<HTMLButtonElement>) => void;
  onActionClick: () => void;
  undoTarget: { msgId: string; text: string } | null;
  setUndoTarget: Dispatch<SetStateAction<{ msgId: string; text: string } | null>>;
  undoPreview: RemoteUndoPreview | null | undefined;
  setUndoPreview: Dispatch<SetStateAction<RemoteUndoPreview | null | undefined>>;
  undoing: boolean;
  handleCopyQuestion: (text: string) => void;
  handleRequestUndo: (msgId: string, text: string) => void;
  handleConfirmUndo: () => Promise<void>;
}

export function useSessionActions({
  sessionId,
  engine,
  runtime,
  isZh,
  isPlan,
  goalCapable,
  goalMode,
  swarmMode = false,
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
  setImages,
  setDraftFiles,
  setDocs,
  commitWindow,
  syncForeground,
  refreshQueuedSnapshot,
  send,
}: UseSessionActionsParams): UseSessionActionsResult {
  const t = useT();
  const { windowRef, activeSessionIdRef, foregroundSyncBusyRef } = refs;
  const connState = useRemoteStore((s) => s.connState);
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const renameSession = useRemoteStore((s) => s.renameSession);
  const setRuntime = useRemoteStore((s) => s.setRuntime);

  const [dshPresets, setDshPresets] = useState<Array<{ id: string; label?: string; description?: string; isDefault?: true }>>([]);
  const [showWs, setShowWs] = useState(false);
  const [wsMeta, setWsMeta] = useState<SafeSessionMeta | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [filesInitialTab, setFilesInitialTab] = useState<'files' | 'changes'>('files');
  // 会话切换复用同一 SessionPage 实例时立刻清掉旧会话的 wsMeta 与抽屉态，防止 B 会话复用 A 的工作区根。
  useEffect(() => {
    setWsMeta(null);
    setShowFiles(false);
    setShowWs(false);
  }, [sessionId]);
  const [forking, setForking] = useState(false);
  const [forkingEngine, setForkingEngine] = useState<string | null>(null);
  const engineSwitchPlanningRef = useRef<string | null>(null);
  const [engineSwitchPlanning, setEngineSwitchPlanning] = useState<string | null>(null);
  const setEngineSwitchPlanningBoth = (engineId: string | null): void => {
    engineSwitchPlanningRef.current = engineId;
    setEngineSwitchPlanning(engineId);
  };
  const [engineSwitchOver, setEngineSwitchOver] = useState<{ engineId: string; plan: RemoteEngineSwitchPlan; agentPreset?: string } | null>(null);
  const [engineSwitchOverOpen, setEngineSwitchOverOpen] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [archivedBusy, setArchivedBusy] = useState(false);
  const [confirmArchivedDelete, setConfirmArchivedDelete] = useState(false);
  const [raceFireOpen, setRaceFireOpen] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [showTitleMenu, setShowTitleMenu] = useState(false);
  const [showRename, setShowRename] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [manualSyncing, setManualSyncing] = useState(false);
  const [showUsageSheet, setShowUsageSheet] = useState(false);
  const [showTurnOutline, setShowTurnOutline] = useState(false);
  const [showTerm, setShowTerm] = useState(false);
  const [showLive, setShowLive] = useState(false);

  const [sidechat, setSidechat] = useState<SidechatOpenResult | null>(null);
  const [sidechatOpening, setSidechatOpening] = useState(false);
  const [sidechatVisible, setSidechatVisible] = useState(false);
  const sidechatVisibleRef = useRef(false);
  const sidechatOpeningRef = useRef(false);
  const [showCron, setShowCron] = useState(false);
  const [cronInitialCreate, setCronInitialCreate] = useState(false);

  useEffect(() => {
    if (dshPresets.length > 0) return;
    if (!showEnginePicker && !headerDshPresetId) return;
    void client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false }, 60_000)
      .then((cat) => {
        const list = cat?.dsh?.presets ?? [];
        if (Array.isArray(list) && list.length) setDshPresets(list);
      })
      .catch(() => undefined);
  }, [showEnginePicker, dshPresets.length, headerDshPresetId]);

  const handleManualRefresh = async (): Promise<void> => {
    if (manualSyncing || foregroundSyncBusyRef.current) return;
    haptics.impact('light');
    setManualSyncing(true);
    if (connState !== 'ready') {
      client.forceReconnect();
      const ready = await client.waitReady(15_000);
      if (!ready) {
        setManualSyncing(false);
        haptics.notification('error');
        showToast(t('failed'));
        return;
      }
    }
    const minSpin = new Promise<void>((resolve) => setTimeout(resolve, 600));
    try {
      const ok = await syncForeground();
      await Promise.allSettled([
        refreshSessions().catch(() => undefined),
        (() => {
          const expectedPushGen = getRuntimePushGen(sessionId);
          return loadRuntime(sessionId).then((rt) => {
            if (rt) setRuntime(sessionId, rt, { expectedPushGen });
          });
        })().catch(() => undefined),
        refreshQueuedSnapshot().catch(() => undefined),
        client.pingOnce().catch(() => undefined),
      ]);
      await minSpin;
      if (ok) {
        haptics.notification('success');
      } else {
        haptics.notification('error');
        showToast(t('failed'));
      }
    } catch {
      haptics.notification('error');
      showToast(t('failed'));
    } finally {
      setManualSyncing(false);
    }
  };

  const runArchivedOp = async (op: (id: string) => Promise<boolean>, onOk: () => void): Promise<void> => {
    if (archivedBusy) return;
    setArchivedBusy(true);
    const ok = await op(sessionId);
    setArchivedBusy(false);
    if (ok) onOk();
  };

  const swarmKind = composerSwarmKind(engine, runtime?.capabilities);
  const nativeSwarmOn = !!runtime?.swarm;
  const swarmActive = swarmKind === 'session-toggle' ? nativeSwarmOn : swarmKind === 'slash-prefix' ? swarmMode : false;
  const goalOn = goalMode || !!runtime?.goal;

  useEffect(() => {
    setGoalMode(false);
    setSwarmMode?.(false);
  }, [sessionId, setGoalMode, setSwarmMode]);
  useEffect(() => {
    if (!goalOn) setShowGoalTip(false);
  }, [goalOn, setShowGoalTip]);
  useEffect(() => {
    if (!isPlan) setShowPlanTip(false);
  }, [isPlan, sessionId, setShowPlanTip]);
  useEffect(() => {
    if (!swarmActive) setShowSwarmTip?.(false);
  }, [swarmActive, sessionId, setShowSwarmTip]);

  const fetchRuntimeGuarded = useCallback(async () => {
    const expectedPushGen = getRuntimePushGen(sessionId);
    const v = await client.call('session.getRuntime', { sessionId }, 60_000);
    if (v && typeof v === 'object') setRuntime(sessionId, v as SessionRuntimeView, { expectedPushGen });
  }, [sessionId, setRuntime]);

  const togglePlanMode = useCallback(
    (active: boolean): void => {
      if (active) setGoalMode(false);
      void client
        .call('session.setPlanMode', { sessionId, active }, 60_000)
        .then((r) => {
          const effective = r && typeof r === 'object' && 'planMode' in r ? Boolean(r.planMode) : active;
          showToast(effective ? t('planModeToastOn') : t('planModeToastOff'));
          return fetchRuntimeGuarded();
        })
        .catch(() => showToast(t('planModeNotSupported')));
    },
    [fetchRuntimeGuarded, sessionId, setGoalMode, showToast, t],
  );

  const toggleGoalMode = (active: boolean): void => {
    if (!goalCapable) return;
    if (active) {
      setSwarmMode?.(false);
      useRemoteStore.getState().setDraftXAgent(sessionId, undefined);
      setXagentOpen(false);
      if (isPlan) {
        void client
          .call('session.setPlanMode', { sessionId, active: false }, 60_000)
          .then(() => fetchRuntimeGuarded())
          .catch(() => undefined);
      }
    }
    setGoalMode(active);
  };

  const toggleSwarmMode = useCallback((): void => {
    if (swarmKind === 'session-toggle') {
      const next = !nativeSwarmOn;
      void client
        .call('session.setSwarm', { sessionId, active: next }, 60_000)
        .then(() => {
          showToast(next ? t('swarmModeToastOn') : t('swarmModeToastOff'));
          return fetchRuntimeGuarded();
        })
        .catch(() => showToast(t('swarmSwitchFailed')));
      return;
    }
    if (swarmKind === 'slash-prefix') {
      const next = !swarmMode;
      setSwarmMode?.(next);
      if (next) {
        setGoalMode(false);
        useRemoteStore.getState().setDraftXAgent(sessionId, undefined);
        setXagentOpen(false);
      }
      showToast(next ? t('swarmModeToastOn') : t('swarmModeToastOff'));
    }
  }, [fetchRuntimeGuarded, nativeSwarmOn, sessionId, setGoalMode, setSwarmMode, setXagentOpen, showToast, swarmKind, swarmMode, t]);

  const setTowerMode = (active: boolean): void => {
    void client
      .call('session.setTower', { sessionId, active }, 60_000)
      .then(() => fetchRuntimeGuarded())
      .catch((err) => showToast(describeTowerFailure(err), { duration: 6000 }));
  };

  const forkToEngine = async (
    engineId: string,
    handover: RemoteEngineSwitchHandover,
    progressMsg?: string,
    agentPreset?: string,
  ): Promise<void> => {
    if (forkingEngine || engineSwitchPlanningRef.current) return;
    setForkingEngine(engineId);
    setShowEnginePicker(false);
    showToast(progressMsg ?? t('forkingTo', { name: engineDisplayLabel(engineId) }));
    try {
      const r = await client.call<SessionForkResult>(
        'session.forkToEngine',
        { sessionId, engineId, handover, ...(agentPreset ? { agentPreset } : {}) },
        120_000,
      );
      if (r.session) useRemoteStore.getState().upsertSession(r.session);
      const inPlace = r.inPlace === true || r.newSessionId === sessionId;
      if (inPlace) {
        showToast(isZh ? '已切换引擎' : 'Engine switched');
        const expectedPushGen = getRuntimePushGen(sessionId);
        void loadRuntime(sessionId)
          .then((v) => setRuntime(sessionId, v, { expectedPushGen }))
          .catch(() => undefined);
        void refreshSessions();
      } else {
        const snap = useRemoteStore.getState();
        const carriedText = snap.drafts[sessionId];
        const carriedImages = snap.draftImages[sessionId];
        if (carriedText !== undefined) snap.setDraft(r.newSessionId, carriedText);
        if (carriedImages !== undefined && carriedImages.length > 0) {
          snap.setDraftImages(r.newSessionId, carriedImages);
        }
        showToast(isZh ? '已创建新会话' : 'New session created');
        replaceSessionRoute(sessionId, r.newSessionId);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message.trim() : '';
      showToast(detail || (isZh ? '分叉失败' : 'Fork failed'));
    } finally {
      setForkingEngine(null);
    }
  };

  const requestEngineSwitch = async (engineId: string, agentPreset?: string): Promise<void> => {
    if (forkingEngine || engineSwitchPlanningRef.current) return;
    setShowEnginePicker(false);
    setEngineSwitchPlanningBoth(engineId);
    let plan: RemoteEngineSwitchPlan | null = null;
    try {
      try {
        plan = await client.call<RemoteEngineSwitchPlan>('session.engineSwitchPlan', {
          sessionId,
          engineId,
          ...(agentPreset ? { agentPreset } : {}),
        });
      } catch {
        plan = null;
      }
      if (plan && plan.targetModelIssue === 'not-in-catalog') {
        showToast(t('engineSwitchTargetModelMissing', { model: plan.targetModelId }));
        return;
      }
      if (fullHandoverBlocked(plan)) {
        if (!plan) return;
        setEngineSwitchOver({ engineId, plan, agentPreset });
        setEngineSwitchOverOpen(true);
        return;
      }
    } finally {
      setEngineSwitchPlanningBoth(null);
    }
    await forkToEngine(engineId, { mode: 'full' }, plan ? undefined : t('engineSwitchPrecheckFailed'), agentPreset);
  };

  const forkChat = async (): Promise<void> => {
    if (forking) return;
    haptics.impact('light');
    setForking(true);
    showToast(isZh ? '正在创建分支…' : 'Forking chat…');
    try {
      const r = await client.call<ForkChatResult>('session.fork', { sessionId }, 120_000);
      if (r.session) useRemoteStore.getState().upsertSession(r.session);
      void refreshSessions();
      showToast(t('forkChatCreated'));
      replaceSessionRoute(sessionId, r.sessionId);
    } catch {
      showToast(t('forkChatFailed'));
    } finally {
      setForking(false);
    }
  };

  const runSidechatOpen = async (): Promise<void> => {
    if (sidechatOpeningRef.current) return;
    sidechatOpeningRef.current = true;
    setSidechatOpening(true);
    try {
      const r = await client.call<SidechatOpenResult>('sidechat.open', { parentId: sessionId }, 120_000);
      if (sidechatVisibleRef.current) setSidechat(r);
    } catch {
      /* 失败保持挂载：层内错误态 + 重试，不 toast 弹回 */
    } finally {
      sidechatOpeningRef.current = false;
      setSidechatOpening(false);
    }
  };

  const openSidechat = (): void => {
    if (sidechatVisibleRef.current) return;
    haptics.impact('light');
    sidechatVisibleRef.current = true;
    setSidechatVisible(true);
    void runSidechatOpen();
  };

  const mountedRef = useRef(true);
  const promoteRouteCancelRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      promoteRouteCancelRef.current?.();
      promoteRouteCancelRef.current = null;
    };
  }, []);

  const closeSidechat = (): void => {
    sidechatVisibleRef.current = false;
    setSidechatVisible(false);
    setSidechat(null);
  };

  const onSidechatPromoted = (newSessionId: string): void => {
    const originId = sessionId;
    promoteRouteCancelRef.current?.();
    promoteRouteCancelRef.current = null;
    closeSidechat();
    // 等 SideChatOverlay 卸载触发的 useBackIntercept history.back() / popstate 落定后再换路由，
    // 防止 replaceState 覆盖虚拟 modal 帧留下孤立父历史帧。
    let settled = false;
    const cancel = runAfterBackInterceptSettled(
      () => {
        settled = true;
        promoteRouteCancelRef.current = null;
        if (!mountedRef.current || activeSessionIdRef.current !== originId) return;
        replaceSessionRoute(originId, newSessionId);
      },
      { expectClose: true },
    );
    if (!settled) promoteRouteCancelRef.current = cancel;
  };

  const resetSidechatOnSwitch = (): void => {
    promoteRouteCancelRef.current?.();
    promoteRouteCancelRef.current = null;
    sidechatVisibleRef.current = false;
    setSidechatVisible(false);
    setSidechat(null);
    setSidechatOpening(false);
    sidechatOpeningRef.current = false;
  };

  const submitRename = (): Promise<void> =>
    submitRenameFlow({ text: renameDraft, renaming, setRenaming, setShowRename, showToast, isZh, sessionId, renameSession });

  const openWorkspaceSheet = async (): Promise<void> => {
    setShowTitleMenu(false);
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      setWsMeta(m);
      setShowWs(true);
    } catch {
      showToast(t('readSessionInfoFailed'));
    }
  };

  const openFilesSheet = async (initialTab: 'files' | 'changes' = 'files'): Promise<void> => {
    setShowTitleMenu(false);
    setFilesInitialTab(initialTab);
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      if (activeSessionIdRef.current !== sessionId) return;
      setWsMeta(m);
      setShowFiles(true);
    } catch {
      if (activeSessionIdRef.current === sessionId) showToast(t('readSessionInfoFailed'));
    }
  };

  const openChangesSheet = async (): Promise<void> => {
    setFilesInitialTab('changes');
    if (wsMeta && wsMeta.id === sessionId) {
      setShowFiles(true);
      return;
    }
    try {
      const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
      if (activeSessionIdRef.current !== sessionId) return;
      setWsMeta(m);
      setShowFiles(true);
    } catch {
      if (activeSessionIdRef.current === sessionId) showToast(t('readSessionInfoFailed'));
    }
  };

  const [fileRefOpen, setFileRefOpen] = useState<{ path: string; nonce: number } | null>(null);
  const openFileRefPreview = useCallback(
    async (path: string): Promise<void> => {
      haptics.impact('light');
      setFileRefOpen({ path, nonce: Date.now() });
      if (wsMeta && wsMeta.id === sessionId) {
        setShowFiles(true);
        return;
      }
      try {
        const m = await client.call<SafeSessionMeta>('session.getMeta', { sessionId }, 20_000);
        if (activeSessionIdRef.current !== sessionId) return;
        setWsMeta(m);
        setShowFiles(true);
      } catch {
        if (activeSessionIdRef.current === sessionId) showToast(t('readSessionInfoFailed'));
      }
    },
    [wsMeta, sessionId, showToast],
  );

  const [selView, setSelView] = useState<SelectionViewTarget | null>(null);
  const openSelectionView = useCallback((messageId: string, ref: RemoteSelectionRef): void => {
    haptics.impact('light');
    setSelView({ messageId, ref });
  }, []);

  // ── 中止回答 ──
  const [stopping, setStopping] = useState(false);
  const [awaitingStop, setAwaitingStop] = useState(false);
  const stopWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearStopWatchdog = useCallback((): void => {
    if (stopWatchdogRef.current !== null) {
      clearTimeout(stopWatchdogRef.current);
      stopWatchdogRef.current = null;
    }
  }, []);

  const stopTurn = async (): Promise<void> => {
    if (stopping || !busy || sending) return;
    const stopSessionId = sessionId;
    setStopping(true);
    cancelSkipRef.current.add(stopSessionId);
    try {
      await client.call('session.cancel', { sessionId: stopSessionId }, 30_000);
      setAwaitingStop(true);
      clearStopWatchdog();
      stopWatchdogRef.current = setTimeout(() => {
        stopWatchdogRef.current = null;
        setAwaitingStop(false);
        setStopping(false);
        showToast(translate('stopUnconfirmed'));
      }, STOP_CONFIRM_TIMEOUT_MS);
    } catch {
      clearStopWatchdog();
      setAwaitingStop(false);
      setStopping(false);
      cancelSkipRef.current.delete(stopSessionId);
      showToast(translate('failed'));
    }
  };

  useEffect(() => {
    if (!awaitingStop || busy) return;
    clearStopWatchdog();
    setAwaitingStop(false);
    setStopping(false);
    showToast(translate('stopped'));
  }, [awaitingStop, busy, clearStopWatchdog, showToast]);
  useEffect(() => () => clearStopWatchdog(), [sessionId, clearStopWatchdog]);

  // ── 移动端发送位按钮长按翻面中止 ──
  const [stopFlipped, setStopFlipped] = useState(false);
  const [flipBack, setFlipBack] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);
  const suppressClickRef = useRef(false);
  const btnTouchRef = useRef(false);
  const actionBtnRef = useRef<HTMLButtonElement | null>(null);
  const canFlipStopRef = useRef(canFlipStop);
  canFlipStopRef.current = canFlipStop;

  const clearLongPress = useCallback((): void => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressPosRef.current = null;
  }, []);

  useEffect(() => () => clearLongPress(), [clearLongPress]);

  useEffect(() => {
    if (!canFlipStop) {
      setStopFlipped(false);
      setFlipBack(false);
      clearLongPress();
    }
  }, [canFlipStop, clearLongPress]);

  useEffect(() => {
    setStopFlipped(false);
    setFlipBack(false);
  }, [sessionId]);

  useEffect(() => {
    if (!stopFlipped) return;
    const onDocPointerDown = (e: PointerEvent): void => {
      const btn = actionBtnRef.current;
      if (btn && btn.contains(e.target as Node)) return;
      if (!stopping) {
        setStopFlipped(false);
        setFlipBack(true);
      }
    };
    window.addEventListener('pointerdown', onDocPointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', onDocPointerDown, true);
    };
  }, [stopFlipped, stopping]);

  const onActionTouchStart = (e: TouchEvent<HTMLButtonElement>): void => {
    clearLongPress();
    longPressedRef.current = false;
    btnTouchRef.current = true;
    if (!canFlipStop || stopping) return;
    const t0 = e.touches[0];
    if (!t0) return;
    longPressPosRef.current = { x: t0.clientX, y: t0.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      if (!canFlipStopRef.current) return;
      longPressedRef.current = true;
      suppressClickRef.current = true;
      haptics.impact('medium');
      setStopFlipped((v) => !v);
      setFlipBack(false);
    }, 500);
  };

  const onActionTouchMove = (e: TouchEvent<HTMLButtonElement>): void => {
    const t0 = e.touches[0];
    if (t0 && longPressPosRef.current && longPressTimerRef.current !== null) {
      if (Math.hypot(t0.clientX - longPressPosRef.current.x, t0.clientY - longPressPosRef.current.y) > 8) {
        clearLongPress();
      }
    }
  };

  const onActionTouchEnd = (): void => {
    btnTouchRef.current = false;
    clearLongPress();
    if (longPressedRef.current) {
      suppressClickRef.current = true;
      longPressedRef.current = false;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 80);
    }
  };

  const onActionContextMenu = (e: MouseEvent<HTMLButtonElement>): void => {
    if (!canFlipStop) return;
    e.preventDefault();
    if (btnTouchRef.current) return;
    haptics.impact('medium');
    setStopFlipped((v) => !v);
    setFlipBack(false);
  };

  const onActionClick = (): void => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (stopFlipped) {
      if (!stopping) void stopTurn();
      return;
    }
    void send();
  };

  // ── 「复制提问」与「回退到此处」 ──
  const [undoTarget, setUndoTarget] = useState<{ msgId: string; text: string } | null>(null);
  const [undoPreview, setUndoPreview] = useState<RemoteUndoPreview | null | undefined>(undefined);
  const [undoing, setUndoing] = useState(false);
  const undoPreviewSeqRef = useRef(0);

  useEffect(() => {
    undoPreviewSeqRef.current += 1;
    setUndoTarget(null);
    setUndoPreview(undefined);
    setUndoing(false);
  }, [sessionId]);

  const handleCopyQuestion = useCallback(
    (text: string) => {
      void copyText(text).then((ok) => showToast(translate(ok ? 'copied' : 'copyFailed')));
    },
    [showToast],
  );

  const handleRequestUndo = useCallback(
    (msgId: string, text: string) => {
      if (busy || undoing) {
        showToast(translate('undoBusyToast'));
        return;
      }
      if (isBridgeBubbleId(msgId)) {
        showToast(translate('undoBridgeBubbleToast'));
        return;
      }
      const reqSessionId = sessionId;
      const previewSeq = (undoPreviewSeqRef.current += 1);
      setUndoTarget({ msgId, text });
      setUndoPreview(undefined);
      void client
        .call<RemoteUndoPreview | null>('session.undoPreview', { sessionId: reqSessionId, messageId: msgId }, 15_000)
        .then((res) => {
          if (activeSessionIdRef.current !== reqSessionId || undoPreviewSeqRef.current !== previewSeq) return;
          setUndoPreview(res);
        })
        .catch(() => {
          if (activeSessionIdRef.current !== reqSessionId || undoPreviewSeqRef.current !== previewSeq) return;
          setUndoPreview(null);
        });
    },
    [activeSessionIdRef, busy, undoing, sessionId, showToast],
  );

  const handleConfirmUndo = useCallback(async (): Promise<void> => {
    if (!undoTarget || undoing) return;
    const reqSessionId = sessionId;
    const target = undoTarget;
    setUndoing(true);
    try {
      const undoTargetMsg = windowRef.current.items.find((m) => m.id === target.msgId);
      const undoDocCount = undoTargetMsg?.kind === 'user' ? (undoTargetMsg.documentCount ?? 0) : 0;
      const res = await client.call<RemoteUndoResult>(
        'session.undo',
        { sessionId: reqSessionId, messageId: target.msgId },
        makeUndoTimeoutMs(undoDocCount),
      );
      const store = useRemoteStore.getState();
      store.clearStream(reqSessionId);

      const undoFilePaths = (res.attachments ?? []).filter((p) => !FILE_CHIP_IMAGE_RE.test(p));
      const restored = extractFileChips(res.text ?? '', undoFilePaths);
      const undoRaceSels = (res.selections ?? []).filter((s): s is RaceArtifactSelection =>
        !!s && typeof s === 'object' && isRaceArtifactSelection(s),
      );
      const restoredSels = extractSelections(
        restored.text,
        undoRaceSels,
        selectionChipLabeler(isZh ? 'zh' : 'en'),
      );
      const undoSessionLinks = res.sentAsGoal ? undefined : sanitizeSessionLinkDraftItems(res.sessionLinks);
      const restoredCleanText = stripSessionLinkMarkers(restoredSels.text).trimStart();

      // 切走后再回来时先使目标会话缓存失效，仅回填目标会话的草稿槽，避免污染当前会话窗口/输入态。
      if (activeSessionIdRef.current !== reqSessionId) {
        store.invalidateMessages(reqSessionId);
        store.setDraftXAgent(reqSessionId, res.sentAsGoal ? undefined : withoutXAgentDispatchId(res.xagentDispatch));
        useMobileSessionLinkStore.getState().setDraftLinks(reqSessionId, undoSessionLinks);
        if (restoredCleanText) store.setDraft(reqSessionId, restoredCleanText);
        if (restored.chips.length) setDraftFiles(reqSessionId, restored.chips);
        if (restoredSels.selections.length) store.setDraftSelections(reqSessionId, restoredSels.selections);
        if (res.images?.length) {
          store.setDraftImages(
            reqSessionId,
            res.images.map((url) => {
              const mime = url.slice(url.indexOf(':') + 1, url.indexOf(';'));
              return { mime, dataBase64: url.slice(url.indexOf(',') + 1), previewUrl: url };
            }),
          );
        }
        showToast(t('undoSuccess'));
        return;
      }

      const targetId = target.msgId;
      const curWin = windowRef.current;
      const idx = curWin.items.findIndex((m) => m.id === targetId);
      if (idx >= 0) {
        const truncatedItems = curWin.items.slice(0, idx);
        const newWin: MessageWindow = {
          sessionId: reqSessionId,
          start: curWin.start,
          total: Math.max(0, curWin.total - (curWin.items.length - idx)),
          items: truncatedItems,
        };
        commitWindow(newWin);
      }

      store.setDraftXAgent(reqSessionId, res.sentAsGoal ? undefined : withoutXAgentDispatchId(res.xagentDispatch));
      useMobileSessionLinkStore.getState().setDraftLinks(reqSessionId, undoSessionLinks);
      if (res.sentAsGoal) setXagentOpen(false);
      setGoalMode(!!res.sentAsGoal && goalCapable);
      if (restoredCleanText) {
        setInput(restoredCleanText);
        focusInputAtEnd(inputRef, restoredCleanText.length);
      }
      if (restored.chips.length) setDraftFiles(reqSessionId, restored.chips);
      if (restoredSels.selections.length) store.setDraftSelections(reqSessionId, restoredSels.selections);
      if (res.images?.length) {
        setImages(
          res.images.map((url) => {
            const mime = url.slice(url.indexOf(':') + 1, url.indexOf(';'));
            return { mime, dataBase64: url.slice(url.indexOf(',') + 1), previewUrl: url };
          }),
        );
      }
      if (res.documents?.length) setDocs(draftDocumentsFromPayload(res.documents));

      showToast(t('undoSuccess'));
      setUndoTarget(null);
      setUndoPreview(undefined);

      void loadTailWindow(reqSessionId, REFRESH_TAIL, { adaptive: true })
        .then((r) => {
          if (r && activeSessionIdRef.current === reqSessionId) {
            const merged = mergeTailWindow(windowRef.current, r.total, r.items);
            commitWindow(merged);
          }
        })
        .catch(() => undefined);
    } catch (err) {
      const switched = activeSessionIdRef.current !== reqSessionId;
      if (
        stopLossOnUndoTimeout({
          err,
          promptText: target.text,
          setInput: switched ? (text) => useRemoteStore.getState().setDraft(reqSessionId, text) : setInput,
          inputRef: switched ? ({ current: null } as RefObject<HTMLTextAreaElement>) : inputRef,
          close: switched
            ? () => undefined
            : () => {
                setUndoTarget(null);
                setUndoPreview(undefined);
              },
          toast: showToast,
        })
      ) {
        if (switched) useRemoteStore.getState().invalidateMessages(reqSessionId);
        return;
      }
      showToast(err instanceof Error ? err.message : t('undoFailed'));
      if (!switched) throw err;
    } finally {
      if (activeSessionIdRef.current === reqSessionId) {
        setUndoing(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undoTarget, undoing, sessionId, showToast, t, goalCapable, setXagentOpen]);

  return {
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
  };
}
