import type { MutableRefObject, ReactNode, RefObject } from 'react';
import { Fragment, useEffect, useRef } from 'react';
import {
  ArchiveRestore,
  Bookmark,
  ClipboardList,
  Flame,
  Hand,
  Image as ImageIcon,
  Link2,
  Mic,
  Paperclip,
  Plus,
  ShieldCheck,
  Square,
  Target,
  Trash2,
  Zap,
} from 'lucide-react';
import type { ComposerActionId } from '@shared/composerLayout';
import { deriveSessionLinkExecutionPlan } from '@shared/sessionLink';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { EffectiveHostRaceLock, RaceCloneSource } from '@shared/raceM3Ui';
import { normalizeEngineId } from '@shared/domain/engine';
import { permissionModesFor } from '@shared/permissionModes';
import { useT } from '../../i18n';
import { addImageFiles, triggerImagePicker } from '../../services/images';
import { haptics } from '../../services/haptics';
import type { SessionRuntimeView, SessionSummary } from '../../rpc/protocol';
import type { RaceArtifactSelection } from '@shared/types';
import {
  useRemoteStore,
  type DraftDocument,
  type DraftFileRef,
  type LocalImage as DraftImage,
} from '../../store/remoteStore';
import { engineDisplayLabel } from '@shared/types';
import {
  AddFileMenuItem,
  DocumentDraftRow,
  FileChipDraftRow,
  ImageDraftRow,
  SelectionChipDraftRow,
} from '../../components/AttachmentDraftRow';
import { BrandSpinner } from '../../components/BrandSpinner';
import {
  handleMobileComposerKeyDown,
  MobileComposerBarExpandButton,
  MobileComposerCornerCollapse,
  MobileComposerExpandShell,
  MobileMoreMenuExpandItem,
  resolveMobileComposerViewProps,
} from '../../components/ComposerExpandShell';
import { ConnIndicator } from '../../components/ConnIndicator';
import { DeviceOverloadIndicator } from '../../components/DeviceOverloadIndicator';
import { EngineIcon } from '../../components/EngineIcon';
import { Lightbox } from '../../components/Lightbox';
import { MobileAntigravitySessionSwitch } from '../../components/MobileAntigravitySessionSwitch';
import { switchPermissionMode } from '../../components/permissionSwitch';
import { RaceHorse } from '../../components/RaceHorse';
import {
  MobileHostRaceLockBanner,
  MobileRaceMenuRows,
} from '../../components/RaceM3Controls';
import { MobileSelect } from '../../components/SelectSheet';
import { ContextRing, ModelEffortPicker, TowerSwitch } from '../../components/SessionToolbar';
import { SlashSheet } from '../../components/SlashSheet';
import { AtSessionSheet } from '../../components/AtSessionSheet';
import { SessionLinkDraftRow } from '../../components/SessionLinkDraftRow';
import type { SessionLinkCandidate, SessionLinkDraftItem, SessionLinkMode } from '@shared/sessionLink';
import { Ic } from '../../components/TurnParts';
import { VoiceInputOverlay } from '../../components/VoiceInputOverlay';
import { XAgentTriggerMenuItem, XAgentQuickButton } from '../../components/XAgentTriggerMenuItem';
import { XAgentDraftRow } from '../../components/XAgentDraftRow';
import type { XAgentDraftChipViewModel } from '@shared-ui/hooks/useXAgentDraftController';
import { useSessionComposerLayout } from './useSessionComposerLayout';
import { TOUCH } from './sessionScrollHelpers';

export interface EnterLeaveState {
  mounted: boolean;
  leaving: boolean;
}

