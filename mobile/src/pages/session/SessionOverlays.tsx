import { lazy, Suspense, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { ClipboardList, RefreshCw, Target, Zap } from 'lucide-react';
import { cleanGoalObjective } from '@shared/goal';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import { collectTurnOutline, MIN_TURNS } from '@shared/turnOutline';
import { useT } from '../../i18n';
import type { ClientState } from '../../rpc/client';
import type {
  EngineInfo,
  PendingApproval,
  RemoteEngineSwitchHandover,
  RemoteEngineSwitchPlan,
  RemoteGoalView,
  RemoteMessage,
  RemoteSessionChangeEntry,
  RemoteUndoPreview,
  RemoteWorktreeBranchResult,
  SafeSessionMeta,
  SessionSummary,
  SidechatOpenResult,
  WorktreeIsolatePrecheck,
} from '../../rpc/protocol';
import type { DraftFileRef } from '../../store/remoteStore';
import { hasOlderMessages, type MessageWindow } from '../messageWindow';
import { ApprovalCard } from '../../components/ApprovalCard';
import { BrandSpinner } from '../../components/BrandSpinner';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { HostSessionDeleteConfirm } from '../../components/HostSessionDeleteConfirm';
import CronSheet from '../../components/CronSheet';
import { EngineSwitchPicker, hasAvailableKnownEngines } from '../../components/EnginePicker';
import { ExportSheet } from '../../components/ExportSheet';
import { goalStatusLabelKey } from '../../components/GoalStatusPill';
import { LiveScreenOverlay } from '../../components/LiveScreenOverlay';
import RaceFireSheet from '../../components/RaceFireSheet';
import { SelectionViewSheet, type SelectionViewTarget } from '../../components/SelectionViewSheet';
import { SessionTitleMenu } from '../../components/SessionTitleMenu';
import { SessionUsageSheet } from '../../components/SessionUsageSheet';
import { Sheet } from '../../components/Sheet';
import SideChatOverlay from '../../components/SideChatOverlay';
import { TurnOutlineSheet } from '../../components/TurnOutlineSheet';
import { UndoSheet } from '../../components/UndoSheet';
import WorktreeMergeSheet from '../../components/WorktreeMergeSheet';
import WorktreeMigrateSheet from '../../components/WorktreeMigrateSheet';
import { XAgentConfigSheet } from '../../components/XAgentConfigSheet';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { EngineId } from '@shared/types';
import { WorkspaceFilesSheet } from '../../components/workspace/WorkspaceFilesSheet';
import { WorkspaceSheet } from '../../components/WorkspaceSheet';
import { haptics } from '../../services/haptics';
import type { EnterLeaveState } from './SessionComposerFooter';
import { groupDigits, keepProseFitDetail } from './sessionScrollHelpers';

const TerminalOverlay = lazy(() => import('../../components/TerminalOverlay'));

export interface SessionOverlaysProps {
  sessionId: string;
  session: SessionSummary;
  isZh: boolean;
  effectiveArchivedView: boolean;
  liveCapable: boolean;
  shown: RemoteMessage[];
  messages: RemoteMessage[];
  msgWindow: MessageWindow;
  turnBusy: boolean;
  listRef: RefObject<HTMLDivElement>;
  planTipMenu: EnterLeaveState;
  planPopupRef: (el: HTMLElement | null) => void;
  setShowPlanTip: (open: boolean) => void;
  togglePlanMode: (active: boolean) => void;
  goalTipMenu: EnterLeaveState;
  goalPopupRef: (el: HTMLElement | null) => void;
  setShowGoalTip: (open: boolean) => void;
  setGoalMode: (active: boolean) => void;
  goalMode?: boolean;
  activeGoal?: RemoteGoalView | null;
  swarmTipMenu?: EnterLeaveState;
  swarmPopupRef?: (el: HTMLElement | null) => void;
  setShowSwarmTip?: (open: boolean) => void;
  onToggleSwarmMode?: () => void;
  swarmIsNative?: boolean;
  showTitleMenu: boolean;
  setShowTitleMenu: (open: boolean) => void;
  titleMenuStyle: () => CSSProperties;
  forking: boolean;
  showRename: boolean;
  setShowRename: (open: boolean) => void;
  renameDraft: string;
  setRenameDraft: (v: string) => void;
  renaming: boolean;
  renameInputRef: RefObject<HTMLInputElement>;
  onSubmitRename: () => void;
  onOpenWorkspaceSheet: () => void;
  onOpenFilesSheet: () => void;
  setShowTerm: (open: boolean) => void;
  setShowLive: (open: boolean) => void;
  onTogglePin: () => void;
  onToggleLock: () => void;
  onOpenSidechat: () => void;
  onForkChat: () => void;
  onArchiveSession: () => void;
  setCronInitialCreate: (v: boolean) => void;
  setShowCron: (open: boolean) => void;
  setShowTurnOutline: (open: boolean) => void;
  setShowExport: (open: boolean) => void;
  setShowUsageSheet: (open: boolean) => void;
  engineMenu: EnterLeaveState;
  enginePopupRef: (el: HTMLElement | null) => void;
  setShowEnginePicker: (open: boolean) => void;
  showEnginePicker: boolean;
  engines: EngineInfo[];
  connState?: ClientState;
  enginesLoading?: boolean;
  onRetryLoadEngines?: () => void;
  xagentOpen: boolean;
  onCloseXAgent: () => void;
  xagentSpec?: XAgentDispatchSpec;
  onXAgentSpecChange: (spec?: XAgentDispatchSpec) => void;
  xagentFocusEngine?: EngineId;
  dshPresets: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
  forkingEngine: string | null;
  engineSwitchPlanning: string | null;
  onRequestEngineSwitch: (engineId: string, agentPreset?: string) => void;
  showApproval: boolean;
  setShowApproval: (open: boolean) => void;
  currentApproval: PendingApproval | undefined;
  canOpenFileRef: ((path: string) => void) | undefined;
  onRespondApproval: (optionId: string | string[] | null, note?: string) => Promise<unknown>;
  wsMeta: SafeSessionMeta | null;
  setWsMeta: (m: SafeSessionMeta | null) => void;
  showFiles: boolean;
  setShowFiles: (open: boolean) => void;
  filesInitialTab: 'files' | 'changes';
  workspaceRefreshKey: string;
  changesRefreshTick?: number;
  sessionChanges?: RemoteSessionChangeEntry[];
  onRequestRefreshChanges?: () => Promise<{ entries: RemoteSessionChangeEntry[]; applied: boolean }>;
  appendDraftSnippet: (snippet: string) => void;
  addDraftFileRef: (ref: DraftFileRef) => void;
  fileRefOpen: { path: string; nonce: number } | null;
  selView: SelectionViewTarget | null;
  setSelView: (v: SelectionViewTarget | null) => void;
  showWs: boolean;
  setShowWs: (open: boolean) => void;
  onWorkspaceChanged: () => void;
  showUsageSheet: boolean;
  showExport: boolean;
  showTurnOutline: boolean;
  onJumpToTurn: (msgId: string) => void;
  termOverlay: EnterLeaveState;
  liveOverlay: EnterLeaveState;
  sidechatVisible: boolean;
  sidechat: SidechatOpenResult | null;
  sidechatOpening: boolean;
  onRetrySidechat: () => void;
  onCloseSidechat: () => void;
  onSidechatPromoted: (newSessionId: string) => void;
  showToast: (msg: string, opts?: { duration?: number }) => void;
  undoTarget: { msgId: string; text: string } | null;
  setUndoTarget: (v: { msgId: string; text: string } | null) => void;
  undoPreview: RemoteUndoPreview | null | undefined;
  setUndoPreview: (v: RemoteUndoPreview | null | undefined) => void;
  undoing: boolean;
  onConfirmUndo: () => Promise<void>;
  raceFireOpen: boolean;
  setRaceFireOpen: (open: boolean) => void;
  showCron: boolean;
  cronInitialCreate: boolean;
  mergeOpen: boolean;
  setMergeOpen: (open: boolean) => void;
  onMergeChanged: () => void;
  onMergeFinalized: () => void;
  worktreeIsolatePrecheck?: WorktreeIsolatePrecheck | null;
  worktreeIsolateChecking?: boolean;
  onOpenWorktreeIsolate?: () => void;
  isolateSheetOpen?: boolean;
  setIsolateSheetOpen?: (open: boolean) => void;
  onWorktreeBranchSuccess?: (res: RemoteWorktreeBranchResult) => void;
  planWorktreeEligible?: boolean;
  planWorktreeBusy?: boolean;
  onImplementPlanInWorktree?: (requestId: string) => void;
  confirmArchivedDelete: boolean;
  setConfirmArchivedDelete: (open: boolean) => void;
  archivedBusy: boolean;
  onConfirmArchivedDelete: () => void;
  engineSwitchOver: { engineId: string; plan: RemoteEngineSwitchPlan; agentPreset?: string } | null;
  engineSwitchOverOpen: boolean;
  setEngineSwitchOverOpen: (open: boolean) => void;
  onForkToEngine: (
    engineId: string,
    handover: RemoteEngineSwitchHandover,
    progressMsg?: string,
    agentPreset?: string,
  ) => Promise<void>;
}

export function SessionOverlays(props: SessionOverlaysProps): JSX.Element {
  const t = useT();
  const {
    sessionId,
    session,
    isZh,
    effectiveArchivedView,
    liveCapable,
    shown,
    messages,
    msgWindow,
    turnBusy,
    listRef,
    planTipMenu,
    planPopupRef,
    setShowPlanTip,
    togglePlanMode,
    goalTipMenu,
    goalPopupRef,
    setShowGoalTip,
    setGoalMode,
    goalMode = false,
    activeGoal = null,
    swarmTipMenu,
    swarmPopupRef,
    setShowSwarmTip,
    onToggleSwarmMode,
    swarmIsNative,
    showTitleMenu,
    setShowTitleMenu,
    titleMenuStyle,
    forking,
    showRename,
    setShowRename,
    renameDraft,
    setRenameDraft,
    renaming,
    renameInputRef,
    onSubmitRename,
    onOpenWorkspaceSheet,
    onOpenFilesSheet,
    setShowTerm,
    setShowLive,
    onTogglePin,
    onToggleLock,
    onOpenSidechat,
    onForkChat,
    onArchiveSession,
    setCronInitialCreate,
    setShowCron,
    setShowTurnOutline,
    setShowExport,
    setShowUsageSheet,
    engineMenu,
    enginePopupRef,
    setShowEnginePicker,
    showEnginePicker,
    engines,
    connState,
    enginesLoading = false,
    onRetryLoadEngines,
    xagentOpen,
    onCloseXAgent,
    xagentSpec,
    onXAgentSpecChange,
    xagentFocusEngine,
    dshPresets,
    forkingEngine,
    engineSwitchPlanning,
    onRequestEngineSwitch,
    showApproval,
    setShowApproval,
    currentApproval,
    canOpenFileRef,
    onRespondApproval,
    wsMeta,
    setWsMeta,
    showFiles,
    setShowFiles,
    filesInitialTab,
    workspaceRefreshKey,
    changesRefreshTick,
    sessionChanges,
    onRequestRefreshChanges,
    appendDraftSnippet,
    addDraftFileRef,
    fileRefOpen,
    selView,
    setSelView,
    showWs,
    setShowWs,
    onWorkspaceChanged,
    showUsageSheet,
    showExport,
    showTurnOutline,
    onJumpToTurn,
    termOverlay,
    liveOverlay,
    sidechatVisible,
    sidechat,
    sidechatOpening,
    onRetrySidechat,
    onCloseSidechat,
    onSidechatPromoted,
    showToast,
    undoTarget,
    setUndoTarget,
    undoPreview,
    setUndoPreview,
    undoing,
    onConfirmUndo,
    raceFireOpen,
    setRaceFireOpen,
    showCron,
    cronInitialCreate,
    mergeOpen,
    setMergeOpen,
    onMergeChanged,
    onMergeFinalized,
    worktreeIsolatePrecheck,
    worktreeIsolateChecking = false,
    onOpenWorktreeIsolate,
    isolateSheetOpen = false,
    setIsolateSheetOpen,
    onWorktreeBranchSuccess,
    planWorktreeEligible = false,
    planWorktreeBusy = false,
    onImplementPlanInWorktree,
    confirmArchivedDelete,
    setConfirmArchivedDelete,
    archivedBusy,
    onConfirmArchivedDelete,
    engineSwitchOver,
    engineSwitchOverOpen,
    setEngineSwitchOverOpen,
    onForkToEngine,
  } = props;

  const swPlan = engineSwitchOver?.plan;
  const swKeep = swPlan?.keepProseFit;
  const goalTipSnapshotRef = useRef<{ fromRuntime: boolean; goal: { status: string; objective: string } | null } | null>(null);
  if (!goalTipMenu.mounted) {
    goalTipSnapshotRef.current = null;
  } else if (!goalTipMenu.leaving && (goalMode || activeGoal)) {
    goalTipSnapshotRef.current = goalMode
      ? { fromRuntime: false, goal: null }
      : { fromRuntime: true, goal: { status: activeGoal!.status, objective: activeGoal!.objective } };
  }
  const tipRuntimeGoal = goalMode
    ? null
    : (activeGoal && goalTipSnapshotRef.current?.fromRuntime !== false
        ? activeGoal
        : goalTipSnapshotRef.current?.goal ?? null);
  const goalTipFromRuntime = !!tipRuntimeGoal;

  return (
    <>
      <ComposerModeTip
        menu={planTipMenu}
        popupRef={planPopupRef}
        icon={<ClipboardList size={13} />}
        title={t('planModeTipTitle')}
        desc={t('planModeTipDesc')}
        exitLabel={t('exitPlanModeShort')}
        onClose={() => setShowPlanTip(false)}
        onExit={() => {
          setShowPlanTip(false);
          togglePlanMode(false);
        }}
      />
      <ComposerModeTip
        menu={goalTipMenu}
        popupRef={goalPopupRef}
        icon={<Target size={13} />}
        title={goalTipFromRuntime ? t(goalStatusLabelKey(tipRuntimeGoal.status)) : t('goalModeTipTitle')}
        desc={goalTipFromRuntime ? (cleanGoalObjective(tipRuntimeGoal.objective) || t('goalModeTipDesc')) : t('goalModeTipDesc')}
        exitLabel={goalTipFromRuntime ? undefined : t('exitPlanModeShort')}
        onClose={() => setShowGoalTip(false)}
        onExit={goalTipFromRuntime ? undefined : () => {
          setShowGoalTip(false);
          setGoalMode(false);
        }}
      />
      {swarmTipMenu && swarmPopupRef && setShowSwarmTip && onToggleSwarmMode && (
        <ComposerModeTip
          menu={swarmTipMenu}
          popupRef={swarmPopupRef}
          icon={<Zap size={13} fill="currentColor" />}
          title={swarmIsNative ? t('swarmOn') : t('swarmModeTipTitle')}
          desc={swarmIsNative ? t('swarmNativeTag').replace(/^[（(]|[）)]$/g, '') : t('swarmModeTipDesc')}
          exitLabel={t('exitPlanModeShort')}
          onClose={() => setShowSwarmTip(false)}
          onExit={() => {
            setShowSwarmTip(false);
            onToggleSwarmMode();
          }}
        />
      )}

      <SessionTitleMenu
        open={showTitleMenu}
        onClose={() => setShowTitleMenu(false)}
        getAnchorStyle={titleMenuStyle}
        session={session}
        archivedView={effectiveArchivedView}
        liveCapable={liveCapable}
        forking={forking}
        showTurnOutline={collectTurnOutline(shown).length >= MIN_TURNS || hasOlderMessages(msgWindow)}
        turnCount={hasOlderMessages(msgWindow) ? undefined : collectTurnOutline(shown).length}
        onRename={() => {
          setShowTitleMenu(false);
          setRenameDraft(session?.title ?? '');
          setShowRename(true);
          setTimeout(() => renameInputRef.current?.select(), 60);
        }}
        onOpenWorkspace={onOpenWorkspaceSheet}
        onOpenFiles={onOpenFilesSheet}
        onOpenTerm={() => {
          setShowTitleMenu(false);
          setShowTerm(true);
        }}
        onOpenLive={() => {
          setShowTitleMenu(false);
          setShowLive(true);
        }}
        onTogglePin={onTogglePin}
        onToggleLock={onToggleLock}
        onOpenSidechat={onOpenSidechat}
        onForkChat={onForkChat}
        onArchive={onArchiveSession}
        onCreateCron={() => {
          setShowTitleMenu(false);
          setCronInitialCreate(true);
          setShowCron(true);
        }}
        onViewCron={() => {
          setShowTitleMenu(false);
          setCronInitialCreate(false);
          setShowCron(true);
        }}
        onOpenTurnOutline={() => {
          setShowTitleMenu(false);
          setShowTurnOutline(true);
        }}
        onOpenExport={() => {
          setShowTitleMenu(false);
          setShowExport(true);
        }}
        onOpenUsage={() => {
          setShowTitleMenu(false);
          setShowUsageSheet(true);
        }}
        worktreeIsolatePrecheck={worktreeIsolatePrecheck}
        worktreeIsolateChecking={worktreeIsolateChecking}
        onOpenWorktreeIsolate={onOpenWorktreeIsolate}
      />

      <Sheet open={showRename} onClose={() => setShowRename(false)} dismissable={false}>
        <div className="text-[13px] font-medium">{t('renameChat')}</div>
        <input
          ref={renameInputRef}
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !renaming && renameDraft.trim()) onSubmitRename();
          }}
          maxLength={80}
          autoFocus
          className="mt-3 w-full rounded-xl px-3.5 py-2.5 text-[13px] outline-none"
          style={{ border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)', background: 'var(--bg-input)', color: 'var(--ink)' }}
        />
        <p className="mt-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          {t('renameHint')}
        </p>
        <div className="mt-3 flex justify-end gap-2">
          <button
            onClick={() => setShowRename(false)}
            className="rounded-full px-3.5 py-1.5 text-[12px]"
            style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
          >
            {t('cancel')}
          </button>
          <button
            onClick={onSubmitRename}
            disabled={renaming || !renameDraft.trim()}
            className="flex h-[30px] items-center gap-1.5 rounded-full px-4 py-1.5 text-[12px]"
            style={{
              background: 'var(--accent)',
              color: '#fff',
              opacity: renaming || !renameDraft.trim() ? 0.4 : 1,
            }}
          >
            {renaming ? (
              <>
                <BrandSpinner size={12} color="#fff" /> {t('savingDots')}
              </>
            ) : (
              t('ok')
            )}
          </button>
        </div>
      </Sheet>

      {engineMenu.mounted && (
        <div
          className={`fixed inset-0 z-30 ${engineMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
          style={engineMenu.leaving ? { pointerEvents: 'none' } : undefined}
          onClick={() => setShowEnginePicker(false)}
        >
          <div
            ref={enginePopupRef}
            style={{ background: 'var(--bg)', transformOrigin: 'bottom left', pointerEvents: engineMenu.leaving ? 'none' : undefined }}
            className={`rounded-sheet p-3.5 border border-line/60 popup-ambient-shadow ${engineMenu.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-0.5 text-[13px] font-medium text-ink">{isZh ? '切换引擎（将 fork 新会话）' : 'Switch Engine (forks new session)'}</div>
            <p className="mt-1 px-0.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              {isZh ? '当前对话上下文完整保留在新分支中；原会话不受影响。' : 'Current context is carried over to the new branch; original session remains unchanged.'}
            </p>
            <div className="mt-3">
              {hasAvailableKnownEngines(engines) ? (
                <EngineSwitchPicker
                  open={showEnginePicker}
                  engines={engines}
                  currentEngine={session.engine}
                  currentPreset={session.agentPreset}
                  dshPresets={dshPresets}
                  disabled={forkingEngine !== null || engineSwitchPlanning !== null}
                  onSwitch={onRequestEngineSwitch}
                />
              ) : enginesLoading || connState === 'connecting' || connState === 'authenticating' ? (
                <div className="flex items-center justify-center gap-2 rounded-2xl bg-bg-panel px-3 py-3 text-[12px] text-ink-faint">
                  <BrandSpinner size={13} color="var(--accent)" />
                  <span>{t('loadingEngines')}</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => onRetryLoadEngines?.()}
                  className="flex w-full items-center justify-center gap-2 rounded-2xl bg-bg-panel px-3 py-3 text-[12px] text-ink-soft transition active:scale-[0.98] active:bg-bg-hover"
                >
                  <RefreshCw size={13} className="shrink-0 text-ink-faint" />
                  <span>{t('noOptions')} · {t('retry')}</span>
                </button>
              )}
            </div>
            {(forkingEngine || engineSwitchPlanning) && (
              <p className="mt-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                {isZh ? '正在复制上下文并启动新引擎，可能需要几十秒…' : 'Copying context and launching new engine, may take tens of seconds…'}
              </p>
            )}
          </div>
        </div>
      )}

      <Sheet
        open={showApproval && !!currentApproval}
        onClose={() => {
          if (!planWorktreeBusy) setShowApproval(false);
        }}
        dismissable={!(planWorktreeBusy && currentApproval && isPlanReviewSurface(currentApproval))}
        dock={Boolean(currentApproval && isPlanReviewSurface(currentApproval))}
        cardClassName={currentApproval && isPlanReviewSurface(currentApproval) ? 'h-[85vh] max-h-[88vh] flex flex-col p-0' : ''}
      >
        {currentApproval && (
          <ApprovalCard
            key={currentApproval.requestId}
            card={currentApproval}
            dock={isPlanReviewSurface(currentApproval)}
            onOpenFile={canOpenFileRef}
            onImplementInWorktree={planWorktreeEligible ? onImplementPlanInWorktree : undefined}
            worktreeBusy={planWorktreeBusy}
            onSnooze={() => {
              if (!planWorktreeBusy) setShowApproval(false);
            }}
            onClose={() => void onRespondApproval(null)}
            onDone={() => {
              /* 应答成功：等 resolved 推送移除本卡（自动收起或切下一张）。 */
            }}
          />
        )}
      </Sheet>

      {wsMeta && wsMeta.id === sessionId && (
        <WorkspaceFilesSheet
          open={showFiles}
          sessionId={sessionId}
          meta={wsMeta}
          initialTab={filesInitialTab}
          refreshKey={workspaceRefreshKey}
          changesRefreshTick={changesRefreshTick}
          externalChanges={sessionChanges}
          onRequestRefreshChanges={onRequestRefreshChanges}
          onClose={() => setShowFiles(false)}
          onAddToDraft={appendDraftSnippet}
          onAddFileRef={addDraftFileRef}
          openFile={fileRefOpen}
        />
      )}

      <SelectionViewSheet open={selView !== null} onClose={() => setSelView(null)} sessionId={sessionId} target={selView} />

      {wsMeta && wsMeta.id === sessionId && (
        <WorkspaceSheet
          open={showWs}
          meta={wsMeta}
          onClose={() => setShowWs(false)}
          onChanged={(m) => {
            setWsMeta(m);
            onWorkspaceChanged();
          }}
        />
      )}

      <SessionUsageSheet
        open={showUsageSheet}
        onClose={() => setShowUsageSheet(false)}
        sessionId={sessionId}
        messages={messages}
        sessionCreatedAt={session?.createdAt}
      />

      <ExportSheet
        open={showExport}
        onClose={() => setShowExport(false)}
        sessionId={sessionId}
        sessionTitle={session?.title}
        sessionCwd={session?.cwd}
      />

      <TurnOutlineSheet
        open={showTurnOutline}
        onClose={() => setShowTurnOutline(false)}
        sessionId={sessionId}
        localMessages={shown}
        hasOlder={hasOlderMessages(msgWindow)}
        turnBusy={turnBusy}
        scrollRef={listRef}
        onJump={onJumpToTurn}
      />

      {termOverlay.mounted && session && (
        <Suspense fallback={null}>
          <TerminalOverlay
            sessionId={session.id}
            cwd={session.cwd}
            leaving={termOverlay.leaving}
            onClose={() => setShowTerm(false)}
          />
        </Suspense>
      )}

      {liveOverlay.mounted && (
        <LiveScreenOverlay
          sessionId={sessionId}
          messages={messages}
          leaving={liveOverlay.leaving}
          onClose={() => setShowLive(false)}
        />
      )}

      {sidechatVisible && (
        <SideChatOverlay
          branch={sidechat}
          opening={sidechatOpening}
          onRetry={onRetrySidechat}
          onClose={onCloseSidechat}
          onPromoted={onSidechatPromoted}
          onToast={showToast}
        />
      )}

      <XAgentConfigSheet
        open={xagentOpen}
        onClose={onCloseXAgent}
        spec={xagentSpec}
        onChange={onXAgentSpecChange}
        engines={engines}
        focusEngine={xagentFocusEngine}
      />

      <UndoSheet
        open={!!undoTarget}
        promptText={undoTarget?.text}
        preview={undoPreview}
        onConfirm={onConfirmUndo}
        onClose={() => {
          if (!undoing) {
            setUndoTarget(null);
            setUndoPreview(undefined);
          }
        }}
      />

      <RaceFireSheet
        open={raceFireOpen}
        onClose={() => setRaceFireOpen(false)}
        sessionId={sessionId}
        historyWindow={msgWindow}
      />

      <CronSheet
        open={showCron}
        onClose={() => setShowCron(false)}
        sessionId={sessionId}
        initialCreate={cronInitialCreate}
      />

      <WorktreeMergeSheet
        open={mergeOpen}
        sessionId={sessionId}
        busy={turnBusy}
        onClose={() => setMergeOpen(false)}
        onChanged={onMergeChanged}
        onFinalized={onMergeFinalized}
      />

      <WorktreeMigrateSheet
        open={isolateSheetOpen}
        sessionId={sessionId}
        initialPrecheck={worktreeIsolatePrecheck}
        onClose={() => setIsolateSheetOpen?.(false)}
        onSuccess={(res) => onWorktreeBranchSuccess?.(res)}
      />

      <HostSessionDeleteConfirm
        sessionIds={sessionId}
        open={confirmArchivedDelete}
        title={t('archivedDeleteConfirmTitle')}
        message={t('archivedDeleteConfirmMessage')}
        confirmLabel={t('archivedDelete')}
        danger
        busy={archivedBusy}
        onConfirm={onConfirmArchivedDelete}
        onClose={() => {
          if (!archivedBusy) setConfirmArchivedDelete(false);
        }}
      />

      <ConfirmDialog
        open={engineSwitchOverOpen}
        title={t('engineSwitchOverTitle')}
        message={[
          swPlan?.overReason === 'single-prompt-limit'
            ? t('engineSwitchOverBodyLimit', {
                chars: groupDigits(swPlan.seedChars),
                tokens: groupDigits(swPlan.estTokens),
              })
            : t('engineSwitchOverBody', {
                tokens: swPlan ? groupDigits(swPlan.estTokens) : '',
                window: swPlan?.window ? groupDigits(swPlan.window) : '—',
                pct: swPlan?.ratio != null ? `${Math.round(swPlan.ratio * 100)}%` : '—',
              }),
          keepProseFitDetail(t, swPlan ?? null),
          swKeep ? '' : swPlan?.window == null ? t('engineSwitchOverKeepProseNoWindow') : '',
        ]
          .filter(Boolean)
          .join('\n\n')}
        {...(swKeep
          ? {
              secondaryLabel: (() => {
                const diffKept = swKeep.compactedDiffOutputs ?? 0;
                const rawKept = Math.max(0, swKeep.keptToolOutputs - diffKept);
                if (diffKept > 0) {
                  return rawKept > 0
                    ? t('engineSwitchOverKeepProseWithDiff', { kept: String(rawKept), diff: String(diffKept) })
                    : t('engineSwitchOverKeepProseDiffOnly', { diff: String(diffKept) });
                }
                return swKeep.keptToolOutputs > 0
                  ? t('engineSwitchOverKeepProse', { kept: String(swKeep.keptToolOutputs) })
                  : t('engineSwitchOverKeepProseNone');
              })(),
              onSecondary: () => {
                const target = engineSwitchOver?.engineId;
                const preset = engineSwitchOver?.agentPreset;
                setEngineSwitchOverOpen(false);
                if (target) void onForkToEngine(target, { mode: 'keep-prose' }, undefined, preset);
              },
            }
          : {})}
        onClose={() => setEngineSwitchOverOpen(false)}
      />
    </>
  );
}