export interface SessionComposerFooterProps {
  sessionId: string;
  session: SessionSummary;
  isZh: boolean;
  effectiveArchivedView: boolean;
  topRails: ReactNode;
  showExpandedInput: boolean;
  collapsedSlotHeight: number;
  composerSlotRef: RefObject<HTMLDivElement>;
  collapseExpandedInput: () => void;
  toggleExpandedInput: () => void;
  isOverThreeLines: boolean;
  images: DraftImage[];
  setImages: (update: DraftImage[] | ((prev: DraftImage[]) => DraftImage[])) => void;
  imageLimit: number;
  previewIndex: number | null;
  setPreviewIndex: (idx: number | null) => void;
  removeDraftImage: (previewUrl: string) => void;
  docs: DraftDocument[];
  removeDocument: (id: string) => void;
  fileChips: DraftFileRef[];
  onRemoveFileChip: (index: number) => void;
  selectionChips?: RaceArtifactSelection[];
  onOpenSelectionChip?: (sel: RaceArtifactSelection) => void;
  onRemoveSelectionChip?: (id: string) => void;
  hasAttachmentRows: boolean;
  xagentCapable: boolean;
  xagentActive: boolean;
  xagentSummary?: string;
  xagentChips: readonly XAgentDraftChipViewModel[];
  onOpenXAgent: () => void;
  onEditXAgentChip: (chip: XAgentDraftChipViewModel) => void;
  onRemoveXAgentChip: (chip: XAgentDraftChipViewModel) => void;
  inputRef: RefObject<HTMLTextAreaElement>;
  fileInputRef: RefObject<HTMLInputElement>;
  engineBtnRef: RefObject<HTMLButtonElement>;
  planBtnRef: RefObject<HTMLButtonElement>;
  goalBtnRef: RefObject<HTMLButtonElement>;
  swarmBtnRef?: RefObject<HTMLButtonElement>;
  input: string;
  setInput: (value: string) => void;
  rememberInputCaret: (el: HTMLTextAreaElement) => void;
  trackCaret: (el: HTMLTextAreaElement) => void;
  recordSelection: (el: HTMLTextAreaElement) => void;
  tailLoaded: boolean;
  goalMode: boolean;
  swarmMode?: boolean;
  queueBusy: boolean;
  busy: boolean;
  bgRunning: boolean;
  isPlan: boolean;
  slashOpen: boolean;
  slashQuery: string | null;
  onAcceptSlash: (name: string) => void;
  onDismissSlash: () => void;
  atSessionQuery?: string | null;
  onPickAtSession?: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  onDismissAtSession?: () => void;
  sessionLinks?: readonly SessionLinkDraftItem[];
  sessionLinkCapable?: boolean;
  onOpenSessionLink?: () => void;
  onOpenPrompts?: () => void;
  onEditSessionLink?: (item: SessionLinkDraftItem) => void;
  onRemoveSessionLink?: (linkId: string) => void;
  sttEnabled: boolean;
  sttActive: boolean;
  sttReady: boolean;
  sttLiveText: string;
  sttVolume: number;
  onToggleVoiceInput: () => void;
  onStopVoiceInput: () => void;
  onOpenEnginePicker: () => void;
  moreMenu: EnterLeaveState;
  setShowMore: (open: boolean) => void;
  pickDocuments: (beforePick?: () => void) => void;
  unfinishedRaceId: string | null;
  doneRaces?: RaceViewModel<string>[];
  lastFinishedRaceId: string | null;
  hostRaceLock?: EffectiveHostRaceLock | null;
  hostRaceLocked?: boolean;
  onUnlockRaceHost?: () => void;
  onCloneRace?: (clone: RaceCloneSource) => void;
  onOpenRaceFire: () => void;
  runtime: SessionRuntimeView | undefined;
  sessionRunning: boolean;
  planCapable: boolean;
  goalCapable: boolean;
  towerCapable: boolean;
  towerActive: boolean;
  onTogglePlanMode: (next: boolean) => void;
  onToggleGoalMode: (next: boolean) => void;
  onToggleSwarmMode?: () => void;
  onSetTowerMode: (next: boolean) => void;
  setShowPlanTip: (update: boolean | ((v: boolean) => boolean)) => void;
  setShowGoalTip: (update: boolean | ((v: boolean) => boolean)) => void;
  setShowSwarmTip?: (update: boolean | ((v: boolean) => boolean)) => void;
  turnBusy: boolean;
  sending: boolean;
  enqueuing: boolean;
  inFlight: boolean;
  hasDraft: boolean;
  isStarting: boolean;
  awaiting: boolean;
  stopping: boolean;
  stopFlipped: boolean;
  flipBack: boolean;
  setFlipBack: (v: boolean) => void;
  actionBtnRef: MutableRefObject<HTMLButtonElement | null>;
  onActionClick: () => void;
  onActionTouchStart: (e: React.TouchEvent<HTMLButtonElement>) => void;
  onActionTouchMove: (e: React.TouchEvent<HTMLButtonElement>) => void;
  onActionTouchEnd: () => void;
  onActionContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onSend: () => void;
  onStopTurn: () => void;
  showToast: (msg: string, opts?: { duration?: number; loading?: boolean }) => void;
  archivedBusy: boolean;
  onRestoreArchived: () => void;
  onRequestDeleteArchived: () => void;
}

function permissionModeLabel(mode: string, t: ReturnType<typeof useT>): string {
  if (mode === 'auto') return t('permAuto');
  if (mode === 'yolo') return 'YOLO';
  return t('permAsk');
}

function PermissionMenuRow({
  sessionId,
  engine,
  runtime,
  sessionRunning,
  onClose,
}: {
  sessionId: string;
  engine: string;
  runtime: SessionRuntimeView | undefined;
  sessionRunning: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const engineId = normalizeEngineId(engine);
  const modes = runtime?.modes?.available?.length
    ? runtime.modes.available
    : engineId
      ? [...permissionModesFor(engineId)]
      : [];
  if (modes.length <= 1) return null;
  const mode = runtime?.modes?.current ?? 'default';
  const PermIcon = mode === 'yolo' ? Flame : mode === 'auto' ? ShieldCheck : Hand;
  const permTint = mode === 'yolo' ? 'text-warn' : mode === 'auto' ? 'text-ok' : 'text-info';
  return (
    <MobileSelect
      title={t('permission')}
      value={mode}
      options={modes.map((m) => ({ value: m, label: permissionModeLabel(m, t) }))}
      onChange={(m) =>
        switchPermissionMode({
          sessionId,
          engine,
          from: mode,
          to: m,
          busy: sessionRunning,
          closeMenu: onClose,
        })
      }
      searchable={false}
      renderTrigger={(selected, handleOpen) => (
        <div
          onClick={handleOpen}
          className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <PermIcon size={14} className={permTint} />
          </span>
          <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">{t('permission')}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleOpen();
            }}
            className="shrink-0 whitespace-nowrap rounded-full border border-line/60 bg-bg-panel px-2.5 py-0.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95"
          >
            <span className="font-mono">{selected?.label ?? permissionModeLabel(mode, t)}</span>
          </button>
        </div>
      )}
    />
  );
}

function PermissionInlineTrigger({
  sessionId,
  engine,
  runtime,
  sessionRunning,
}: {
  sessionId: string;
  engine: string;
  runtime: SessionRuntimeView | undefined;
  sessionRunning: boolean;
}): JSX.Element | null {
  const t = useT();
  const engineId = normalizeEngineId(engine);
  const modes = runtime?.modes?.available?.length
    ? runtime.modes.available
    : engineId
      ? [...permissionModesFor(engineId)]
      : [];
  if (modes.length <= 1) return null;
  const mode = runtime?.modes?.current ?? 'default';
  const PermIcon = mode === 'yolo' ? Flame : mode === 'auto' ? ShieldCheck : Hand;
  const tint = mode === 'yolo' ? 'var(--warn)' : mode === 'auto' ? 'var(--ok)' : 'var(--info)';
  return (
    <MobileSelect
      title={t('permission')}
      value={mode}
      options={modes.map((m) => ({ value: m, label: permissionModeLabel(m, t) }))}
      onChange={(m) =>
        switchPermissionMode({
          sessionId,
          engine,
          from: mode,
          to: m,
          busy: sessionRunning,
        })
      }
      searchable={false}
      renderTrigger={(_selected, handleOpen) => (
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={handleOpen}
          aria-label={t('permission')}
          className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
          style={{ color: tint }}
        >
          <PermIcon size={14} />
        </button>
      )}
    />
  );
}

function MobileInlineModeButton({
  icon,
  label,
  active,
  direct,
  onDirect,
  onTip,
  buttonRef,
}: {
  icon: ReactNode;
  label: string;
  active: boolean;
  direct: boolean;
  onDirect: () => void;
  onTip: () => void;
  buttonRef?: RefObject<HTMLButtonElement>;
}): JSX.Element {
  return (
    <button
      ref={buttonRef}
      type="button"
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => {
        haptics.impact('light');
        if (direct) onDirect();
        else onTip();
      }}
      aria-label={label}
      aria-pressed={direct ? active : undefined}
      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
      style={{ color: direct && !active ? 'var(--ink-soft)' : 'var(--accent)' }}
    >
      {icon}
    </button>
  );
}