function ComposerModeTip({
  menu,
  popupRef,
  icon,
  title,
  desc,
  exitLabel,
  onClose,
  onExit,
}: {
  menu: EnterLeaveState;
  popupRef: (el: HTMLElement | null) => void;
  icon: ReactNode;
  title: string;
  desc: string;
  exitLabel?: string;
  onClose: () => void;
  onExit?: () => void;
}): JSX.Element | null {
  if (!menu.mounted) return null;
  return (
    <div
      className={`fixed inset-0 z-30 ${menu.leaving ? 'overlay-out' : 'overlay-in'}`}
      style={menu.leaving ? { pointerEvents: 'none' } : undefined}
      onClick={onClose}
    >
      <div
        ref={popupRef}
        style={{ background: 'var(--bg)', transformOrigin: 'bottom left', pointerEvents: menu.leaving ? 'none' : undefined }}
        className={`rounded-2xl px-3.5 py-2.5 shadow-2xl border border-white/10 ${menu.leaving ? 'pop-out' : 'pop-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <div
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
              style={{ background: 'var(--accent)', color: '#fff' }}
            >
              {icon}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
                {title}
              </div>
              <div className="truncate text-[11px] leading-tight mt-0.5" style={{ color: 'var(--ink-soft)' }}>
                {desc}
              </div>
            </div>
          </div>
          {exitLabel && onExit && (
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                onExit();
              }}
              className="flex shrink-0 items-center rounded-full px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95 shadow-xs"
              style={{ background: 'var(--bg-active)', color: 'var(--ink)' }}
            >
              {exitLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