function VoiceInlineButton({
  active,
  onToggle,
}: {
  active: boolean;
  onToggle: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={active ? t('voiceTapToStop') : t('sttTitle')}
      aria-pressed={active}
      className={`relative flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 ${
        active ? 'voice-recording-active text-white' : 'text-ink-soft'
      }`}
      style={{
        background: active ? 'var(--err)' : 'transparent',
        boxShadow: active ? '0 0 14px rgba(220, 38, 38, 0.35)' : 'none',
      }}
    >
      {active ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
    </button>
  );
}

export function SessionComposerFooter(props: SessionComposerFooterProps): JSX.Element {
  const t = useT();
  const {
    sessionId,
    session,
    isZh,
    effectiveArchivedView,
    topRails,
    showExpandedInput,
    collapsedSlotHeight,
    composerSlotRef,
    collapseExpandedInput,
    toggleExpandedInput,
    isOverThreeLines,
    images,
    setImages,
    imageLimit,
    previewIndex,
    setPreviewIndex,
    removeDraftImage,
    docs,
    removeDocument,
    fileChips,
    onRemoveFileChip,
    selectionChips,
    onOpenSelectionChip,
    onRemoveSelectionChip,
    hasAttachmentRows,
    xagentCapable,
    xagentActive,
    xagentSummary,
    xagentChips,
    onOpenXAgent,
    onEditXAgentChip,
    onRemoveXAgentChip,
    inputRef,
    fileInputRef,
    engineBtnRef,
    planBtnRef,
    goalBtnRef,
    swarmBtnRef,
    input,
    setInput,
    rememberInputCaret,
    trackCaret,
    recordSelection,
    tailLoaded,
    goalMode,
    swarmMode = false,
    queueBusy,
    busy,
    bgRunning,
    isPlan,
    slashOpen,
    slashQuery,
    onAcceptSlash,
    onDismissSlash,
    atSessionQuery = null,
    onPickAtSession,
    onDismissAtSession,
    sessionLinks = [],
    sessionLinkCapable = true,
    onOpenSessionLink,
    onOpenPrompts,
    onEditSessionLink,
    onRemoveSessionLink,
    sttEnabled,
    sttActive,
    sttReady,
    sttLiveText,
    sttVolume,
    onToggleVoiceInput,
    onStopVoiceInput,
    onOpenEnginePicker,
    moreMenu,
    setShowMore,
    pickDocuments,
    unfinishedRaceId,
    doneRaces,
    lastFinishedRaceId,
    hostRaceLock,
    hostRaceLocked = false,
    onUnlockRaceHost,
    onCloneRace,
    onOpenRaceFire,
    runtime,
    sessionRunning,
    planCapable,
    goalCapable,
    towerCapable,
    towerActive,
    onTogglePlanMode,
    onToggleGoalMode,
    onToggleSwarmMode,
    onSetTowerMode,
    setShowPlanTip,
    setShowGoalTip,
    setShowSwarmTip,
    turnBusy,
    sending,
    enqueuing,
    inFlight,
    hasDraft,
    isStarting,
    awaiting,
    stopping,
    stopFlipped,
    flipBack,
    setFlipBack,
    actionBtnRef,
    onActionClick,
    onActionTouchStart,
    onActionTouchMove,
    onActionTouchEnd,
    onActionContextMenu,
    onSend,
    onStopTurn,
    showToast,
    archivedBusy,
    onRestoreArchived,
    onRequestDeleteArchived,
  } = props;

  const accountSwitchingSlot = useRemoteStore((s) => s.antigravityAccountSwitching?.[sessionId]);
  const cardRef = useRef<HTMLDivElement>(null);
  const composerLayout = useSessionComposerLayout({
    cardRef,
    engine: session.engine,
    runtime,
    isPlan,
    planCapable,
    goalCapable,
    goalMode,
    swarmMode,
    towerCapable,
    towerActive,
    raceActive: !!unfinishedRaceId,
    xagentCapable,
    xagentActive,
    sessionLinkCapable,
    sessionLinkActive: sessionLinks.length > 0,
    promptsSupported: Boolean(onOpenPrompts),
    sttEnabled,
    sttActive,
    isOverThreeLines,
    showExpandedInput,
  });
  const {
    hide,
    hideEffort,
    hideContextRing,
    hideModelProvider,
    menuActions,
    menuActive,
    placements,
    expandVisible,
    supported,
    orderedActions,
    active,
    voiceCapable,
  } = composerLayout;
  const permissionCapable = supported.permission === true;
  const goalActive = !!runtime?.goal;
  const goalOn = goalMode || goalActive;

  useEffect(() => {
    if (placements.plan === 'inline' || hide.plan) setShowPlanTip(false);
    if (placements.goal === 'inline' || hide.goal) setShowGoalTip(false);
    if (placements.swarm === 'inline' || hide.swarm) setShowSwarmTip?.(false);
  }, [
    placements.plan,
    placements.goal,
    placements.swarm,
    hide.plan,
    hide.goal,
    hide.swarm,
    setShowPlanTip,
    setShowGoalTip,
    setShowSwarmTip,
  ]);

  const openRaceInline = (): void => {
    haptics.impact('light');
    if (unfinishedRaceId) {
      location.hash = `race/${unfinishedRaceId}`;
      return;
    }
    onOpenRaceFire();
  };

  const hasAnyDraftRows = hasAttachmentRows || xagentChips.length > 0;
  // 只统计实际位于 xagent 之前的草稿行；sessionLinks 在其下方，不能把首行误判成附件后。
  const hasAttachmentsAboveXAgent = images.length > 0 || docs.length > 0 || fileChips.length > 0 || Boolean(selectionChips?.length);
  const dispatchTarget = deriveSessionLinkExecutionPlan(sessionLinks).dispatchTarget;
  const dispatchTitle = dispatchTarget ? dispatchTarget.targetTitle || dispatchTarget.targetSessionId : undefined;
  const { draftRowClass, textareaClass, enterKeyHint } = resolveMobileComposerViewProps({
    touch: TOUCH,
    expanded: showExpandedInput,
    hasAttachmentRows: hasAnyDraftRows,
  });

  return (
    <>
      {!effectiveArchivedView && (
        <MobileComposerExpandShell
          expanded={showExpandedInput}
          collapsedSlotHeight={collapsedSlotHeight}
          slotRef={composerSlotRef}
          cardRef={cardRef}
          topRails={topRails}
          aboveCard={
            <>
              <Lightbox
                srcs={images.map((im) => im.previewUrl)}
                index={previewIndex}
                onIndexChange={setPreviewIndex}
                onClose={() => setPreviewIndex(null)}
              />
              {atSessionQuery !== null && onPickAtSession && onDismissAtSession && (
                <AtSessionSheet
                  sessionId={sessionId}
                  query={atSessionQuery}
                  inside={showExpandedInput}
                  onPick={onPickAtSession}
                  onDismiss={onDismissAtSession}
                />
              )}
              {slashOpen && (
                <SlashSheet
                  sessionId={sessionId}
                  query={slashQuery}
                  starting={session.status === 'starting'}
                  inside={showExpandedInput}
                  onPick={onAcceptSlash}
                  onDismiss={onDismissSlash}
                />
              )}
              <VoiceInputOverlay
                active={sttActive}
                ready={sttReady}
                interimText={sttLiveText}
                volume={sttVolume}
                onComplete={onStopVoiceInput}
              />
            </>
          }
          footerStatus={
            <div className="mt-1 flex items-center justify-center gap-1.5">
              <DeviceOverloadIndicator compact />
              <ConnIndicator compact />
            </div>
          }
        >
          <MobileComposerCornerCollapse expanded={showExpandedInput} onCollapse={collapseExpandedInput} />
          <ImageDraftRow
            images={images}
            onOpen={setPreviewIndex}
            onRemove={removeDraftImage}
            className={draftRowClass}
          />
          <DocumentDraftRow
            docs={docs}
            onRemove={removeDocument}
            className={draftRowClass}
          />
          <FileChipDraftRow
            chips={fileChips}
            removeLabel={t('removeFileRef')}
            onRemove={onRemoveFileChip}
          />
          {selectionChips && selectionChips.length > 0 && onRemoveSelectionChip && (
            <SelectionChipDraftRow
              chips={selectionChips}
              removeLabel={t('removeSelectionRef')}
              onOpen={onOpenSelectionChip}
              onRemove={onRemoveSelectionChip}
            />
          )}
          {xagentChips.length > 0 && (
            <XAgentDraftRow
              chips={xagentChips}
              canAdd={xagentCapable}
              onEdit={onEditXAgentChip}
              onRemove={onRemoveXAgentChip}
              onAdd={onOpenXAgent}
              addLabel={t('xagentAddTarget')}
              removeLabel={t('xagentRemoveTarget')}
              hasAttachmentsAbove={hasAttachmentsAboveXAgent}
            />
          )}
          {sessionLinks.length > 0 && onEditSessionLink && onRemoveSessionLink && (
            <SessionLinkDraftRow
              items={sessionLinks}
              onEdit={onEditSessionLink}
              onRemove={onRemoveSessionLink}
              hasAttachmentsAbove={hasAttachmentRows || xagentChips.length > 0}
            />
          )}
          {hostRaceLock?.locked && hostRaceLocked && onUnlockRaceHost && (
            <MobileHostRaceLockBanner onUnlockOnce={onUnlockRaceHost} />
          )}
          <textarea
            ref={inputRef}
            value={input}
            disabled={hostRaceLocked}
            onChange={(e) => {
              setInput(e.target.value);
              rememberInputCaret(e.currentTarget);
            }}
            onSelect={(e) => trackCaret(e.currentTarget)}
            onClick={(e) => trackCaret(e.currentTarget)}
            onKeyUp={(e) => trackCaret(e.currentTarget)}
            onFocus={(e) => recordSelection(e.currentTarget)}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItems = items.filter((it) => it.type.startsWith('image/'));
              if (imageItems.length > 0) {
                e.preventDefault();
                const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
                addImageFiles(files, images, setImages, showToast, { limit: imageLimit });
              }
            }}
            onKeyDown={(e) =>
              handleMobileComposerKeyDown(e, {
                touch: TOUCH,
                expanded: showExpandedInput,
                tailLoaded,
                onCollapse: collapseExpandedInput,
                onSend,
              })
            }
            enterKeyHint={enterKeyHint}
            rows={1}
            placeholder={
              goalMode
                ? t('inputPlaceholderGoal')
                : swarmMode
                  ? t('swarmModePlaceholder')
                  : dispatchTitle
                    ? t(
                        dispatchTarget?.includeSourceContext
                          ? 'sessionLinkDispatchPlaceholderWithCtx'
                          : 'sessionLinkDispatchPlaceholder',
                        { title: dispatchTitle },
                      )
                    : queueBusy
                      ? isZh
                        ? '执行中…（发送即排队）'
                        : 'Running… (send to queue)'
                      : busy
                        ? isZh
                          ? '引擎启动中…（发送后自动投递）'
                          : 'Starting… (auto deliver)'
                        : bgRunning
                          ? t('inputBgRunning')
                          : isPlan
                            ? t('inputPlaceholderPlan')
                            : t('inputPlaceholder')
            }
            className={textareaClass}
          />
          {/* 控件行：与桌面 Composer 同构 —— 左侧引擎/＋，弹性空位，模型/思考深度/上下文紧贴发送钮 */}
          <div className="flex shrink-0 items-center px-2 pb-2">
            <div className="flex shrink-0 items-center">
              <button
                ref={engineBtnRef}
                onClick={onOpenEnginePicker}
                aria-label={t('engineAria', { name: engineDisplayLabel(session.engine) })}
                className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition hover:text-ink active:bg-bg-hover active:text-ink active:scale-90"
              >
                <EngineIcon engine={session.engine} size={15.5} />
              </button>
              <div className="relative -ml-1 shrink-0 self-center">
                <button
                  onClick={() => {
                    haptics.impact('light');
                    setShowMore(true);
                  }}
                  aria-label={
                    accountSwitchingSlot !== undefined
                      ? t('antigravitySessionSwitchInProgress', { n: accountSwitchingSlot })
                      : t('sessionOptions')
                  }
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition active:bg-bg-hover active:scale-90"
                  style={{
                    color: menuActive ? 'var(--accent)' : 'var(--ink-soft)',
                  }}
                >
                  {accountSwitchingSlot !== undefined ? (
                    <BrandSpinner size={14} color="var(--accent)" />
                  ) : (
                    <Plus size={16} strokeWidth={2} />
                  )}
                </button>
                {moreMenu.mounted && (
                  <>
                    <div
                      className={`fixed inset-0 z-30 ${moreMenu.leaving ? 'overlay-out' : 'overlay-in'}`}
                      style={moreMenu.leaving ? { pointerEvents: 'none' } : undefined}
                      onClick={() => setShowMore(false)}
                    />
                    <div
                      style={{
                        background: 'var(--bg)',
                        pointerEvents: moreMenu.leaving ? 'none' : undefined,
                        transformOrigin: 'bottom left',
                      }}
                      className={`absolute bottom-full left-0 z-40 mb-1 w-[min(284px,calc(100vw-59px))] rounded-sheet p-2.5 border border-line/60 popup-ambient-shadow ${moreMenu.leaving ? 'pop-out' : 'pop-in'}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="pl-[13px] pr-2.5 pt-1 pb-1.5 text-[13px] font-semibold text-ink">{t('sessionOptions')}</div>
                      <div className="space-y-0.5">
                        {(() => {
                          const togglePlan = (): void => {
                            haptics.impact('light');
                            onTogglePlanMode(!isPlan);
                            setShowMore(false);
                          };
                          const toggleGoal = (): void => {
                            haptics.impact('light');
                            onToggleGoalMode(!goalMode);
                            setShowMore(false);
                          };
                          const toggleSwarm = (): void => {
                            if (!onToggleSwarmMode) return;
                            haptics.impact('light');
                            onToggleSwarmMode();
                            setShowMore(false);
                          };
                          const menuNodes: Partial<Record<ComposerActionId, ReactNode>> = {
                            photos: (
                              <button
                                type="button"
                                onClick={() => {
                                  triggerImagePicker(fileInputRef.current, () => setShowMore(false));
                                }}
                                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <ImageIcon size={14} className="text-info" />
                                </span>
                                <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">{t('composerSettingsActionPhotos')}</span>
                                <span className="shrink-0 whitespace-nowrap text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                                  {t('composerPhotosLimit', { n: imageLimit })}
                                </span>
                              </button>
                            ),
                            files: <AddFileMenuItem onPick={() => pickDocuments(() => setShowMore(false))} />,
                            expand: (
                              <MobileMoreMenuExpandItem
                                expanded={showExpandedInput}
                                onToggleFromMenu={() => {
                                  setShowMore(false);
                                  toggleExpandedInput();
                                }}
                              />
                            ),
                            race: (
                              <MobileRaceMenuRows
                                unfinishedRaceId={unfinishedRaceId}
                                doneRaces={doneRaces}
                                lastFinishedRaceId={lastFinishedRaceId}
                                onOpenRaceFire={onOpenRaceFire}
                                onCloneRace={onCloneRace}
                                onClose={() => setShowMore(false)}
                              />
                            ),
                            permission: (
                              <PermissionMenuRow
                                sessionId={sessionId}
                                engine={session.engine}
                                runtime={runtime}
                                sessionRunning={sessionRunning}
                                onClose={() => setShowMore(false)}
                              />
                            ),
                            plan: (
                              <div
                                onClick={togglePlan}
                                className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <ClipboardList size={14} className={isPlan ? 'text-accent' : 'text-ink-soft'} />
                                </span>
                                <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">{t('planMode')}</span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    togglePlan();
                                  }}
                                  className="shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
                                  style={{
                                    borderColor: isPlan ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
                                    background: isPlan ? 'var(--accent)' : 'var(--bg-panel)',
                                    color: isPlan ? '#fff' : 'var(--ink-faint)',
                                  }}
                                >
                                  {isPlan ? t('composerSwitchOn') : t('composerSwitchOff')}
                                </button>
                              </div>
                            ),
                            swarm: (
                              <div
                                onClick={toggleSwarm}
                                className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <Zap size={14} className={active.swarm ? 'text-accent' : 'text-ink-soft'} fill={active.swarm ? 'currentColor' : 'none'} />
                                </span>
                                <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">{t('composerSettingsActionSwarm')}</span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleSwarm();
                                  }}
                                  className="shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
                                  style={{
                                    borderColor: active.swarm ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
                                    background: active.swarm ? 'var(--accent)' : 'var(--bg-panel)',
                                    color: active.swarm ? '#fff' : 'var(--ink-faint)',
                                  }}
                                >
                                  {active.swarm ? t('composerSwitchOn') : t('composerSwitchOff')}
                                </button>
                              </div>
                            ),
                            goal: (
                              <div
                                onClick={goalCapable ? toggleGoal : undefined}
                                className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] ${goalCapable ? 'cursor-pointer transition active:bg-bg-hover active:scale-[0.98]' : ''}`}
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <Target size={14} className={goalOn ? 'text-accent' : 'text-ink-soft'} />
                                </span>
                                <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">{t('goalMode')}</span>
                                {goalCapable ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleGoal();
                                    }}
                                    className="shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
                                    style={{
                                      borderColor: goalOn ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
                                      background: goalOn ? 'var(--accent)' : 'var(--bg-panel)',
                                      color: goalOn ? '#fff' : 'var(--ink-faint)',
                                    }}
                                  >
                                    {goalOn ? t('composerSwitchOn') : t('composerSwitchOff')}
                                  </button>
                                ) : (
                                  <span className="shrink-0 whitespace-nowrap rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                                    {t('composerSwitchOn')}
                                  </span>
                                )}
                              </div>
                            ),
                            tower: <TowerSwitch capable={towerCapable} active={towerActive} onSetTower={onSetTowerMode} />,
                            xagent: (
                              <XAgentTriggerMenuItem
                                active={xagentActive}
                                summary={xagentSummary}
                                onOpen={() => {
                                  setShowMore(false);
                                  onOpenXAgent();
                                }}
                              />
                            ),
                            prompts: onOpenPrompts ? (
                              <button
                                type="button"
                                onClick={() => {
                                  haptics.impact('light');
                                  setShowMore(false);
                                  onOpenPrompts();
                                }}
                                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <Bookmark size={14} className="text-ink-soft" />
                                </span>
                                <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">
                                  {t('composerSettingsActionPrompts')}
                                </span>
                              </button>
                            ) : null,
                            sessionLink: onOpenSessionLink ? (
                              <button
                                type="button"
                                onClick={() => {
                                  haptics.impact('light');
                                  setShowMore(false);
                                  onOpenSessionLink();
                                }}
                                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
                              >
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                                  <Link2 size={14} className={sessionLinks.length > 0 ? 'text-accent' : 'text-ink-soft'} />
                                </span>
                                <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">
                                  {t('composerSettingsActionSessionLink')}
                                </span>
                                {sessionLinks.length > 0 && (
                                  <span className="shrink-0 whitespace-nowrap rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium tabular-nums text-accent">
                                    {sessionLinks.length}
                                  </span>
                                )}
                              </button>
                            ) : null,
                          };
                          return menuActions.map((action) =>
                            menuNodes[action] ? <Fragment key={action}>{menuNodes[action]}</Fragment> : null,
                          );
                        })()}
                        <MobileAntigravitySessionSwitch
                          sessionId={sessionId}
                          session={session}
                          currentModelId={runtime?.models?.current}
                          busy={busy}
                          menuOpen={moreMenu.mounted}
                          closeMenu={() => setShowMore(false)}
                          onToast={showToast}
                        />
                      </div>
                    </div>
                  </>
                )}
              </div>
              {(() => {
                const inlineNodes: Partial<Record<ComposerActionId, ReactNode>> = {
                  expand: (
                    <MobileComposerBarExpandButton
                      isOverThreeLines={isOverThreeLines}
                      expanded={showExpandedInput}
                      onToggle={toggleExpandedInput}
                      visible={expandVisible}
                    />
                  ),
                  plan: !hide.plan ? (
                    <MobileInlineModeButton
                      icon={<ClipboardList size={14.5} />}
                      label={t('planMode')}
                      active={isPlan}
                      direct={placements.plan === 'inline'}
                      onDirect={() => onTogglePlanMode(!isPlan)}
                      onTip={() => setShowPlanTip((v) => !v)}
                      buttonRef={placements.plan === 'inline' ? undefined : planBtnRef}
                    />
                  ) : null,
                  swarm: !hide.swarm ? (
                    <MobileInlineModeButton
                      icon={<Zap size={14.5} fill={active.swarm ? 'currentColor' : 'none'} />}
                      label={t('composerSettingsActionSwarm')}
                      active={active.swarm === true}
                      direct={placements.swarm === 'inline' || !setShowSwarmTip}
                      onDirect={() => onToggleSwarmMode?.()}
                      onTip={() => setShowSwarmTip?.((v) => !v)}
                      buttonRef={placements.swarm === 'inline' ? undefined : swarmBtnRef}
                    />
                  ) : null,
                  goal: !hide.goal ? (
                    <MobileInlineModeButton
                      icon={<Target size={14.5} />}
                      label={t('goalMode')}
                      active={goalOn}
                      direct={placements.goal === 'inline'}
                      onDirect={() => onToggleGoalMode(!goalMode)}
                      onTip={() => setShowGoalTip((v) => !v)}
                      buttonRef={placements.goal === 'inline' ? undefined : goalBtnRef}
                    />
                  ) : null,
                  xagent: !hide.xagent ? (
                    <XAgentQuickButton
                      onOpen={() => {
                        haptics.impact('light');
                        onOpenXAgent();
                      }}
                    />
                  ) : null,
                  sessionLink: !hide.sessionLink && onOpenSessionLink ? (
                    <button
                      type="button"
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => {
                        haptics.impact('light');
                        onOpenSessionLink();
                      }}
                      aria-label={t('composerSettingsActionSessionLink')}
                      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
                      style={{ color: 'var(--accent)' }}
                    >
                      <Link2 size={14.5} />
                    </button>
                  ) : null,
                  permission:
                    !hide.permission && permissionCapable ? (
                      <PermissionInlineTrigger
                        sessionId={sessionId}
                        engine={session.engine}
                        runtime={runtime}
                        sessionRunning={sessionRunning}
                      />
                    ) : null,
                  tower: !hide.tower ? (
                    <TowerSwitch
                      capable={towerCapable}
                      active={towerActive}
                      onSetTower={onSetTowerMode}
                      variant="inline"
                    />
                  ) : null,
                  race: !hide.race ? (
                    <button
                      type="button"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={openRaceInline}
                      aria-label={unfinishedRaceId ? t('raceHomeStripEnter') : t('raceMenuFireNew')}
                      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
                      style={{ color: 'var(--accent)' }}
                    >
                      <RaceHorse size={15} strokeWidth={1.5} />
                    </button>
                  ) : null,
                  files: !hide.files ? (
                    <button
                      type="button"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={() => pickDocuments()}
                      aria-label={t('addFile')}
                      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition active:bg-bg-hover active:scale-90"
                    >
                      <Paperclip size={14.5} />
                    </button>
                  ) : null,
                  photos: !hide.photos ? (
                    <button
                      type="button"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={() => triggerImagePicker(fileInputRef.current)}
                      aria-label={t('composerSettingsActionPhotos')}
                      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition active:bg-bg-hover active:scale-90"
                    >
                      <ImageIcon size={14.5} />
                    </button>
                  ) : null,
                };
                return orderedActions.map((action) =>
                  inlineNodes[action] ? <Fragment key={action}>{inlineNodes[action]}</Fragment> : null,
                );
              })()}
            </div>
            <div className="min-w-0 flex-1" />
            <div className="flex min-w-0 shrink items-center gap-1.5">
              {runtime && (
                <>
                  <ModelEffortPicker
                    sessionId={sessionId}
                    runtime={runtime}
                    engine={session.engine}
                    onToast={showToast}
                    busy={sessionRunning}
                    hideEffort={hideEffort}
                    hideModelProvider={hideModelProvider}
                  />
                  {!hideContextRing && <ContextRing sessionId={sessionId} runtime={runtime} busy={turnBusy} />}
                </>
              )}
              {voiceCapable && (
                <VoiceInlineButton active={sttActive} onToggle={onToggleVoiceInput} />
              )}
              {sending || enqueuing ? (
                <button
                  disabled
                  aria-label={enqueuing ? t('queueing') : t('sendingNow')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150"
                  style={{ background: 'var(--accent)', opacity: 0.9 }}
                >
                  <BrandSpinner size={14} color="#fff" />
                </button>
              ) : inFlight ? (
                hasDraft ? (
                  <button
                    ref={actionBtnRef}
                    onClick={onActionClick}
                    onTouchStart={onActionTouchStart}
                    onTouchMove={onActionTouchMove}
                    onTouchEnd={onActionTouchEnd}
                    onTouchCancel={onActionTouchEnd}
                    onContextMenu={onActionContextMenu}
                    onAnimationEnd={() => setFlipBack(false)}
                    disabled={stopFlipped ? stopping : !tailLoaded || hostRaceLocked}
                    aria-label={stopFlipped ? (stopping ? t('stopping') : t('stopTurn')) : queueBusy ? t('queue') : t('send')}
                    className={`flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90 disabled:opacity-30 disabled:pointer-events-none ${
                      stopFlipped ? 'composer-flip-in' : flipBack ? 'composer-flip-back' : ''
                    }`}
                    style={
                      stopFlipped
                        ? { background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }
                        : { background: 'var(--accent)', color: '#fff', opacity: !tailLoaded ? 0.3 : 1 }
                    }
                  >
                    {stopFlipped ? (
                      stopping ? (
                        <BrandSpinner size={14} color="currentColor" />
                      ) : (
                        <Ic name="stop" size={13} />
                      )
                    ) : (
                      <Ic name={queueBusy ? 'clock' : 'send'} size={15} />
                    )}
                  </button>
                ) : turnBusy && session && (session.status === 'running' || awaiting) ? (
                  <button
                    onClick={onStopTurn}
                    disabled={stopping}
                    aria-label={t('stop')}
                    className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition-all duration-150 active:scale-90"
                    style={{ background: 'var(--ink)', color: 'var(--bg)', opacity: stopping ? 0.8 : 1 }}
                  >
                    {stopping ? <BrandSpinner size={14} color="currentColor" /> : <Ic name="stop" size={12.5} />}
                  </button>
                ) : (
                  <button disabled aria-label={t('processing')} className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150" style={{ background: 'var(--accent)' }}>
                    <BrandSpinner size={14} color="#fff" />
                  </button>
                )
              ) : isStarting && !hasDraft ? (
                <button
                  disabled
                  aria-label={isZh ? '引擎启动中…（可直接输入发送）' : 'Starting… (auto deliver)'}
                  className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-white transition-all duration-150"
                  style={{ background: 'var(--accent)' }}
                >
                  <BrandSpinner size={14} color="#fff" />
                </button>
              ) : (
                <button
                  onClick={onSend}
                  disabled={!tailLoaded || !hasDraft || hostRaceLocked}
                  aria-label={goalMode ? t('goalMode') : t('send')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full bg-accent text-white transition-all duration-150 active:scale-90 disabled:opacity-30 disabled:pointer-events-none"
                >
                  {goalMode ? <Target size={14.5} /> : <Ic name="send" size={14.5} />}
                </button>
              )}
            </div>
          </div>
        </MobileComposerExpandShell>
      )}

      {effectiveArchivedView && (
        <div className="shrink-0 px-3.5 pb-2 pt-1">
          <div
            className="rounded-sheet px-3 py-2 text-[11.5px] leading-5"
            style={{ background: 'var(--bg-panel)', border: '1px solid var(--line)', color: 'var(--ink-faint)' }}
          >
            {t('archivedReadOnly')}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <button
              onClick={onRestoreArchived}
              disabled={archivedBusy}
              className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-50"
              style={{ background: 'var(--accent)' }}
            >
              <ArchiveRestore size={14} />
              {t('archivedRestore')}
            </button>
            <button
              onClick={onRequestDeleteArchived}
              disabled={archivedBusy}
              className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-50"
              style={{ background: 'var(--bg-hover)', color: 'var(--err)' }}
            >
              <Trash2 size={14} />
              {t('archivedDelete')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
