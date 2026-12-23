/**
 * Composer — floating rounded input card. Control strip layout
 * (engine → mode → permissions → swarm/goal | model → effort → context
 * ring → expand → send), drag-and-drop attachments (images pinned above
 * the textarea, files as inline chips), Shift+Tab mode cycling, a goal
 * status line, and click-to-compact context ring.
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ColumnOverlay from './ColumnOverlay';
import { LayerScopeProvider } from '../layers/LayerScope';
import { useActivePopoverRegistration, useDialogFocusPortal, useWindowPortalLayer } from '../layers/portalLayer';
import { Z_CLASS } from '../layers/zIndex';
import PopoverSurface from './PopoverSurface';
import { ConversationSurfaceReset } from './stream/ConversationColumnShell';
import {
  CircleAlert,
  Paperclip,
  Plus,
  Target,
} from 'lucide-react';

import {
  formatPromptInsertion,
  type PromptItem,
} from '@shared/prompts';
import {
  MAX_SESSION_LINK_READ_TARGETS,
  deriveSessionLinkExecutionPlan,
  type SessionLinkDraftItem,
} from '@shared/sessionLink';
import { MCP_TOOL_SUPPORT, planModeSupported, engineLabel, type ChatSelection, type EngineId, type McpToolSupport, type PermissionMode, type TowerBranchList } from '@shared/types';
import { composerSwarmKind, isComposerPermissionActive, type ComposerActionId } from '@shared/composerLayout';
import { isDesktopVoiceEnabled } from '@shared/stt';
import { canSessionTriggerXAgent, withoutXAgentDispatchId } from '@shared/xagentDispatch';
import { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { useChatStore, type QueuedMessage } from '../store/chatStore';
import { useSessionLinkStore } from '../store/sessionLinkStore';
import { isPromptInFlightFlags } from '../store/promptDelivery';
import { COMPOSER_TOP_RAILS_MX, resolveChatColumnLayout } from './chatColumnLayout';
import { engineDefaultsToGoalSupported, engineSupportsGoalLiveEdit, engineSupportsMagicKeywords } from '@shared/engineCapabilities';
import { dshPresetLabel } from '@shared/dshPresets';
import { fmtTokens } from '@shared/format';
import { requestFilePreviewWithFeedback } from '../linkActions';
import { useRaceStore } from '../store/raceStore';
import { resolveEffectiveHostRaceLock, partitionHostRaces } from '@shared/raceM3Ui';
import { ComposerRaceHistoryMenu, HostRaceLockBanner } from './race/RaceM3Controls';
import { useT, useLang, raceStageKey } from '../i18n';
import { useComposerDraft } from '../hooks/useComposerDraft';
import { useDesktopVoiceInput } from '../hooks/useDesktopVoiceInput';
import { useXAgentComposerPresence } from '../hooks/useXAgentComposerPresence';
import { useEngineSelectorModelLabel } from '../hooks/useEngineCatalogs';
import { DESKTOP_INPUT_OVERFLOW_HEIGHT, useComposerExpand } from '../hooks/useComposerExpand';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { usePermissionModes } from './permissionModes';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { BrandSpinner } from './brand';
import { showToast } from '../store/toastStore';
import TowerGlyph from './TowerGlyph';
import { ModelLoadingRow } from './ModelLoadingRow';
import { ModelPillLabel } from './ModelPillLabel';
import { Tip } from './Tip';
import { ImageThumb, Lightbox, draftLightboxSlots } from './attachments';
import SelectionViewerModal from './SelectionViewerModal';
import EngineSwitchOverDialog from './EngineSwitchOverDialog';
import { type ChipDraftSnapshot } from '../chipMarkers';
import { RaceHorse } from './RaceHorse';
import RaceStatusPill, { racesForComposer, useComposerRaceRail } from './race/RaceStatusPill';
import {
  ComposerCornerExpandButton,
  ComposerExpandShell,
  resolveDesktopComposerClasses,
} from './ComposerExpandShell';
import { resolveAddMenuCollapsedState, useComposerBarLayout } from './composerBarLayout';
import ChipInput, { type ChipInputHandle } from './ChipInput';
import SlashMenu from './SlashMenu';
import AtFileMenu from './AtFileMenu';
import { AtSessionMenu } from './sessionLink/AtSessionMenu';
import { ComposerDropZones, resolveComposerDropZone, type ComposerSessionDropZone } from './sessionLink/ComposerDropZones';
import { SessionLinkPopover } from './sessionLink/SessionLinkPopover';
import { openLinkedSessionTarget } from './sessionLink/sessionLinkJump';
import { SessionLinkPickerPopover, SessionLinkTriggerButton } from './sessionLink/SessionLinkPickerPopover';
import { PromptPickerPopover, PromptTriggerButton } from './composer/PromptPickerPopover';
import { PromptEditorDialog } from './composer/PromptEditorDialog';
import { SessionLinkLoopRail, useSessionLinkLoopRailVisible } from './sessionLink/SessionLinkLoopRail';
import {
  clearActiveSessionDrag,
  getActiveSessionDrag,
  isActiveSessionDragAllowed,
  isSessionDragTransfer,
  parseSessionDragPayload,
  resolveDroppedSessionLinkDraft,
  resolvePastedSessionLinkDraft,
} from '../utils/sessionDrag';
import { activeFirstRoots } from '../workspaceContext';
import PlanWidget from './PlanWidget';
import { resolveVisiblePlan } from '@shared/planVisibility';
import ChangesBar from './ChangesBar';
import { useChangesRailState } from './useChangesRailState';
import ShadowGitRail from './ShadowGitRail';
import ContextOverflowRail, { useContextOverflowRailState } from './ContextOverflowRail';
import WorktreeMergeBar, { useWorktreeMergeBarState } from './WorktreeMergeBar';
import CronRail, { useCronRailState } from './CronRail';
import SwarmRail, { SwarmBoardModalHost, useSwarmRailState } from './SwarmRail';
import TowerRail, { useTowerRailState } from './TowerRail';
import { WorkflowRail, useWorkflowRailState } from './WorkflowRail';
import { BackgroundRail, useBackgroundRailData } from './BackgroundRail';
import { anyRailSlotActive, RailStack, type RailSlot } from './RailStack';
import { buildDesktopRailSlots } from '@shared/topRailsRegistry';
import { QueuePanel } from './QueuePanel';
import OnboardingTipBanner from './onboarding/OnboardingTipBanner';
import {
  composerPlaceholderText,
  EFFORT_LABEL_KEYS,
  MAGIC_KEYWORD_RE,
  NO_SELECTIONS,
  PERM_DESC_KEYS,
  PERM_ICONS,
  PERM_ICON_TINTS,
  PERM_LABEL_KEYS,
} from './composer/composerHelpers';
import {
  ComposerAccountAddMenuRow,
  ComposerAccountSubmenu,
  useComposerAccountSlot,
} from './composer/ComposerAccountSlot';
import {
  ADD_MENU_ITEM_CLASS,
  AddMenuItems,
  AddMenuPermissionSubmenu,
  AnimatedBarItem,
  ComposerSendButton,
  DropdownItem,
  PlanToggle,
  SwarmToggle,
  TowerBasePickerBody,
  triggerControlMenuAction,
} from './composer/ComposerBars';
import {
  ComposerCollapseButton,
  ComposerEmbeddedShell,
  resolveTopRailsContainer,
} from './composer/ComposerEmbeddedShell';
import { DesktopVoiceButton } from './composer/DesktopVoiceControls';
import { VoiceInputOverlay } from './composer/VoiceInputOverlay';
import { resolveComposerHostPolicy, type ComposerHostMode } from './composer/composerHostPolicy';
import { executeComposerSend, type ComposerSendOutcome } from './composer/composerSendAction';
import { XAgentTriggerSlot } from './composer/XAgentTriggerSlot';
import { XAgentDraftRow } from './XAgentDraftRow';
import { GoalBar } from './composer/GoalBar';
import {
  ModelCatalogView,
  ModelPickerDashboard,
  ModelPickerLoadingTrigger,
  ModelSubagentsView,
  OpenCodeDetailCard,
  resolveModelPickerTriggerState,
} from './composer/ModelPickerViews';
import { useComposerMediaAndDrafts } from './composer/useComposerMediaAndDrafts';
import { useComposerMenusAndHotkeys } from './composer/useComposerMenusAndHotkeys';
import { useModelPickerState } from './composer/useModelPicker';

export { GoalBar, PlanToggle };
export type { ComposerHostMode, ComposerSendOutcome };

const EMPTY_SESSION_LINKS: SessionLinkDraftItem[] = [];

export interface ComposerHandoverState {
  text: string;
  goalMode: boolean;
  swarmMode: boolean;
  caretOffset: number | null;
}

export interface ComposerProps {
  sessionId: string;
  hostMode?: ComposerHostMode;
  autoFocus?: boolean;
  initialGoalMode?: boolean;
  initialSwarmMode?: boolean;
  initialCaretOffset?: number | null;
  allowSwarmModalHost?: boolean;
  onSent?: (outcome: ComposerSendOutcome) => void;
  onCollapse?: () => void;
  onPromoteZoom?: (handover: ComposerHandoverState) => void;
  handoverRef?: React.MutableRefObject<(() => ComposerHandoverState) | null>;
}

function Composer({
  sessionId,
  hostMode = 'chat',
  autoFocus,
  initialGoalMode = false,
  initialSwarmMode = false,
  initialCaretOffset = null,
  allowSwarmModalHost,
  onSent,
  onCollapse,
  onPromoteZoom,
  handoverRef,
}: ComposerProps): JSX.Element {
  const t = useT();
  const hostPolicy = resolveComposerHostPolicy(hostMode);
  const columnLayout = resolveChatColumnLayout(hostMode);
  const allowSwarmHost = allowSwarmModalHost ?? hostPolicy.allowSwarmModalHost;
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const isFirstSessionOnboarding = useChatStore((s) => s.sessions.length <= 1);
  // 已归档会话是只读查看态：输入/发送/回退全部冻结，仅允许阅读与复制。
  const archived = !!meta?.archived;
  // 有序草稿快照（胶囊位置）与「已恢复」门闩：草稿 state/附件/卸载写回走共享
  // useComposerDraft；这里只保留 Composer 独有的 chip/segments 侧状态。
  const draftSnapshotRef = useRef<ChipDraftSnapshot | null>(null);
  const restoredDraft = useRef(false);
  const beforeDraftFlushRef = useRef<
    | ((
        ownerSessionId: string,
        plain: string,
        snapshot: ChipDraftSnapshot | undefined,
      ) => { text: string; segments?: ChipDraftSnapshot } | null)
    | null
  >(null);
  // 初值取会话草稿 — 切会话时 ChatView 按 key 整树重建，本地 state 会丢；
  // 未发送文本 + 图片附件靠 store 按会话保留（卸载时写回，见 useComposerDraft）。
  const {
    text,
    setText,
    attachments,
    setAttachments,
    restoreAttachmentPaths,
    flushDraft,
  } = useComposerDraft(sessionId, {
    // 回退回填优先时才有有序快照；无快照则不写 draftSegments（保持原语义）。
    getDraftSegments: () => draftSnapshotRef.current ?? undefined,
    beforeDraftFlushRef,
  });
  const overflowThreshold = hostMode === 'mission-card' ? 88 : DESKTOP_INPUT_OVERFLOW_HEIGHT;
  const {
    expanded: rawExpanded,
    collapsedHeight,
    showCornerToggle,
    slotRef: expandSlotRef,
    collapse: collapseExpanded,
    toggle: toggleExpanded,
    canEscapeCollapse,
  } = useComposerExpand({
    sessionId,
    text,
    disabled: archived,
    awaitingApproval: meta?.status === 'awaiting',
    readScrollOverflow: () => chipRef.current?.isScrollOverflowing(overflowThreshold) ?? false,
    onFocusEditor: () => chipRef.current?.focusRestoringCaret(),
  });
  const expanded = hostPolicy.expandBehavior === 'float' ? rawExpanded : false;
  const [ctxFullOpen, setCtxFullOpen] = useState(false);
  const [goalMode, setGoalMode] = useState(() => !!initialGoalMode);
  const [swarmMode, setSwarmMode] = useState(() => !!initialSwarmMode);
  useEffect(() => {
    setGoalMode(!!initialGoalMode);
    setSwarmMode(!!initialSwarmMode);
  }, [sessionId]);
  // 无会话级 MCP 注入面的引擎点 + 菜单的浏览器/电脑控制 → 同款瞬态提示。
  const [toolBlocked, setToolBlocked] = useState<Exclude<McpToolSupport, 'supported'> | null>(null);
  useEffect(() => {
    if (!toolBlocked) return;
    const timer = setTimeout(() => setToolBlocked(null), 2600);
    return () => clearTimeout(timer);
  }, [toolBlocked]);
  // 点击缩略图放大预览的灯箱（图片 object URL；null = 关闭）。
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [viewingSels, setViewingSels] = useState<ChatSelection[] | null>(null);
  const chipRef = useRef<ChipInputHandle>(null);
  // 「+ 选择文件」的隐藏系统文件选择器。
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 控件条响应式收缩：右侧面板挤压变窄时，核心认知资产（模型名/发送按钮）死守到底；
  // 左侧模式开关按「内容感知预算 + 活跃态优先留存」渐进收入 + 菜单（详见 composerBarLayout.ts）。
  const cardRef = useRef<HTMLDivElement>(null);
  const bg = useChatStore((s) => s.ui[sessionId]?.bgPending);
  const towerOn = useChatStore((s) => s.ui[sessionId]?.tower === true);
  const uiPlanMode = useChatStore((s) => s.ui[sessionId]?.modes.planMode === true);
  const usage = useChatStore((s) => s.ui[sessionId]?.usage);
  // 权限面可见性：引擎声明了值域且只有一档（Pi 只有 default）→ 整条入口不渲染。
  // 未收到 modes.update 前保留既有全量兜底。
  const permissionVisible = usePermissionModes(sessionId).visible;
  const goalActive = useChatStore((s) => !!s.goals[sessionId]);
  // 🎯 Goal 能力判定（底栏控件与回退回填共用单一真源）：看会话能力快照
  //（主进程侧 adapter 可选方法推送；kimi 只有 KAP 通道有 goal，ACP 降级会话
  //  没有）；未启动过时按 codex 兜底。
  // 注：goal 面 native 集以 engineCapabilities.ts 为准；未启动会话按 codex 兜底。
  const goalCapable = meta?.capabilities?.goal ?? engineDefaultsToGoalSupported(meta?.engine);
  // 中途替换能力（codex 线程级元数据与回合正交）：busy 时 goal 提交直发替换
  // 原 goal 继续任务，不入 FIFO 队列；不支持的引擎 busy 提交仍排队、GoalBar
  //  编辑按钮 busy 时隐藏。未启动过时按引擎能力表兜底（goalLiveEdit native 仅 codex）。
  const goalLiveEdit = meta?.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta?.engine);
  const xagentEnabled = useChatStore((s) => s.settings?.xagent?.enabled);
  const canXAgent = canSessionTriggerXAgent({ ...meta, xagentEnabled });
  const xagentSessionCapable = canSessionTriggerXAgent({ ...meta, xagentEnabled: true });
  const xagentSpec = useChatStore((s) => s.draftXAgent[sessionId]);
  const xagentModelLabel = useEngineSelectorModelLabel();
  const onXAgentSpecChange = useCallback((next: typeof xagentSpec): void => {
    useChatStore.setState((state) => {
      if (!next) {
        if (!(sessionId in state.draftXAgent)) return state;
        const draftXAgent = { ...state.draftXAgent };
        delete draftXAgent[sessionId];
        return { draftXAgent };
      }
      return { draftXAgent: { ...state.draftXAgent, [sessionId]: next } };
    });
  }, [sessionId]);
  const xagentController = useXAgentDraftController({
    spec: xagentSpec,
    onChange: onXAgentSpecChange,
    engineLabel: (engine) => engineLabel(engine, { short: true }),
    modelLabel: (target) => xagentModelLabel(target.engine, target.modelId),
    effortLabel: (effort) => EFFORT_LABEL_KEYS[effort] ? t(EFFORT_LABEL_KEYS[effort]!) : effort,
  });
  const [xagentOpen, setXagentOpen] = useState(false);
  const [xagentAutoExpandParams, setXagentAutoExpandParams] = useState(false);
  const [activeXAgentEngine, setActiveXAgentEngine] = useState<EngineId | undefined>();
  const xagentTriggerRef = useRef<HTMLButtonElement>(null);
  const xagentPlusRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (canXAgent) return;
    setXagentOpen(false);
    setXagentAutoExpandParams(false);
    if (meta && !xagentSessionCapable) onXAgentSpecChange(undefined);
  }, [canXAgent, meta, onXAgentSpecChange, xagentSessionCapable]);
  const sendKey = useChatStore((s) => s.settings?.sendKey ?? 'enter');
  const selections = useChatStore((s) => s.selections[sessionId] ?? NO_SELECTIONS);
  const draftSessionLinks = useSessionLinkStore((s) => s.drafts[sessionId] ?? EMPTY_SESSION_LINKS);
  const sessionLinkSettings = useSessionLinkStore((s) => s.settings);
  const [activeLinkId, setActiveLinkId] = useState<string | null>(null);
  const [sessionLinkPickerOpen, setSessionLinkPickerOpen] = useState(false);
  const sessionLinkTriggerRef = useRef<HTMLButtonElement>(null);
  const [promptPickerOpen, setPromptPickerOpen] = useState(false);
  const promptTriggerRef = useRef<HTMLButtonElement>(null);
  const [promptEditorState, setPromptEditorState] = useState<{
    open: boolean;
    editing: PromptItem | null;
    initialTitle?: string;
  }>({ open: false, editing: null });
  const activeSessionLink = activeLinkId ? draftSessionLinks.find((l) => l.id === activeLinkId) ?? null : null;
  const [dragZone, setDragZone] = useState<ComposerSessionDropZone | null>(null);
  const [dragArchivedSource, setDragArchivedSource] = useState(false);
  const dragDepthRef = useRef(0);
  useEffect(() => {
    setActiveLinkId(null);
    setSessionLinkPickerOpen(false);
    setPromptPickerOpen(false);
    dragDepthRef.current = 0;
    setDragZone(null);
  }, [sessionId]);
  const races = useRaceStore((s) => s.races);
  const hostLockUnlockedKeys = useRaceStore((s) => s.hostLockUnlockedKeys);
  const unlockHostLockOnce = useRaceStore((s) => s.unlockHostLockOnce);
  const effectiveHostLock = resolveEffectiveHostRaceLock(Object.values(races), sessionId, hostLockUnlockedKeys);
  const hostRaceLocked = !archived && Boolean(effectiveHostLock?.locked);
  const sessionLinkCapable = !archived && !hostRaceLocked && sessionLinkSettings.enabled;
  useEffect(() => {
    if (!sessionLinkCapable) setSessionLinkPickerOpen(false);
  }, [sessionLinkCapable]);
  // 外部（LiveSessionCard 卡片拖拽 / 看板联动 / store 移除）变更 draftSessionLinks 时同步行内 DOM 胶囊。
  useEffect(() => {
    const el = chipRef.current;
    if (!el || archived) return;
    const domIds = new Set(
      el
        .getDraftSnapshot()
        .segments.flatMap((seg) => (seg.type === 'sessionLink' ? [seg.id] : [])),
    );
    const storeIds = new Set(draftSessionLinks.map((l) => l.id));
    for (const item of draftSessionLinks) {
      if (!domIds.has(item.id)) el.insertSessionLinkChip(item, true);
      else el.updateSessionLinkChip(item, true);
    }
    for (const id of domIds) {
      if (!storeIds.has(id)) el.removeSessionLinkChip(id, true);
    }
  }, [draftSessionLinks, sessionId, archived, hostRaceLocked]);
  useEffect(() => {
    const clearDragOverlay = (): void => {
      dragDepthRef.current = 0;
      setDragZone(null);
    };
    window.addEventListener('dragend', clearDragOverlay);
    window.addEventListener('drop', clearDragOverlay, true);
    return () => {
      window.removeEventListener('dragend', clearDragOverlay);
      window.removeEventListener('drop', clearDragOverlay, true);
    };
  }, []);
  const cancelSession = useChatStore((s) => s.cancelSession);
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  const dispatchAcked = useChatStore((s) => !!s.dispatchAcked?.[sessionId]);
  const cancelling = useChatStore((s) => !!s.cancelling[sessionId]);
  // 主进程侧投递在途（cron/赛马等来源）：无回合可停但消息应走排队、状态要可见。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  // 回退事务进行中：本会话输入不直发，走排队；用户仍可切换到其他会话。
  const undoing = useChatStore((s) => !!s.undoing[sessionId]);

  // 在途发送（含启动期等待投递、dispatch ack 到引擎进入 running 之间的交接窗口）也算忙 —
  // 后续消息走排队，且停止按钮不闪回发送箭头或 spinner。
  const busy = meta?.status === 'running' || meta?.status === 'awaiting' || sending || dispatchAcked;
  // 广义在途 = 回合在跑（busy，可停）或投递在途/回退事务（无可停）——
  // 与 promptDelivery / SideChatPanel / steerLive 共用同一判据真源；停止按钮与本端衔接闩同按 busy 保持。
  const inFlight =
    isPromptInFlightFlags({ status: meta?.status, sending, dispatching, undoing }) || dispatchAcked;
  // 引擎启动中：不再拦发送 — 主进程 prompt 会等启动完成后自动投递
  //（ws-b 同款体验：输入永不禁用，首条消息后台补投）。
  const starting = meta?.status === 'starting';
  // 回合收尾但引擎后台任务仍存活/待接续：不拦输入，占位提示后台在跑。
  const bgRunning = !inFlight && !starting && !!bg && bg.alive + bg.pending > 0;
  // 本会话排队深度（响应式）：注入判据用 —— 已排队的消息必须先于新输入消费，
  // 否则 steer 会插队（后发的先到引擎，提交顺序倒置；上游 kimi-tui.ts
  // sendMessage 以同款理由拒绝 steer 插队）。
  const queuedHere = useChatStore((s) => (s.queues[sessionId] ?? []).length);
  // 在途注入判据（对齐上游 TUI `canSteerQueueIntoRunningTurn`）：引擎**确在跑**
  //（投递在途/回退事务没有可注入的回合），且
  //   · 后台任务在跑（bgPending.alive > 0）= 主 agent 可能正卡在 WaitFor 上，
  //     其单次上限 90s（agent-core-v2 task-wait.ts WAIT_FOR_MAX_TIMEOUT_S）；
  //   · 塔模式开启 = 上游同样无条件注入。
  // 满足即「新输入 steer 进当前回合、立刻结束等待」，而不是排到队尾等它跑完。
  // `pending`（已完成、接续回合未起）**不计入**：那一段是引擎自起回合的窗口，
  // 注入会与即将开跑的回合计到同一拍，交给既有排队逻辑更稳。
  // 能力面门控（契约 311）：ui.bgPending 是各引擎共用的账本投影，无原生 steer 的
  // 引擎（如 omp）也会满足后台任务条件——按钮不得谎报「注入当前回合」，那些引擎
  // 交给 steerLive 降级排队并如实提示「已在队首」。
  // 排队纪律（上游 kimi-tui.ts sendMessage 同款）：已排队的消息必须先于新输入
  // 消费（steer 只送新输入会让后发的先到引擎）；本条还在投递在途（sending，
  // 如视觉转写期）同理退回排队，保持提交顺序。
  const injectable =
    meta?.capabilities?.steer === true &&
    (meta?.status === 'running' || meta?.status === 'awaiting') &&
    !sending &&
    !undoing &&
    !dispatching &&
    queuedHere === 0 &&
    ((bg?.alive ?? 0) > 0 || towerOn);
  // 右键翻面中止（彩蛋）：执行中且有草稿时，右下角显示的是「加入等待队列」时钟，
  // 老交互死角是「想中止须先把草稿剪切走、停完再贴回」。改为**右键就地翻面**成
  // 中止钮 —— 鼠标原地左键即停、草稿原样保留；指针移开 / 回合收尾 / 草稿清空 /
  // 切会话自动翻回。空输入时本就显示停止钮，无需翻面（canFlipStop 依赖 busy）。
  const desktopVoiceEnabled = useChatStore((s) => isDesktopVoiceEnabled(s.settings?.stt));
  const voice = useDesktopVoiceInput({
    sessionId,
    disabled: archived || hostRaceLocked || !desktopVoiceEnabled,
    getText: () => text,
    setText,
    chipRef,
    beforeDraftFlushRef,
    draftSnapshotRef,
    restoredDraftRef: restoredDraft,
  });
  const voiceActive = voice.sttActive || voice.sttFinishing;
  const hasDraft =
    !!text.trim() ||
    !!voice.sttLiveText.trim() ||
    attachments.length > 0 ||
    selections.length > 0 ||
    draftSessionLinks.length > 0;
  const hasComposerActivity = hasDraft || xagentOpen || xagentController.active;
  useXAgentComposerPresence(sessionId, text, hasComposerActivity, archived);
  const canFlipStop = busy && hasDraft;
  const [stopFlip, setStopFlip] = useState(false);
  // 翻回（unflip）时给时钟钮一次入场动画：只在「曾翻面」的路径点亮，正常挂载不播。
  const [flipBack, setFlipBack] = useState(false);
  useEffect(() => {
    if (!canFlipStop) {
      setStopFlip(false);
      // 回合收尾/草稿清空时翻面钮会被卸载：它的 pointerleave（翻回动画触发源）
      // 可能没机会跑，留着 flipBack=true 会让下一轮时钟钮凭空播一次入场动画。
      setFlipBack(false);
    }
  }, [canFlipStop]);
  useEffect(() => {
    setStopFlip(false);
    // 切会话时时钟钮可能重挂：留着 flipBack=true 会让新会话的时钟钮
    // 凭空播一次翻回入场动画（与 canFlipStop 复位同因）。
    setFlipBack(false);
  }, [sessionId]);
  // dsh 的 Plan 轴按 preset 收看：minimal 未挂载 plan-mode，无按钮；
  // 其余档位可用（旧会话残留的 planMode 快照在 minimal 下按 Agent 呈现）。
  // 这也是底栏 / + 菜单 / PlanToggle 的统一门禁：引擎无 Plan 轴或当前 preset
  // 不支持时整条入口不渲染、不占宽（present.plan 直接取此值）。
  const planSupported = meta ? planModeSupported(meta.engine, meta.agentPreset) : false;
  const isPlan = planSupported && uiPlanMode;
  const ctxFull = !!usage && usage.size > 0 && usage.used / usage.size >= 1;

  const media = useComposerMediaAndDrafts({
    sessionId,
    archived,
    hostRaceLocked,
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
  });

  const send = (opts?: { force?: boolean }): void => {
    executeComposerSend({
      sessionId,
      archived,
      hostLocked: hostRaceLocked,
      chipRef,
      text,
      attachments,
      selections,
      goalMode,
      swarmMode,
      inFlight,
      undoing,
      goalLiveEdit,
      ctxFull,
      injectable,
      setText,
      setAttachments,
      setGoalMode,
      setSwarmMode,
      setCtxFullOpen,
      collapseExpanded,
      xagentDispatch: xagentController.spec,
      clearXAgentDraft: xagentController.clear,
      sessionLinks: draftSessionLinks,
      clearSessionLinks: () => {
        setActiveLinkId(null);
        useSessionLinkStore.getState().clearDraftLinks(sessionId);
      },
      onSent,
      t,
      force: opts?.force,
      pendingVoiceText: voice.sttLiveText,
      flushVoice: () =>
        voice.isVoiceBusy() ? voice.completeVoiceFinish(undefined, { forSend: true }) : undefined,
    });
  };

  const captureHandover = useCallback((): ComposerHandoverState => {
    flushDraft();
    return {
      text,
      goalMode,
      swarmMode,
      caretOffset: chipRef.current?.caretTextOffset() ?? null,
    };
  }, [flushDraft, text, goalMode, swarmMode]);

  useEffect(() => {
    if (!handoverRef) return;
    handoverRef.current = captureHandover;
    return () => {
      handoverRef.current = null;
    };
  }, [handoverRef, captureHandover]);

  const handleToggleExpand = useCallback((): void => {
    if (hostPolicy.expandBehavior === 'float') {
      toggleExpanded();
    } else if (hostPolicy.expandBehavior === 'promote-zoom') {
      onPromoteZoom?.(captureHandover());
    }
  }, [hostPolicy.expandBehavior, toggleExpanded, onPromoteZoom, captureHandover]);

  const effectiveShowCornerToggle =
    hostPolicy.expandBehavior === 'float'
      ? showCornerToggle && !archived
      : hostPolicy.expandBehavior === 'promote-zoom'
        ? showCornerToggle && !archived && !!onPromoteZoom
        : false;

  /** 🎯 Goal — 目标是「模式」而非即时发送：点击只切换目标编辑模式
   *（不提交），随后按发送/回车才把输入作为 objective 提交给引擎
   *（codex thread/goal/set 与 kimi KAP goal_objective）。与 Plan 互斥。 */
  /** 目标控件可见性（底栏 + 收进 + 菜单单一真源）：引擎支持则保留；
   *  不支持则整体隐藏，但已有活跃 goal 时例外保留（防状态被静默降级）。 */
  const showGoal = goalCapable || goalActive;
  // ⚡ Swarm：kimi KAP 为原生会话切换，antigravity 为 `/swarm` 前缀开关。
  const barLayout = useComposerBarLayout(sessionId, cardRef, {
    isPlan,
    planSupported,
    permissionVisible,
    showGoal,
    goalMode,
    goalActive,
    swarmMode,
    voiceActive,
    xagentCapable: canXAgent,
    xagentActive: xagentController.active,
    sessionLinkCapable,
    sessionLinkActive: draftSessionLinks.length > 0,
    showCornerToggle: effectiveShowCornerToggle,
    expanded,
    allowRace: hostPolicy.allowRaceAction,
    allowExpand: hostPolicy.allowExpandAction,
  });
  // 压缩能力（与移动端 SessionToolbar 同解：`!== false`）—— undefined（会话未启动过）
  // 按支持处理，启动后快照纠正。用于 CtxFullDialog 的前置入口收敛。
  const compactCapable = meta?.capabilities?.compact !== false;
  const onXAgentOpenChange = useCallback((next: boolean): void => {
    setXagentOpen(next);
    if (!next) setXagentAutoExpandParams(false);
    if (next) {
      setGoalMode(false);
      setSwarmMode(false);
    }
  }, []);
  const xagentAnchorRef = barLayout.hideXAgent ? xagentPlusRef : xagentTriggerRef;
  const sessionLinkAnchorRef = barLayout.hideSessionLink ? xagentPlusRef : sessionLinkTriggerRef;
  useEffect(() => {
    if (hostRaceLocked) setPromptPickerOpen(false);
  }, [hostRaceLocked]);
  const promptAnchorRef = barLayout.hidePrompts ? xagentPlusRef : promptTriggerRef;
  const openPromptPicker = useCallback((): boolean => {
    if (archived || hostRaceLocked) return false;
    setPromptPickerOpen(true);
    return true;
  }, [archived, hostRaceLocked]);
  const insertPromptAtCaret = useCallback(
    (item: PromptItem): boolean => {
      if (archived || hostRaceLocked) return false;
      const chip = chipRef.current;
      if (!chip) return false;
      const range = chip.selectionTextRange();
      const start = range ? range.start : (chip.caretTextOffset() ?? text.length);
      const end = range ? range.end : start;
      const before = text.slice(0, start);
      const after = text.slice(end);
      const inserted = formatPromptInsertion(before, after, item.content);
      const ok = chip.insertTextAtCaret(inserted);
      if (!ok) return false;
      showToast({ message: t('promptsInserted'), kind: 'success', duration: 1200 });
      return true;
    },
    [archived, hostRaceLocked, text, t],
  );
  const toggleGoalMode = (): void => {
    if (archived) return;
    if (!goalCapable) return; // 兜底：控件本不渲染，仅防能力快照竞态
    if (isPlan) void useChatStore.getState().setPlanMode(false, sessionId); // 互斥：退出 Plan
    if (!goalMode) {
      setSwarmMode(false);
      xagentController.clear();
      setXagentOpen(false);
    }
    setGoalMode((v) => !v);
    chipRef.current?.focus();
  };

  const toggleSwarmSlashMode = (): void => {
    if (archived) return;
    setSwarmMode((prev) => {
      const next = !prev;
      if (next) {
        setGoalMode(false);
        xagentController.clear();
        setXagentOpen(false);
      }
      return next;
    });
    chipRef.current?.focus();
  };

  const cycleMode = (): void => {
    if (archived || !planSupported) return;
    const setPlanMode = useChatStore.getState().setPlanMode;
    if (!isPlan) setGoalMode(false); // 进入 Plan → 退出目标模式（二者互斥）
    void setPlanMode(!isPlan, sessionId);
  };

  const menus = useComposerMenusAndHotkeys({
    sessionId,
    archived,
    hostLocked: hostRaceLocked,
    hostMode,
    autoFocusOnMount: autoFocus ?? hostPolicy.autoFocusOnMount,
    initialCaretOffset,
    goalMode,
    starting,
    meta,
    text,
    sendKey,
    chipRef,
    setGoalMode,
    collapseExpanded,
    canEscapeCollapse,
    onOpenPrompts: openPromptPicker,
    onSend: () => send(),
  });

  const images = attachments.filter((a) => a.isImage);
  const dispatchTarget = deriveSessionLinkExecutionPlan(draftSessionLinks).dispatchTarget;
  const composerPlaceholder = composerPlaceholderText(t, {
    archived,
    goalMode,
    swarmMode,
    dispatchTargetTitle: dispatchTarget ? dispatchTarget.targetTitle || dispatchTarget.targetSessionId : undefined,
    dispatchHasSourceContext: Boolean(dispatchTarget?.includeSourceContext),
    isPlan,
    inFlight,
    starting,
    bgRunning,
    sendKey,
  });

  const { imagesRowClass, inputClass: baseInputClass } = resolveDesktopComposerClasses({
    expanded,
    showCornerToggle: effectiveShowCornerToggle,
    archived,
    hasImages: images.length > 0 || xagentController.active,
    inputPx: columnLayout.composerInputPx,
  });
  const inputClass =
    hostMode === 'mission-card' ? baseInputClass.replace('max-h-32', 'max-h-24') : baseInputClass;

  const topRailsNode = (
    <TopRails
      sessionId={sessionId}
      filter={hostPolicy.topRailsFilter}
      embedded={hostMode === 'mission-card'}
      radiusClass={columnLayout.topRailsRadiusClass}
      mxClass={columnLayout.topRailsMx}
      onEditGoal={(goalText) => {
        if (archived) return;
        // 编辑 = 回填目标到输入框并进入目标模式，改完点发送即 UpdateGoal
        setText(goalText);
        onXAgentSpecChange(undefined);
        setXagentOpen(false);
        setGoalMode(true);
        chipRef.current?.focus();
      }}
      onEditItem={(item) => {
        if (archived) return;
        if (item.webDebugCard) {
          showToast({ message: t('queueDebugCardEditBlocked'), kind: 'warn' });
          return;
        }
        media.restoreMessage(item.text, item.attachments, item.selections, item.sessionLinks);
        onXAgentSpecChange(item.goal ? undefined : withoutXAgentDispatchId(item.xagentDispatch));
        if (item.goal) setXagentOpen(false);
        setGoalMode(!!item.goal);
        useChatStore.getState().removeQueued(sessionId, item.id);
        chipRef.current?.focus();
      }}
      onViewSelection={(sels) => setViewingSels(sels)}
    />
  );

  const handleSessionLinkDrop = (zone: ComposerSessionDropZone, e: React.DragEvent<HTMLDivElement>): void => {
    dragDepthRef.current = 0;
    setDragZone(null);
    clearActiveSessionDrag();
    if (archived || hostRaceLocked || !sessionLinkSettings.enabled) return;
    const payload = parseSessionDragPayload(e.dataTransfer);
    if (!payload) return;
    const targetMeta = useChatStore.getState().sessions.find((s) => s.id === payload.sessionId);
    const resolved = resolveDroppedSessionLinkDraft(payload, meta, zone, {
      defaultReadScope: sessionLinkSettings.defaultReadScope,
      defaultAwaitReturn: sessionLinkSettings.defaultAwaitReturn,
      defaultDispatchIncludeSourceContext: sessionLinkSettings.defaultDispatchIncludeSourceContext,
      defaultDispatchSourceScope: sessionLinkSettings.defaultDispatchSourceScope,
      allowCrossWorkspace: sessionLinkSettings.allowCrossWorkspace,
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
    const draftItem = resolved.item;
    const slStore = useSessionLinkStore.getState();
    const prevIds = new Set(slStore.getDraftLinks(sessionId).map((x) => x.id));
    if (!slStore.upsertDraftLink(sessionId, draftItem)) {
      showToast({
        message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }),
        kind: 'warn',
      });
      return;
    }
    const nextIds = new Set(slStore.getDraftLinks(sessionId).map((x) => x.id));
    chipRef.current?.insertSessionLinkChip(draftItem);
    for (const oldId of prevIds) {
      if (oldId !== draftItem.id && !nextIds.has(oldId)) chipRef.current?.removeSessionLinkChip(oldId, true);
    }
  };

  const dragEnterHandler = (e: React.DragEvent<HTMLDivElement>): void => {
    if (archived || hostRaceLocked || !sessionLinkSettings.enabled || !isSessionDragTransfer(e.dataTransfer)) return;
    const activeDrag = getActiveSessionDrag();
    if (!isActiveSessionDragAllowed(activeDrag, sessionId, meta, sessionLinkSettings.allowCrossWorkspace)) {
      return;
    }
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragArchivedSource(Boolean(activeDrag?.archived));
    setDragZone(resolveComposerDropZone(e, expandSlotRef.current));
  };

  const dragOverHandler = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    if (isSessionDragTransfer(e.dataTransfer)) {
      const activeDrag = getActiveSessionDrag();
      const ineligible =
        archived ||
        hostRaceLocked ||
        !sessionLinkSettings.enabled ||
        !isActiveSessionDragAllowed(activeDrag, sessionId, meta, sessionLinkSettings.allowCrossWorkspace);
      if (ineligible) {
        e.dataTransfer.dropEffect = 'none';
        if (dragZone !== null) setDragZone(null);
        return;
      }
      const nextZone = resolveComposerDropZone(e, expandSlotRef.current);
      const blocked = Boolean(activeDrag?.archived) && nextZone === 'dispatch';
      e.dataTransfer.dropEffect = blocked ? 'none' : 'copy';
      if (dragZone !== nextZone) setDragZone(nextZone);
      return;
    }
    e.dataTransfer.dropEffect = archived ? 'none' : 'copy';
  };

  const dragLeaveHandler = (): void => {
    if (dragDepthRef.current <= 0) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragZone(null);
  };

  const dropHandler = (e: React.DragEvent<HTMLDivElement>): void => {
    if (isSessionDragTransfer(e.dataTransfer)) {
      e.preventDefault();
      e.stopPropagation();
      const zone = resolveComposerDropZone(e, expandSlotRef.current);
      handleSessionLinkDrop(zone, e);
      return;
    }
    dragDepthRef.current = 0;
    setDragZone(null);
    media.onDrop(e);
  };

  const composerCardBody = (
    <>
          <ComposerDropZones
            visible={dragZone !== null}
            activeZone={dragZone ?? 'read'}
            dispatchDisabled={dragArchivedSource}
            compact={hostMode === 'mission-card'}
            onZoneHover={setDragZone}
            onDropZone={handleSessionLinkDrop}
            onCancelDrop={() => {
              dragDepthRef.current = 0;
              setDragZone(null);
            }}
          />
          {menus.atSessionOpen && (
            <AtSessionMenu
              hostSessionId={sessionId}
              query={menus.atSessionQuery ?? ''}
              items={menus.atSessionItems}
              tree={menus.atSessionTree}
              active={menus.atSessionActiveClamped}
              loading={menus.atSessionLoading}
              inside={expanded}
              compact={hostPolicy.compactAutocomplete}
              onActiveChange={menus.setAtSessionActive}
              onPick={menus.acceptAtSession}
            />
          )}
          {/* @ 文件补全 — 与斜线菜单同位（仅工作区会话触发；上浮态卡内底栏上方弹出防顶穿标题栏）*/}
          {menus.atOpen && (
            <AtFileMenu
              query={menus.atQuery ?? ''}
              items={menus.atItems}
              active={menus.atActiveClamped}
              loading={menus.atLoading}
              inside={expanded}
              compact={hostPolicy.compactAutocomplete}
              onActiveChange={menus.setAtActive}
              onPick={menus.acceptAt}
            />
          )}
          {/* 斜线命令菜单 — 悬浮于输入卡片正上方（输入 / 唤起；上浮态同构锚定卡内底栏上方）*/}
          {menus.slashOpen && (
            <SlashMenu
              items={menus.slashMatches}
              active={menus.slashActiveClamped}
              starting={starting}
              inside={expanded}
              compact={hostPolicy.compactAutocomplete}
              onActiveChange={menus.setSlashActive}
              onPick={menus.acceptSlash}
            />
          )}
          {/* 图片附件 — 输入框内顶部缩略图（点击放大，悬停右上角 × 移除；右上角收放钮在位时预留 pr-11）*/}
          {images.length > 0 && (
            <div className={imagesRowClass}>
              {images.map((a, i) => (
                <ImageThumb
                  key={a.path}
                  att={a}
                  onOpen={() => setLightbox(i)}
                  onRemove={() => {
                    if (!archived) media.removeAttachment(a.path);
                  }}
                />
              ))}
            </div>
          )}

          {xagentController.chips.length > 0 && (
            <XAgentDraftRow
              chips={xagentController.chips}
              canAdd={canXAgent}
              onEdit={(chip) => {
                if (!canXAgent) {
                  showToast({ message: t('xagentUnavailable'), kind: 'warn' });
                  return;
                }
                if (chip.engine) setActiveXAgentEngine(chip.engine);
                setXagentAutoExpandParams(true);
                onXAgentOpenChange(true);
              }}
              onRemove={(chip) => chip.engine ? xagentController.removeTarget(chip.engine) : xagentController.clear()}
              onAdd={() => onXAgentOpenChange(true)}
              addLabel={t('xagentAddTarget')}
              removeLabel={t('xagentRemoveTarget')}
              hasAttachmentsAbove={images.length > 0}
            />
          )}

          {/* 代码选区引用改为行内胶囊（见 insertSelectionChip），不再占卡片行 */}
          <VoiceInputOverlay
            active={voiceActive}
            ready={voice.sttReady}
            finishing={voice.sttFinishing}
            interimText={voice.sttLiveText}
            volume={voice.sttVolume}
            onComplete={voice.stopVoiceInput}
          />
          {effectiveHostLock?.locked && !archived && (
            <HostRaceLockBanner onUnlockOnce={() => unlockHostLockOnce(effectiveHostLock.lockKey)} />
          )}

          <ChipInput
            ref={chipRef}
            resetKey={sessionId}
          onDraftSnapshot={(snapshot) => { if (restoredDraft.current) draftSnapshotRef.current = snapshot; }}
            value={text}
            onChange={setText}
            disabled={archived || hostRaceLocked}
            onSelectionChange={menus.syncMentionQueries}
            onKeyDown={menus.onKeyDown}
            onImagePaste={media.handleImagePaste}
            onSelChipsChange={media.syncSelChips}
            onFileChipsChange={media.syncFileChips}
            onSessionLinksChange={media.syncSessionLinkChips}
            onSessionLinkClick={(linkId) => setActiveLinkId((prev) => (prev === linkId ? null : linkId))}
            onSessionLinkPaste={(pasted) => {
              if (archived || hostRaceLocked) return null;
              const slStore = useSessionLinkStore.getState();
              const resolved = resolvePastedSessionLinkDraft({
                hostSessionId: sessionId,
                hostMeta: meta,
                targetMeta: useChatStore.getState().sessions.find((s) => s.id === pasted.targetSessionId),
                pasted,
                currentDrafts: slStore.getDraftLinks(sessionId),
                settings: sessionLinkSettings,
              });
              if (!resolved) return null;
              if (!slStore.upsertDraftLink(sessionId, resolved.candidate)) {
                showToast({ message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }), kind: 'warn' });
                return null;
              }
              for (const rid of resolved.replacedIds) chipRef.current?.removeSessionLinkChip(rid, true);
              return slStore.getDraftLinks(sessionId).find((d) => d.id === resolved.candidate.id) ?? resolved.candidate;
            }}
            onSelectionsPaste={media.onSelectionsPaste}
            onSelectionClick={(selId) => {
              const cur = useChatStore.getState().selections[sessionId] ?? [];
              const found = cur.find((s) => s.id === selId);
              if (found) setViewingSels([found]);
            }}
            onFileClick={(p) => void requestFilePreviewWithFeedback(sessionId, p)}
            onFullCopyCut={media.onFullCopyCut}
            placeholder={composerPlaceholder}
            className={inputClass}
          />

          {/* oh-my-pi 魔法关键词提示 — 正文里的 ultrathink/orchestrate/workflowz
              会静默触发特殊行为（深度思考/并行编排），此处提醒不拦截。 */}
          {engineSupportsMagicKeywords(meta?.engine) && MAGIC_KEYWORD_RE.test(text) && (
            <div className="mx-3 mb-1 rounded-md bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-600 dark:text-amber-400">
              {t('ompMagicHint')}
            </div>
          )}
          {/* 无 MCP 注入面的引擎点击浏览器/电脑控制 → 瞬态提示（2.6s 自动消失）*/}
          {toolBlocked && meta && (
            <div className="mx-3 mb-1 rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">
              {ENGINE_LABELS[meta.engine]} · {t('mcpToolUnsupported')}
            </div>
          )}
          {hostPolicy.showOnboardingTip && (
            <OnboardingTipBanner
              storageKey="cyberslots:composer-tip-dismissed"
              text={t('onboardingTipComposer')}
              visible={!archived && isFirstSessionOnboarding}
              className="mx-3 mb-1"
              testId="composer-onboarding-tip"
            />
          )}

          <div className={`flex items-center gap-1.5 ${columnLayout.composerBarPl} ${columnLayout.composerBarEdge} ${archived ? 'pointer-events-none opacity-60' : ''}`}>
            <EngineBadge sessionId={sessionId} onSwitchEngine={flushDraft} portal={hostPolicy.portalMenus} />
            {/* + 菜单（codex 同款）：选择文件 / 放大输入框 / 浏览器 / 电脑控制。
                当输入框因右侧面板变窄时，按梯队承接从底栏退避的模式开关（Goal/Swarm/Race/Plan/Permission），
                并在内部存在活跃模式时将加号图标着色为金色，彻底释放右侧空间以保全模型与思考深度。 */}
            <AddMenu
              sessionId={sessionId}
              disabled={archived}
              menuActions={barLayout.menuActions}
              portal={hostPolicy.portalMenus}
              xagentActive={xagentController.active}
              xagentSummary={xagentController.chips.length > 1
                ? t('xagentTargetCount', { n: xagentController.chips.length })
                : xagentController.chips[0]?.label}
              onOpenXAgent={() => onXAgentOpenChange(true)}
              xagentAnchorRef={xagentPlusRef}
              sessionLinkActive={draftSessionLinks.length > 0}
              sessionLinkCount={draftSessionLinks.length}
              onOpenSessionLink={() => setSessionLinkPickerOpen(true)}
              onOpenPrompts={openPromptPicker}
              isPlan={isPlan}
              onTogglePlan={cycleMode}
              planSupported={planSupported}
              swarmMode={swarmMode}
              onToggleSwarmMode={toggleSwarmSlashMode}
              goalMode={goalMode}
              goalActive={goalActive}
              goalEditable={goalCapable}
              onToggleGoal={toggleGoalMode}
              expanded={expanded}
              onExpand={handleToggleExpand}
              onPickFiles={() => fileInputRef.current?.click()}
              onToolBlocked={setToolBlocked}
              voiceMenuVisible={barLayout.voiceMenuVisible}
              voiceActive={voiceActive}
              voiceDisabled={archived || hostRaceLocked || !desktopVoiceEnabled}
              onToggleVoice={voice.toggleVoiceInput}
            />
            {/* 隐藏的系统文件选择器 — 选中后走与拖拽同一条 addFiles 链路 */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              disabled={archived}
              className="hidden"
              onChange={(e) => {
                const list = Array.from(e.target.files ?? []);
                if (list.length) media.addFiles(list);
                e.target.value = '';
              }}
            />

            {(() => {
              const barItems: Partial<Record<ComposerActionId, JSX.Element | null>> = {
                files: (
                  <AnimatedBarItem key="files" visible={barLayout.barFiles}>
                    <Tip content={t('addFiles')}>
                      <button
                        onClick={() => fileInputRef.current?.click()}
                        disabled={archived}
                        aria-label={t('addFiles')}
                        className="flex items-center rounded-full px-2.5 py-1 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
                      >
                        <Paperclip size={13} className="shrink-0" />
                      </button>
                    </Tip>
                  </AnimatedBarItem>
                ),
                permission: (
                  <AnimatedBarItem key="permission" visible={barLayout.barPermission}>
                    <PermissionPicker sessionId={sessionId} />
                  </AnimatedBarItem>
                ),
                plan: (
                  <AnimatedBarItem key="plan" visible={barLayout.barPlan}>
                    <PlanToggle
                      isPlan={isPlan}
                      onToggle={cycleMode}
                      planSupported={planSupported}
                    />
                  </AnimatedBarItem>
                ),
                prompts: (
                  <AnimatedBarItem key="prompts" visible={barLayout.barPrompts}>
                    <PromptTriggerButton
                      buttonRef={promptTriggerRef}
                      open={promptPickerOpen}
                      disabled={archived || hostRaceLocked}
                      onClick={() => setPromptPickerOpen((v) => !v)}
                    />
                  </AnimatedBarItem>
                ),
                swarm: (
                  <AnimatedBarItem key="swarm" visible={barLayout.barSwarm}>
                    <SwarmToggle
                      sessionId={sessionId}
                      swarmOn={swarmMode}
                      onToggleSlash={toggleSwarmSlashMode}
                    />
                  </AnimatedBarItem>
                ),
                tower: (
                  <AnimatedBarItem key="tower" visible={barLayout.barTower}>
                    <TowerToggle sessionId={sessionId} />
                  </AnimatedBarItem>
                ),
                race: (
                  <AnimatedBarItem key="race" visible={barLayout.barRace}>
                    <RaceToggle sessionId={sessionId} />
                  </AnimatedBarItem>
                ),
                xagent: canXAgent ? (
                  <AnimatedBarItem key="xagent" visible={barLayout.barXAgent}>
                    <XAgentTriggerSlot
                      controller={xagentController}
                      open={xagentOpen}
                      onOpenChange={onXAgentOpenChange}
                      activeEngine={activeXAgentEngine}
                      onActiveEngine={setActiveXAgentEngine}
                      anchorRef={xagentAnchorRef}
                      buttonRef={xagentTriggerRef}
                      autoExpandParams={xagentAutoExpandParams}
                    />
                  </AnimatedBarItem>
                ) : null,
                sessionLink: sessionLinkCapable ? (
                  <AnimatedBarItem key="sessionLink" visible={barLayout.barSessionLink}>
                    <SessionLinkTriggerButton
                      buttonRef={sessionLinkTriggerRef}
                      active={draftSessionLinks.length > 0}
                      count={draftSessionLinks.length}
                      open={sessionLinkPickerOpen}
                      disabled={archived}
                      onClick={() => setSessionLinkPickerOpen((v) => !v)}
                    />
                  </AnimatedBarItem>
                ) : null,
                goal: (
                  <AnimatedBarItem key="goal" visible={barLayout.barGoal}>
                    <Tip content={t('goalToggle')}>
                      <button
                        onClick={toggleGoalMode}
                        disabled={!goalCapable}
                        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition disabled:cursor-not-allowed disabled:opacity-60 ${goalMode || goalActive ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
                      >
                        <Target size={13} />
                      </button>
                    </Tip>
                  </AnimatedBarItem>
                ),
                expand: (
                  <ComposerCornerExpandButton
                    key="expand"
                    visible={barLayout.barExpand}
                    expanded={expanded}
                    archived={archived}
                    onToggle={handleToggleExpand}
                  />
                ),
              };
              return barLayout.orderedActions.map((action) => barItems[action] ?? null);
            })()}

            <div className="flex-1" />

            {/* 模型选择：永远保住！自适应弹性伸缩，拒绝硬编码100px截断；窄宽时优先隐去思考深度以保全模型名 */}
            <ModelPicker
              sessionId={sessionId}
              hideEffort={barLayout.hideEffort}
              hideModelProvider={barLayout.hideModelProvider}
              portal={hostPolicy.portalMenus}
            />
            {/* 上下文环：合取有效 usage 与宽度阈值平滑淡出退避 */}
            <AnimatedBarItem visible={barLayout.barContextRing}>
              <ContextRing sessionId={sessionId} />
            </AnimatedBarItem>
            <AnimatedBarItem visible={barLayout.barVoice}>
              <DesktopVoiceButton
                active={voiceActive}
                disabled={archived || hostRaceLocked || !desktopVoiceEnabled}
                onToggle={voice.toggleVoiceInput}
              />
            </AnimatedBarItem>
            <ComposerCollapseButton visible={hostPolicy.showCollapseAction} onCollapse={onCollapse} />
            <ComposerSendButton
              inFlight={inFlight}
              hasDraft={hasDraft}
              stopFlip={stopFlip}
              flipBack={flipBack}
              cancelling={cancelling}
              injectable={injectable}
              busy={busy}
              canFlipStop={canFlipStop}
              archived={archived}
              raceLocked={hostRaceLocked}
              goalMode={goalMode}
              compact={columnLayout.compactSendButton}
              emptyInput={!text.trim() && !voice.sttLiveText.trim() && attachments.length === 0 && selections.length === 0 && draftSessionLinks.length === 0}
              onSend={() => send()}
              onCancel={() => void cancelSession(sessionId)}
              setStopFlip={setStopFlip}
              setFlipBack={setFlipBack}
            />
          </div>
    </>
  );

  return (
    <>
      {hostMode === 'chat' ? (
        <ComposerExpandShell
          expanded={expanded}
          collapsedHeight={collapsedHeight}
          slotRef={expandSlotRef}
          cardRef={cardRef}
          onDrop={dropHandler}
          onDragOver={dragOverHandler}
          onDragEnter={dragEnterHandler}
          onDragLeave={dragLeaveHandler}
          topRails={topRailsNode}
        >
          {composerCardBody}
        </ComposerExpandShell>
      ) : (
        <ComposerEmbeddedShell
          hostMode={hostMode}
          cardRef={cardRef}
          slotRef={expandSlotRef}
          topRails={topRailsNode}
          onDrop={dropHandler}
          onDragOver={dragOverHandler}
          onDragEnter={dragEnterHandler}
          onDragLeave={dragLeaveHandler}
        >
          {composerCardBody}
        </ComposerEmbeddedShell>
      )}
      <SessionLinkPopover
        hostSessionId={sessionId}
        item={activeSessionLink}
        open={Boolean(activeSessionLink)}
        onOpenChange={(open) => {
          if (!open) setActiveLinkId(null);
        }}
        anchorScopeRef={expandSlotRef}
        fallbackAnchorRef={expandSlotRef}
        onUpdate={(linkId, patch) => {
          const slStore = useSessionLinkStore.getState();
          const prevIds = new Set(slStore.getDraftLinks(sessionId).map((x) => x.id));
          if (!slStore.updateDraftLink(sessionId, linkId, patch)) {
            showToast({
              message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }),
              kind: 'warn',
            });
            return;
          }
          const next = slStore.getDraftLinks(sessionId);
          const nextIds = new Set(next.map((x) => x.id));
          for (const oldId of prevIds) {
            if (!nextIds.has(oldId)) chipRef.current?.removeSessionLinkChip(oldId);
          }
          for (const item of next) chipRef.current?.updateSessionLinkChip(item);
        }}
        onRemove={(linkId) => {
          chipRef.current?.removeSessionLinkChip(linkId);
          useSessionLinkStore.getState().removeDraftLink(sessionId, linkId);
          setActiveLinkId(null);
        }}
        onNavigateTarget={(targetId) => {
          openLinkedSessionTarget(targetId);
        }}
      />
      <SessionLinkPickerPopover
        hostSessionId={sessionId}
        open={sessionLinkPickerOpen && sessionLinkCapable}
        onOpenChange={setSessionLinkPickerOpen}
        anchorRef={sessionLinkAnchorRef}
        draftLinks={draftSessionLinks}
        onPick={(candidate, mode) => {
          if (menus.pickSessionLinkCandidate(candidate, mode, 'insert-chip')) {
            chipRef.current?.focus();
          }
        }}
        onRemoveLink={(linkId) => {
          chipRef.current?.removeSessionLinkChip(linkId);
          useSessionLinkStore.getState().removeDraftLink(sessionId, linkId);
        }}
        onClearLinks={() => {
          for (const link of draftSessionLinks) chipRef.current?.removeSessionLinkChip(link.id);
          useSessionLinkStore.getState().clearDraftLinks(sessionId);
        }}
      />
      <PromptPickerPopover
        open={promptPickerOpen && !archived && !hostRaceLocked}
        onOpenChange={setPromptPickerOpen}
        anchorRef={promptAnchorRef}
        onInsert={insertPromptAtCaret}
        onCreateNew={(initialTitle) => {
          setPromptEditorState({ open: true, editing: null, initialTitle });
        }}
        onEdit={(item) => {
          setPromptEditorState({ open: true, editing: item });
        }}
        onManage={() => {
          useChatStore.getState().openSettings({ category: 'tool-prompts' });
        }}
        onCancel={() => chipRef.current?.focusRestoringCaret()}
      />
      <PromptEditorDialog
        open={promptEditorState.open}
        editing={promptEditorState.editing}
        initialTitle={promptEditorState.initialTitle}
        onClose={() => setPromptEditorState({ open: false, editing: null })}
      />

      {ctxFullOpen && (
        <CtxFullDialog
          onCompact={() => {
            // **不关弹窗**：压缩是长动作（180s 量级），弹窗要留着承载「压缩中…」
            // 与禁用态 —— 关掉等于又回到「没有任何反馈」的原始症状。
            // 在途闩在 CtxFullDialog 内部（与 ContextRing 同款，见其注释）；
            // 返回 Promise 让弹窗在结算时复位闩（chatStore.compactSession 内部吞错）。
            return useChatStore.getState().compactSession(sessionId);
          }}
          onSendAnyway={() => {
            setCtxFullOpen(false);
            send({ force: true });
          }}
          onClose={() => setCtxFullOpen(false)}
          busy={busy}
          compactCapable={compactCapable}
        />
      )}

      <Lightbox
        srcs={draftLightboxSlots(images)}
        index={lightbox}
        onIndexChange={setLightbox}
        onClose={() => setLightbox(null)}
      />
      <SelectionViewerModal
        open={!!viewingSels?.length}
        onClose={() => setViewingSels(null)}
        selections={viewingSels}
      />

      {/* 切引擎预检判「全量装不下」时的决策框。常挂载（DialogFrame 契约：
          open 驱动 + 离场动画），自身读 store，不占 Composer 的本地 state。 */}
      <EngineSwitchOverDialog sessionId={sessionId} />
      {allowSwarmHost && <SwarmBoardModalHost sessionId={sessionId} />}
    </>
  );
}

export default memo(Composer);

// ------------------------------------------------------------ top rails

/** 输入框上方的叠层行条卡（codex 风格）：比输入框窄，顺序 worktree合流 → 定时任务去向 → 等待发送 → 待办 → 赛马 → 变更 → Goal
 *  均无内容时整体不渲染，避免空卡片残边。worktree 的 rail 永远在最顶上。 */
export function TopRails({
  sessionId,
  filter = 'all',
  embedded = false,
  radiusClass = 'rounded-t-xl',
  mxClass = COMPOSER_TOP_RAILS_MX,
  onEditGoal,
  onEditItem,
  onViewSelection,
}: {
  sessionId: string;
  filter?: 'all' | 'card-compact';
  embedded?: boolean;
  radiusClass?: string;
  mxClass?: string;
  onEditGoal: (initial: string) => void;
  onEditItem: (item: QueuedMessage) => void;
  onViewSelection: (sels: ChatSelection[]) => void;
}): JSX.Element | null {
  const hasQueue = useChatStore((s) => (s.queues[sessionId]?.length ?? 0) > 0);
  const hasGoal = useChatStore((s) => !!s.goals[sessionId]);
  // 与 PlanWidget 共用同一可见性判定 — 待办条被手动关闭/旧回合清单收起时，
  // 外层容器也一并消失，不留空壳边框。
  const hasPlan = useChatStore((s) => {
    const meta = s.sessions.find((x) => x.id === sessionId);
    const running = meta?.status === 'running' || meta?.status === 'awaiting';
    return resolveVisiblePlan(s.ui[sessionId]?.messages ?? [], running, s.planDismissed[sessionId]) !== null;
  });
  // 与 ChangesBar 共用同一状态 hook（数据同右侧面板的 useChangedFiles，
  // 编辑/回合结束自动重取；接受/回退的手动刷新走 chatStore nonce，全实例同步）。
  const changesRail = useChangesRailState(sessionId);
  const visibleChanges = changesRail.visible;
  const hasRace = useComposerRaceRail(sessionId) !== null;
  // 合流条可见性同处一栏（precheck 懒拉在 hook 内，切会话/回合收尾自动重取）。
  const mergeBar = useWorktreeMergeBarState(sessionId);
  // 「定时任务去向」rail（fork / 切引擎产物的未表态任务去向）：可见性同处一栏。
  const cronRail = useCronRailState(sessionId);
  // 影子 git 判拒（工作区级能力状态：本工作区改动无法回退）——与变更条同区，
  // 但语义是「能力缺失」而非「有改动」，故排在变更条之前。
  const shadowRefusal = useChatStore((s) => s.ui[sessionId]?.shadowRefusal);
  // 上下文超窗（派生状态：占用 > 当前模型窗口）——切回大窗口/压缩完成即自动消失，
  // 绝不落对话流（旧实现写系统公告，换回大模型后历史仍残留误导）。
  const ctxOverflow = useContextOverflowRailState(sessionId);
  // 塔（Tower）行条：会话级后台编排态势。落位在赛马之后、影子 git 判拒之前 ——
  // 它既不是「需要你动手」（不压过合流/定时任务），也不是「你改了文件」
  //（不沉到变更条后），与赛马态势同级（见 AGENTS.md 契约 80 的顺序串）。
  const tower = useTowerRailState(sessionId);
  const swarm = useSwarmRailState(sessionId);
  // Workflow rail: after race, before tower (契约 80: 赛马 → Workflow → 塔)
  const workflowRail = useWorkflowRailState(sessionId);
  // 跨对话链路与保护（等待回传的派发 / 未解除的防环路阻断）：本对话无内容则整条不出现。
  const sessionLinkLoopVisible = useSessionLinkLoopRailVisible(sessionId);
  // 后台任务 rail：原生台账快照优先，缺省回落到消息流派生（Monitor / 后台 Bash /
  // 异步子代理；Workflow 仍由上面专属 rail 承载）。数据在 Composer 只取一次，
  // 组件只渲染不重复扫描（旧实现组件内再算一遍，每秒全量扫两趟）。
  const backgroundRail = useBackgroundRailData(sessionId);
  // 行条栈声明式注册表：**顺序 = @shared/topRailsRegistry.DESKTOP_TOP_RAIL_ORDER**（契约 80 / 492）。
  // 桌面行条自带 border-b 单向底线，不参与 separator 推导（手机端由 RailStack 下发）。
  // 注册表必须是**单个对象字面量**：`rails.conformance` 靠 AST 反查「槽位 → 行条文件」，
  // 外面套条件表达式会让整张表解析不到（顺序冻结 / 挂载集合 / 槽位绑定三道判据全瞎）。
  // 总控台卡内嵌（card-compact）只留队列与目标条，其余槽位按 compact 短路。
  const compact = filter === 'card-compact';
  const railSlots: RailSlot[] = buildDesktopRailSlots({
    merge: !compact && mergeBar && <WorktreeMergeBar sessionId={sessionId} state={mergeBar} />,
    cron: !compact && cronRail && <CronRail sessionId={sessionId} />,
    queue: hasQueue && <QueuePanel sessionId={sessionId} onEditItem={onEditItem} onViewSelection={onViewSelection} compact={compact} />,
    plan: !compact && hasPlan && <PlanWidget sessionId={sessionId} />,
    race: !compact && hasRace && <RaceStatusPill sessionId={sessionId} />,
    workflow: !compact && workflowRail && <WorkflowRail sessionId={sessionId} />,
    background: !compact && backgroundRail && <BackgroundRail sessionId={sessionId} data={backgroundRail} />,
    tower: !compact && tower && <TowerRail sessionId={sessionId} />,
    swarm: !compact && swarm && <SwarmRail sessionId={sessionId} />,
    sessionLink: !compact && sessionLinkLoopVisible && <SessionLinkLoopRail sessionId={sessionId} />,
    shadow: !compact && shadowRefusal && <ShadowGitRail sessionId={sessionId} refusal={shadowRefusal} />,
    ctx: !compact && ctxOverflow && <ContextOverflowRail sessionId={sessionId} used={ctxOverflow.used} size={ctxOverflow.size} />,
    changes: !compact && visibleChanges && <ChangesBar sessionId={sessionId} entries={visibleChanges} dismissKey={changesRail.dismissKey} />,
    goal: hasGoal && <GoalBar sessionId={sessionId} onEdit={onEditGoal} compact={compact} />,
  });
  // 空壳守卫（契约 492 ②）：可见槽位为空时整卡不渲染，杜绝零子节点的带边框空壳。
  if (!anyRailSlotActive(railSlots)) return null;
  const container = resolveTopRailsContainer({ embedded, compact, mxClass, radiusClass });
  return (
    <div data-top-rails={container.mode} className={container.className}>
      <RailStack slots={railSlots} />
    </div>
  );
}

// ------------------------------------------------------------ mode/engine

/** 导出供单测：切引擎入口的契约回归（必须走 beginEngineSwitch 预检，不得
 *  直接 forkToEngine —— 直接 fork 会绕过超窗闸门让主进程静默压历史）。 */
export function EngineBadge({
  sessionId,
  onSwitchEngine,
  portal = false,
}: {
  sessionId: string;
  onSwitchEngine: () => void;
  portal?: boolean;
}): JSX.Element | null {
  const t = useT();
  const lang = useLang();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const beginEngineSwitch = useChatStore((s) => s.beginEngineSwitch);
  const availability = useChatStore((s) => s.engineAvailability);
  // dsh 模式清单：dsh 项展开为「模式子项」时的数据源（其余引擎不读）。
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const workspaces = useChatStore((s) => s.settings?.workspaces);
  const engineOrder = useEngineOrder();
  const engineSwitch = useChatStore((s) => s.engineSwitch);
  const engineSwitchPlanning = useChatStore((s) => s.engineSwitchPlanning);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!meta) return null;
  // 按设置 engineOrder 列出除当前引擎外的全部选项。
  const others = engineOrder.filter((e) => e !== meta.engine);
  // 多目录工作区会话切到无原生多根的引擎时挂「非原生工作区」徽标提醒。
  const ws = meta.workspaceId ? workspaces?.find((w) => w.id === meta.workspaceId) : undefined;
  const multiRoot = activeFirstRoots(meta, ws).length > 1;
  // 切换引擎在途：图标位变 BrandSpinner，按钮禁用；此时再点多少次都只会有
  // 一次 fork（store 内另有 engineSwitch / engineSwitchPlanning 单飞锁兜底）。
  // 预检在途同样算在途：预检也要等 IPC（数秒），期间徽章若看着空闲，用户会以为
  // 点击没生效而反复点 —— store 虽会吞掉重复点击，但界面就成了假话。
  const switching = engineSwitch?.sessionId === sessionId || engineSwitchPlanning?.sessionId === sessionId;

  return (
    <div className="relative">
      <Tip content={switching ? t('switchingEngine') : `${t('engine')} · ${ENGINE_LABELS[meta.engine]}`}>
        <button
          ref={btnRef}
          disabled={switching}
          onClick={() => setOpen(!open)}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-soft transition ${switching ? 'cursor-default opacity-70' : 'hover:bg-bg-hover hover:text-ink'}`}
        >
          {switching ? <BrandSpinner size={14} color="var(--accent)" /> : <EngineIcon engine={meta.engine} size={14} />}
        </button>
      </Tip>
      {open && !switching && (
        <Dropdown onClose={() => setOpen(false)} anchor={portal ? btnRef.current : undefined}>
          <div className="px-3 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('continueWith')}</div>
          {others.map((other) => {
            // 未安装置灰展示（可见不可选）；尚未探测（null）时不置灰。
            const unavailable = availability ? !availability[other] : false;
            // dsh 是唯一有「模式」的引擎：切过去时必须一并定下 agent preset
            //（引擎侧会话跑过首回合即锁死，事后改不了）。故它展开为模式子项，
            // 每个子项 = 一次「切到 dsh + 该模式」的切换。
            const dshPresets = other === 'dsh' ? (dshCatalog?.presets ?? []) : [];
            if (other === 'dsh' && dshPresets.length) {
              return (
                <div key={other}>
                  <div className="px-3 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
                    {ENGINE_LABELS.dsh}
                  </div>
                  {dshPresets.map((p) => (
                    <DropdownItem
                      key={`dsh:${p.id}`}
                      active={false}
                      onClick={() => {
                        if (unavailable) return;
                        setOpen(false);
                        onSwitchEngine();
                        void beginEngineSwitch(sessionId, 'dsh', { agentPreset: p.id });
                      }}
                    >
                      <Tip content={unavailable ? t('engineNotDetectedTitle') : t('agentPresetLocked')} disabled={!unavailable}>
                        <span
                          className={`flex items-center gap-2 pl-4 ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : ''}`}
                        >
                          <EngineIcon engine="dsh" size={13} />
                          {dshPresetLabel(p, lang)}
                        </span>
                      </Tip>
                    </DropdownItem>
                  ))}
                </div>
              );
            }
            return (
              <DropdownItem
                key={other}
                active={false}
                onClick={() => {
                  if (unavailable) return;
                  setOpen(false);
                  onSwitchEngine();
                  // 走预检入口而非直接 fork：全量装不下时会先弹决策框，
                  // 不再让主进程静默把历史压成有损种子。
                  void beginEngineSwitch(sessionId, other);
                }}
              >
                <Tip content={unavailable ? t('engineNotDetectedTitle') : undefined} disabled={!unavailable}>
                  <span
                    className={`flex items-center gap-2 ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : ''}`}
                  >
                    <EngineIcon engine={other} size={13} />
                    {ENGINE_LABELS[other]}
                    {multiRoot && <PseudoWorkspaceBadge engine={other} />}
                  </span>
                </Tip>
              </DropdownItem>
            );
          })}
        </Dropdown>
        )}
    </div>
  );
}

/** 导出供单测：权限档位菜单的 portal 契约回归（菜单必须 portal 出底栏收放容器，
 *  否则被 overflow 裁剪链吃掉 → 「点了没反应、菜单弹不出来」）。 */
export function PermissionPicker({
  sessionId,
  align = 'left',
  buttonClassName,
}: {
  sessionId: string;
  align?: 'left' | 'right';
  buttonClassName?: string;
}): JSX.Element | null {
  const t = useT();
  const { options, current: shownCurrent, visible, select } = usePermissionModes(sessionId);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 触发钮锚点：本组件在底栏 AnimatedBarItem / SideChatPanel 内，菜单必须走 Dropdown 的 anchor 通道
  // portal 到 body，就地 absolute 会被收放容器的 overflow 裁剪链裁没（点击无反应）。
  const btnRef = useRef<HTMLButtonElement>(null);
  const label = (m: PermissionMode): string => t(PERM_LABEL_KEYS[m]);
  const CurrentIcon = PERM_ICONS[shownCurrent];

  // 只有一档 = 没有可切换的权限面（Pi）：整条入口不渲染，不留一个点了没反应的控件。
  if (!visible) return null;

  return (
    <div className="relative">
      <Tip content={label(shownCurrent)}>
        <button
          ref={btnRef}
          onClick={() => setOpen(!open)}
          aria-label={label(shownCurrent)}
          className={
            buttonClassName ??
            'flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover'
          }
        >
          {/* 选中态只显示档位图标，完整文案进 Tip */}
          <CurrentIcon size={13} />
        </button>
      </Tip>
      {menuOpen && (
        <Dropdown onClose={() => setOpen(false)} leaving={leaving} align={align} anchor={btnRef.current}>
          {options.map((m) => {
            const Icon = PERM_ICONS[m];
            return (
              <DropdownItem
                key={m}
                active={m === shownCurrent}
                onClick={() => {
                  setOpen(false);
                  select(m);
                }}
              >
                <span className="flex items-start gap-2">
                  {/* 图标对齐标题首行：text-ui 行高 20px，3px 图标居中需下移 (20-13)/2 */}
                  <Icon size={13} className={`mt-[3.5px] shrink-0 ${PERM_ICON_TINTS[m]}`} />
                  <span className="block">
                    {label(m)}
                    {/* 副标题小字 — 选中态不继承 accent，保持弱化层级 */}
                    <span className="mt-0.5 block whitespace-nowrap text-[11px] font-normal leading-4 text-ink-faint">
                      {t(PERM_DESC_KEYS[m])}
                    </span>
                  </span>
                </span>
              </DropdownItem>
            );
          })}
        </Dropdown>
      )}
    </div>
  );
}

/**
 * 塔（Tower）开关 —— 仅 kimi KAP 有原生面（capabilities.tower）。
 *
 * 塔是**工作区级单例**（一个 repo 一个塔，归属记在 `.tower/comms/state.json`），
 * 且引擎侧另有实验开关（`KIMI_CODE_EXPERIMENTAL_TOWER`，默认关）。故开启路径
 * 不是一个布尔翻转，而是**四种可预期的拒绝**，每一种都要求用户去做另一件事：
 *
 *   ① 实验开关未开     → 改 config.toml / 环境变量，然后**重启引擎**
 *   ② 特性未装配       → 刚打开实验开关，**重启引擎**
 *   ③ 另一会话持有此塔 → 去那个会话关塔（工作区级单例的固有约束）
 *   ④ 非主 agent       → 不该发生（我们只在主会话渲染），如实透出即可
 *
 * 引擎把原因拼进错误消息（`towerEnterFailureMessage`），但 **`session.tower_mode_invalid`
 * 未登记进 KIMI_TO_PROTOCOL，恒退化成 50001** —— 故只能按 **msg 文本**归因，
 * 不能按错误码分流（上游 `sessions.test.ts:820` 坐实）。本组件即按此实现。
 *
 * ## 基准分支是**下拉**，不是自由文本（2026-10-05 改）
 *
 * 原先这里是个自由文本框，占位符 `main 或 feat/xxx`。实测两种坏结局：
 *   · **串味**：草稿经 IME/焦点切换被带进那个框，整段中文正文成了「分支名」；
 *   · **拼错**：base 是 git 引用，打错一个字符 → 引擎不是报错，而是 `git checkout -b`
 *     **切走用户主检出**并把未提交改动提交进去（`towerService.ts:393-410`）。
 *     主进程 `assertTowerBaseSafe` 虽拦下了，但用户只拿到「分支不存在」，仍不知该填什么。
 *
 * 改成下拉后，合法取值集合由主进程**只读**列举（`sessionTowerBranches`）：只能选
 * 已有的分支（构造上消灭拼错），也没有可打字的输入面（构造上消灭串味）。
 * **默认选中当前分支** —— 这是最常见的选择，也是引擎两个官方客户端的既定行为
 * （TUI 的 `/tower on` 与 Web 的 🗼 按钮都恒用当前分支）。
 *
 * 三态必须区分，**绝不谎报空列表**（谎报会让用户以为仓库干净、转而去别处找原因）：
 *   · 不是 git 仓库 → 提前如实告知（开塔本就会失败，不让用户白点一次）；
 *   · git 不可用    → 与「没有分支」严格分开；
 *   · 游离 HEAD     → 引擎无法自行推断 base（会抛 `cannot determine the base branch
 *     from a detached HEAD`），故**不给默认值**，强制显式选择。
 */
export function TowerToggle({
  sessionId,
  variant = 'bar',
  onTurnedOn,
}: {
  sessionId: string;
  /** bar = 底栏胶囊；menu = `+` 菜单承接行（复用同一套开塔/分支弹层逻辑）。 */
  variant?: 'bar' | 'menu';
  /** 菜单变体开塔成功后回调（用于关闭 `+` 菜单）。 */
  onTurnedOn?: () => void;
}): JSX.Element | null {
  const t = useT();
  const nativeCapable = useChatStore(
    (s) => !!s.sessions.find((m) => m.id === sessionId)?.capabilities?.tower,
  );
  const on = useChatStore((s) => s.ui[sessionId]?.tower === true);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const [busy, setBusy] = useState(false);
  const [baseOpen, setBaseOpen] = useState(false);
  const [base, setBase] = useState('');
  /** 分支候选：`null` = 读取中（与「读到了但是空」是两回事，见组件头注释的三态）。 */
  const [branches, setBranches] = useState<TowerBranchList | null>(null);
  /** 重试 nonce（读取失败后重拉）。刻意不用「清空 branches 再拉」表达：那会与
   *  「首次读取中」撞成同一状态，重试按钮会闪成 loading 文案。 */
  const [reload, setReload] = useState(0);
  // 弹层的 fixed 定位锚点（TopRails 容器 overflow-hidden，absolute 会被裁）。
  const anchorRef = useRef<HTMLSpanElement>(null);

  // 弹层打开即拉候选（用户点了开关就是要选分支，不该再点一次）。
  // **只读、无副作用**，故不依赖引擎是否已起（主进程刻意不 ensureRuntime）。
  useEffect(() => {
    if (!baseOpen) return;
    let live = true;
    setBranches(null);
    void window.cyberslots
      .sessionTowerBranches(sessionId)
      .then((list) => {
        if (!live) return;
        setBranches(list);
        // **默认填入当前分支**（游离 HEAD 时 current 为 null → 留空，强制显式选）。
        // 只在成功且当前分支确实在候选里时才预选：否则受控 Select 的 value 匹配不到
        // 任何 option，会显示成裸值而实际选不中（用户读成「点了没反应」）。
        const cur = list.ok ? list.current : null;
        setBase(cur && list.branches.includes(cur) ? cur : '');
      })
      .catch(() => {
        // 通道本身失败（IPC 异常）：归 `error` 文案，绝不当成「没有分支」。
        if (live) setBranches({ ok: false, reason: 'error', current: null, branches: [] });
      });
    return () => {
      live = false;
    };
  }, [baseOpen, sessionId, reload]);

  if (!nativeCapable) return null;

  /** 按引擎错误**文本**归因（错误码不可用，见组件头注释）。 */
  const describeFailure = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err);
    if (/experiment-off|KIMI_CODE_EXPERIMENTAL_TOWER/i.test(msg)) return t('towerErrExperimentOff');
    if (/feature-not-assembled/i.test(msg)) return t('towerErrNotAssembled');
    if (/owned-by-live-session|already.*tower|another session/i.test(msg)) return t('towerErrOwned');
    if (/not-main-agent/i.test(msg)) return t('towerErrNotMain');
    // 主进程的前置闸门（非 git 仓库 / base 不存在）文案已经足够可读，原样透出。
    if (/基准分支|不是 git 仓库|Base branch|not a git repository/i.test(msg)) return msg;
    return t('towerErrGeneric', { detail: msg });
  };

  const turnOff = (): void => {
    if (busy) return;
    setBusy(true);
    void useChatStore
      .getState()
      .setTower(sessionId, false)
      .catch((err: unknown) => showToast({ message: describeFailure(err), kind: 'warn' }))
      .finally(() => setBusy(false));
  };

  /** 候选可用且有选中值才允许开塔（游离 HEAD / 空仓库 / 读取失败一律挡住）。 */
  const canTurnOn = !!branches?.ok && base !== '';

  const turnOn = (): void => {
    if (busy || !canTurnOn) return;
    setBusy(true);
    // 显式下发选中的分支名（不再有「留空 = 当前分支」的隐式语义）：所见即所发。
    // 主进程 `assertTowerBaseSafe` 会再校验一次存在性，失败文案直接指向这个分支名。
    void useChatStore
      .getState()
      .setTower(sessionId, true, base)
      .then(() => {
        setBaseOpen(false);
        setBase('');
        onTurnedOn?.();
      })
      .catch((err: unknown) => showToast({ message: describeFailure(err), kind: 'warn' }))
      .finally(() => setBusy(false));
  };

  const basePicker = baseOpen ? (
    // 输入类弹层：**禁止 click-outside 关闭**（防误触丢掉已选的分支），
    // 只允许「取消」按钮或 Esc 关闭。
    // ⚠ `overlay={false}` 是**必须**的：Dropdown 缺省会铺一层 `fixed inset-0 z-30`
    // 遮罩吞掉整页点击与滚轮（左侧栏/消息流全点不动滚不动），且因为本弹层禁止
    // click-outside 关闭，那层遮罩会**永久留在页面上**直到用户找到 取消 —— 实测
    // 踩中（用户报「出现错误后左侧菜单都点不了滚动不了」）。不渲染遮罩即可，
    // 关闭仍由 Dropdown 内建的 Esc keydown 与「取消」按钮承担。
    // ⚠ `anchor` 走 fixed 定位：TopRails 容器带 `overflow-hidden`，absolute 会被裁；
    // 菜单承接行同样可能被菜单容器裁切，故两种变体一致使用锚点 portal。
    <Dropdown
      anchor={anchorRef.current}
      onClose={() => setBaseOpen(false)}
      align="left"
      overlay={false}
    >
      <TowerBasePickerBody
        branches={branches}
        base={base}
        busy={busy}
        canTurnOn={canTurnOn}
        onChangeBase={setBase}
        onRetry={() => setReload((n) => n + 1)}
        onCancel={() => setBaseOpen(false)}
        onConfirm={turnOn}
      />
    </Dropdown>
  ) : null;

  const toggle = (): void => {
    if (busy) return;
    if (on) turnOff();
    else setBaseOpen(true);
  };

  if (variant === 'menu') {
    return (
      <>
        <Tip content={`${on ? t('towerToggleOff') : t('towerToggleOn')}${t('towerToggleNativeTag')}`}>
          {/* 锚点包一层：Dropdown 的 fixed 坐标由锚点 rect 算出，菜单行同样需要稳定 ref。 */}
          <span ref={anchorRef} className="block">
            <button
              onClick={toggle}
              disabled={busy || archived}
              aria-label="Tower"
              className={`${ADD_MENU_ITEM_CLASS} justify-between disabled:cursor-not-allowed disabled:opacity-50`}
            >
              <span className="flex items-center gap-2">
                {busy ? (
                  <BrandSpinner size={13} color="var(--accent)" />
                ) : (
                  <span className={on ? 'text-accent' : 'text-ink-faint'}>
                    <TowerGlyph size={13} />
                  </span>
                )}
                <span>Tower</span>
              </span>
              {on && (
                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  ON
                </span>
              )}
            </button>
          </span>
        </Tip>
        {basePicker}
      </>
    );
  }

  return (
    <>
      <Tip content={`${on ? t('towerToggleOff') : t('towerToggleOn')}${t('towerToggleNativeTag')}`}>
        {/* 锚点包一层：Dropdown 的 fixed 坐标由锚点 rect 算出，而 Tip 会克隆子元素，
            直接把 ref 挂在 Tip 的 child 上不可靠 —— 故显式包一个 span 作锚。 */}
        <span ref={anchorRef} className="inline-flex">
          <button
            onClick={toggle}
            disabled={busy || archived}
            className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition ${on
              ? 'bg-accent-soft font-medium text-accent'
              : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
              } disabled:opacity-50`}
          >
            {busy ? <BrandSpinner size={13} color="var(--accent)" /> : <TowerGlyph size={13} />}
          </button>
        </span>
      </Tip>
      {basePicker}
    </>
  );
}

/** 🏇 赛马入口 —— 赛马寄生于宿主对话，严格按当前会话过滤：
 *  · 本对话有历史赛马（doneOnes.length > 0）→ 下拉（未完成/历史回看 + 复用配置 + 无活跃时可发起新赛马）；
 *  · 只有未完成赛马（无已完成历史）→ 高亮（进行中=accent，待继续=警示色），点击直入赛马视图；
 *  · 什么都没有 → 直接打开发起配置。其它对话的赛马一律不可见。 */
function RaceToggle({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  const openSetup = useRaceStore((s) => s.openSetup);
  const openRace = useRaceStore((s) => s.openRace);
  const races = useRaceStore((s) => s.races);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 同 PermissionPicker：菜单 portal 出 AnimatedBarItem 的 overflow 裁剪链。
  const btnRef = useRef<HTMLButtonElement>(null);
  // 归属判定：宿主对话本身，或身处该赛马的某个角色会话内。
  // 与 RaceStatusPill 共用 racesForComposer，保证入口与浮层永远同口径。
  const mine = racesForComposer(Object.values(races), sessionId);
  const { unfinished, finished: doneOnes } = partitionHostRaces(mine, sessionId);
  // 身处角色会话（非宿主）时 mine 仍有归属赛马，但 partitionHostRaces 只收宿主会话，点击须直达该场次。
  const roleRace = unfinished.length === 0 && doneOnes.length === 0 ? mine[0] : undefined;
  const activeRoleRace = roleRace && roleRace.stage !== 'done' ? roleRace : undefined;
  const displayUnfinished = unfinished.length > 0 ? unfinished : activeRoleRace ? [activeRoleRace] : [];
  const running = displayUnfinished.some((r) => !r.interrupted);
  // 最近一场未完成赛马：tooltip 带上真实阶段，宿主对话里无需进赛马页
  // 就能知道「跑到哪了」；无未完成赛马时该值为 undefined。
  const activeUnfinished = displayUnfinished.find((r) => !r.interrupted) ?? displayUnfinished[0];
  const unfinishedTip = activeUnfinished
    ? activeUnfinished.interrupted
      ? t('composerRaceResume')
      : `${t('composerRaceRunning')} · ${t(raceStageKey(activeUnfinished.stage, Boolean(activeUnfinished.roles?.racerC)))}`
    : t('composerRaceRunning');
  // 图标与 text 着色（currentColor）：进行中=accent 色字、待继续=warn 色字。
  const tint = running
    ? 'bg-accent-soft font-medium text-accent'
    : displayUnfinished.length
      ? 'bg-warn/15 font-medium text-warn hover:bg-bg-hover'
      : 'text-ink-faint hover:bg-bg-hover hover:text-ink';
  // 对齐 SwarmToggle 的灰/彩语义：本对话没配置过赛马时图标压淡（hover 恢复提示可点）。
  const plain = mine.length === 0;
  return (
    <div className="relative">
      <Tip content={
          doneOnes.length || roleRace?.stage === 'done'
            ? t('composerRaceReview')
            : displayUnfinished.length
              ? unfinishedTip
              : t('composerRaceStart')
        }>
        <button
          ref={btnRef}
          data-testid="race-setup-trigger"
          onClick={() =>
            doneOnes.length
              ? setOpen(!open)
              : roleRace
                ? openRace(roleRace.id)
                : unfinished.length
                  ? openRace(unfinished[0]!.id)
                  : openSetup()
          }
        className={`group flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition ${tint}`}
        >
          <RaceHorse size={15} className={plain ? 'opacity-70 transition group-hover:opacity-100' : ''} />
        </button>
      </Tip>
      {menuOpen && (
        <Dropdown onClose={() => setOpen(false)} leaving={leaving} anchor={btnRef.current}>
          <ComposerRaceHistoryMenu
            unfinished={unfinished}
            doneOnes={doneOnes}
            onOpenRace={openRace}
            onOpenSetup={openSetup}
            onClose={() => setOpen(false)}
          />
        </Dropdown>
      )}
    </div>
  );
}

// -------------------------------------------------------- model & effort

/** 导出供单测：hook 顺序稳定性（切引擎瞬时模型列表为空时早期 return
 *  不得跳过 useMemo——曾触发 "Rendered fewer hooks than expected"）。
 *  复合算力卡片（Compound Card）：主控模型 + 星尘能量轨 + 子代理拓扑三位一体。 */
export function ModelPicker({
  sessionId,
  align = 'right',
  portal = false,
  hideEffort = false,
  hideModelProvider = false,
  disabled = false,
  compact: _compact = false,
}: {
  sessionId: string;
  align?: 'left' | 'right';
  portal?: boolean;
  hideEffort?: boolean;
  hideModelProvider?: boolean;
  disabled?: boolean;
  compact?: boolean;
}): JSX.Element | null {
  const {
    current,
    available,
    modelLoading,
    disableFallbackChoices,
    open,
    setOpen,
    cardView,
    setCardView,
    expandedSlug,
    setExpandedSlug,
    hoveredSlug,
    setHoveredSlug,
    modelQuery,
    setModelQuery,
    btnRef,
    menuOpen,
    leaving,
    maybeRefreshEngineConfigs,
    activeId,
    ocEntryOf,
    labelFor,
    activeHeadingParts,
    activeShortParts,
    multiProvider,
    pillShouldShowProvider,
    activeEndpointHost,
    activeEndpointBaseUrl,
    showProviderHost,
    codexProviderScope,
    codexHiddenModels,
    browsingProviderId,
    setBrowsingProviderId,
    browsingDifferentProvider,
    codexProviderLoading,
    codexProviderSwitching,
    codexProviderCatalogError,
    subagentModelOptionOf,
    kimiSubagentModelOptions,
    resolved,
    effortDisplay,
    effortItemLabel,
    handleEffortSelect,
    subagentCap,
    subagentEngine,
    subagentEntryVisible,
    kimiUnifiedVisible,
    kimiUnified,
    subagentRows,
    subagentSpecificCount,
    subagentConflict,
    subagentUi,
    subagentOptions,
    effectBusy,
    saveSettings,
    setSubagentModel,
    handlePickModelOrProvider,
    closeMenu,
    modelChoices,
  } = useModelPickerState(sessionId, disabled);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled, setOpen]);

  const trigger = resolveModelPickerTriggerState({
    disabled,
    open,
    pillShouldShowProvider,
    hideModelProvider,
    activeShortParts,
    activeEndpointHost,
    activeEndpointBaseUrl,
    maybeRefreshEngineConfigs,
    setOpen,
  });

  if (!current && !available.length) {
    if (!modelLoading) return null;
    return (
      <ModelPickerLoadingTrigger
        btnRef={btnRef}
        disabled={disabled}
        onClick={trigger.toggle}
        menu={
          menuOpen && !disabled ? (
            <Dropdown onClose={closeMenu} overlayOnClose={() => setOpen(false)} align={align} leaving={leaving} anchor={portal ? btnRef.current : undefined}>
              <div className="w-[240px] p-1.5 text-ui">
                <ModelLoadingRow variant="list" />
              </div>
            </Dropdown>
          ) : undefined
        }
      />
    );
  }

  const { showProviderInPill, providerHiddenByWidth, pillTipContent } = trigger;

  return (
    <div className={`relative flex min-w-0 ${showProviderInPill ? 'max-w-[min(360px,56vw)]' : 'max-w-[min(280px,44vw)]'}`}>
      {/* 复合触发胶囊 (Compound Trigger Pill) */}
      <button
        ref={btnRef}
        type="button"
        disabled={disabled}
        onClick={trigger.toggle}
        className="group flex h-8 w-full min-w-0 max-w-full cursor-pointer select-none items-center gap-2 overflow-hidden rounded-full px-3 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45"
      >
        <Tip
          content={pillTipContent}
          onlyOverflow={!providerHiddenByWidth && !activeEndpointHost}
          overflowScope="children"
        >
          <span className="min-w-0 flex-1">
            <ModelPillLabel parts={activeShortParts} showProvider={showProviderInPill} />
          </span>
        </Tip>
        {!hideEffort && resolved && (
          <>
            <span className="h-3 w-px shrink-0 self-center bg-line/90" />
            <span className="shrink-0 font-medium text-ink-soft">
              {effortDisplay}
            </span>
          </>
        )}
        {/* 子代理已指定数量角标（👥N）**不再**挂在触发胶囊上：它属于「算力仪表盘」的
            内部信息，常驻输入框底栏只是噪音（用户决策 2026-09-23）。数量仍在下拉
            仪表盘的「子代理模型」行里如实呈现（N/M），入口本身也照旧保留。 */}
      </button>

      {menuOpen && !disabled && (
        <Dropdown onClose={closeMenu} overlayOnClose={() => setOpen(false)} align={align} leaving={leaving} anchor={portal ? btnRef.current : undefined}>
          <div className="relative w-[320px] overflow-visible text-ui">
            {/* opencode 浮动能力详情卡（鼠标悬停模型行时从侧边浮出，openchamber 同款硬指标呈现） */}
            {hoveredSlug && ocEntryOf(hoveredSlug) && (
              <OpenCodeDetailCard detail={ocEntryOf(hoveredSlug)!} align={align} />
            )}
            {/* 状态 A: 纯单体算力仪表盘 (Monolithic Dashboard View) */}
            {cardView === 'dashboard' && (
              <ModelPickerDashboard
                activeParts={activeHeadingParts}
                endpointHost={activeEndpointHost}
                endpointBaseUrl={activeEndpointBaseUrl}
                showProviderHost={showProviderHost}
                resolved={resolved ?? null}
                effortDisplay={effortDisplay}
                effortItemLabel={effortItemLabel}
                onOpenModels={() => setCardView('models')}
                onSelectEffort={handleEffortSelect}
                showSubagentEntry={subagentEntryVisible}
                kimiUnifiedVisible={kimiUnifiedVisible}
                kimiUnifiedModel={kimiUnified?.model}
                subagentSpecificCount={subagentSpecificCount}
                subagentCount={subagentRows.length}
                onOpenSubagents={() => setCardView('subagents')}
              />
            )}

            {/* 状态 B: 主模型选择列表 (Model Catalog View) */}
            {cardView === 'models' && (
              <ModelCatalogView
                choices={modelChoices()}
                showGroups={multiProvider === true && !codexProviderScope?.effectiveMultiProvider}
                showProviderHost={showProviderHost}
                modelQuery={modelQuery}
                activeId={activeId}
                loading={modelLoading}
                disableChoices={disableFallbackChoices && !browsingDifferentProvider}
                hiddenChoiceIds={codexHiddenModels}
                codexProvider={
                  codexProviderScope?.effectiveMultiProvider
                    ? {
                        scope: codexProviderScope,
                        browsingProviderId,
                        browsingDifferentProvider,
                        loading: codexProviderLoading,
                        switching: codexProviderSwitching,
                        catalogError: codexProviderCatalogError,
                        onSelectProvider: setBrowsingProviderId,
                      }
                    : undefined
                }
                onBack={() => {
                  setCardView('dashboard');
                  setModelQuery('');
                }}
                onQueryChange={setModelQuery}
                onPick={(v) => {
                  void handlePickModelOrProvider(v).then((ok) => {
                    if (!ok) return;
                    setCardView('dashboard');
                    setModelQuery('');
                    setHoveredSlug(null);
                  });
                }}
                onHover={setHoveredSlug}
              />
            )}

            {/* 状态 C: 子代理分配列表 (Subagents View) */}
            {cardView === 'subagents' && (
              <ModelSubagentsView
                subagentCap={subagentCap ?? null}
                subagentEngine={subagentEngine}
                subagentConflict={subagentConflict}
                conflictEnv={subagentUi?.conflictEnv}
                kimiUnifiedVisible={kimiUnifiedVisible}
                kimiUnified={kimiUnified}
                kimiSubagentModelOptions={kimiSubagentModelOptions}
                subagentRows={subagentRows}
                expandedSlug={expandedSlug}
                subagentOptions={subagentOptions}
                modelOptionOf={subagentModelOptionOf}
                effectBusy={effectBusy}
                labelFor={(id) => labelFor(id)}
                onBack={() => {
                  setCardView('dashboard');
                  setExpandedSlug(null);
                }}
                onGoEngineSettings={(engine) => {
                  setOpen(false);
                  useChatStore.getState().openSettings({ engine });
                }}
                onSaveKimiSubagent={(patch) => void saveSettings({ kimiSubagentModel: patch })}
                onToggleExpand={setExpandedSlug}
                onPickSubagentModel={(roleSlug, m, changed) => {
                  if (changed) void setSubagentModel(sessionId, roleSlug, m);
                  setExpandedSlug(null);
                }}
              />
            )}

            {modelLoading && cardView !== 'models' && <ModelLoadingRow variant="footer" />}
          </div>
        </Dropdown>
      )}
    </div>
  );
}

export { EffortPicker } from './composer/EffortPicker';

// ---------------------------------------------------------- context ring

/** 上下文占用环 + 用量浮层（含「开始压缩」入口）。导出供测试直接驱动（同 AddMenu）。 */
export function ContextRing({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const usage = useChatStore((s) => s.ui[sessionId]?.usage);
  const compactSession = useChatStore((s) => s.compactSession);
  // 压缩能力快照（单一真源 = 主进程 capabilities.compact）：不支持的引擎**前置**
  // 隐藏压缩按钮，不再「点击后报错」。undefined（会话未启动过）按**支持**处理 ——
  // 与移动端 `!== false` 同解（启动后快照会纠正）。
  const compactCapable = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.capabilities?.compact !== false);
  const busy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  // 压缩在途本地闩：`busy` 要等引擎回合事件才翻转，但**并非所有引擎的压缩都是回合** ——
  // dsh 走 `commands/execute` 的阻塞式 `/compact`，全程不置 session.status，
  // 故 `busy` 在整段压缩期间恒为 false、按钮恒可点（**本次事故就是 dsh**）。
  // 其余引擎的压缩确实会开回合：claude / omp 的 `compact()` → `prompt('/compact')`
  // 置 `promptActive` + 发 `session.status running`（ClaudeAdapter.ts:897,907 /
  // OmpAdapter 同款 running 帧），codex / kimi 亦有 running 帧 —— 对它们 `busy` 分支本就
  // 挡得住，本闩是给 dsh 这类不起回合通道的兜底（顺带统一四处的即时反馈）。
  // 无闩时用户以为「没反应」而连点 → 第二次命中引擎的「已有压缩在途 / 非空闲」
  // 拒绝（dsh 原文 "Compaction is unavailable because this process has an active
  // compaction, or the agent is not idle."），正是本闩要消除的噪声。
  // 与 `ContextOverflowRail` / `CtxFullDialog` / 移动端 `ContextOverflowPill` 同口径；
  // 主进程 `SessionManager.compact` 另有权威守卫（跨渲染层重挂载存活）。
  // 2026-10-01 用户实测「点了没反应还能继续点」。
  const [compacting, setCompacting] = useState(false);
  const [open, setOpen] = useState(false);
  useEscClose(open, () => setOpen(false));
  // 触发钮锚点：本组件同样在底栏 AnimatedBarItem 内，面板就地 absolute/fixed 都会被
  // 收放容器的裁剪链与 transform 吃掉（点击上下文环没反应）→ portal + fixed。
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!usage || usage.size <= 0) return null;

  const pct = Math.min(1, usage.used / usage.size);
  const R = 6.5;
  const CIRC = 2 * Math.PI * R;
  const color = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink-faint)';
  const barColor = pct > 0.85 ? 'bg-err' : pct > 0.65 ? 'bg-warn' : 'bg-accent';

  return (
    <div className="relative">
      <Tip content={`${t('context')} ${Math.round(pct * 100)}% · ${fmtTokens(usage.used)} / ${fmtTokens(usage.size)} tokens`}>
        <button
          ref={btnRef}
          onClick={() => setOpen(!open)}
          className="flex h-7 w-7 items-center justify-center rounded-lg transition hover:bg-bg-hover"
        >
        <svg width="17" height="17" viewBox="0 0 17 17">
          <circle cx="8.5" cy="8.5" r={R} fill="none" stroke="var(--line)" strokeWidth="2.5" />
          <circle
            cx="8.5"
            cy="8.5"
            r={R}
            fill="none"
            stroke={color}
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={`${pct * CIRC} ${CIRC}`}
            transform="rotate(-90 8.5 8.5)"
          />
        </svg>
      </button>
      </Tip>
      <PopoverSurface
        open={open}
        anchorRef={btnRef}
        align="top-end"
        gap={4}
        z="z-40"
        backdropZ="z-30"
        animated={false}
        onDismiss={() => setOpen(false)}
        source="composer.contextRing"
        className="w-72 rounded-2xl border border-line bg-bg-input p-4 shadow-lg"
      >
        {/* 标题行：占用百分比大字 + 状态色点 */}
        <div className="mb-3 flex items-baseline justify-between">
          <span className="text-ui font-semibold">{t('ctxTitle')}</span>
          <span className={`text-lg font-semibold tabular-nums ${pct > 0.85 ? 'text-err' : pct > 0.65 ? 'text-warn' : 'text-ink'}`}>
            {Math.round(pct * 100)}%
          </span>
        </div>
        {/* 分段进度条 */}
        <div className="mb-3 h-2 overflow-hidden rounded-full bg-bg-active">
          <div className={`h-full rounded-full ${barColor} transition-all duration-300`} style={{ width: `${pct * 100}%` }} />
        </div>
        {/* 明细三行 */}
        <div className="mb-3 space-y-1.5 text-[11.5px]">
          <div className="flex justify-between">
            <span className="text-ink-faint">{t('ctxUsed')}</span>
            <span className="font-mono tabular-nums text-ink">{fmtTokens(usage.used)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-ink-faint">{t('ctxFree')}</span>
            <span className="font-mono tabular-nums text-ink">{fmtTokens(Math.max(0, usage.size - usage.used))}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-ink-faint">{t('ctxWindow')}</span>
            <span className="font-mono tabular-nums text-ink">{fmtTokens(usage.size)}</span>
          </div>
        </div>
        {!compactCapable ? (
          // 引擎不支持压缩（能力快照 compact=false）→ 前置说明，不出按钮。
          <div className="rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-ink-faint">
            {t('compactUnsupported')}
          </div>
        ) : busy ? (
          // 任务进行中不能压缩（会与正跑的回合争引擎回合）→ 给提示。
          <div className="rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-warn">
            {t('compactBusy')}
          </div>
        ) : (
          <button
            onClick={() => {
              // 在途闩双保险（disabled 已挡，此处再拦一次防键盘/程序化触发）。
              if (compacting) return;
              setCompacting(true);
              // **不关面板**：压缩期间面板必须留着承载「压缩中…」态 ——
              // 关掉会让用户又看不到任何反馈（2026-10-01 实测的原始症状）。
              void compactSession(sessionId).finally(() => setCompacting(false));
            }}
            disabled={compacting}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {compacting && <BrandSpinner size={12} color="#fff" />}
            {compacting ? t('ctxOverflowCompacting') : t('compactStart')}
          </button>
        )}
      </PopoverSurface>
    </div>
  );
}

/** 上下文已满 — 发送前强制确认：先压缩 / 执意发送 / 取消。 */
function CtxFullDialog({
  onCompact,
  onSendAnyway,
  onClose,
  busy,
  compactCapable = true,
}: {
  /** 触发压缩；返回的 Promise 结算即复位在途闩（内部已吞错，不会 reject）。 */
  onCompact: () => Promise<void>;
  onSendAnyway: () => void;
  onClose: () => void;
  busy?: boolean;
  /** 引擎是否支持压缩（能力快照）；false 时隐藏「压缩并继续」入口。 */
  compactCapable?: boolean;
}): JSX.Element {
  const t = useT();
  useEscClose(true, onClose);
  // 压缩在途闩（与 `ContextRing` / `ContextOverflowRail` / 手机 `ContextOverflowPill`
  // 同口径）：`busy` 只挡「回合在跑」，挡不住 dsh 这类**不起回合**的压缩
  //（`commands/execute` 阻塞式 `/compact`）—— 无闩时用户以为没反应而连点，
  // 第二次命中引擎 "this process has an active compaction" 拒绝。
  // 主进程 `SessionManager.compact` 另有权威守卫（跨重挂载存活），此处是即时反馈。
  const [compacting, setCompacting] = useState(false);
  return (
    <ColumnOverlay z="z-40" className="flex items-center justify-center bg-transparent" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className="w-[420px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl modal-scale-in">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <CircleAlert size={16} className="text-err" />
          {t('ctxFullTitle')}
        </div>
        <p className="mb-4 text-ui leading-6 text-ink-soft">{t('ctxFullBody')}</p>
        {busy && (
          <div className="mb-4 rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-warn">
            {t('compactBusy')}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button onClick={onSendAnyway} className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:border-warn/60 hover:text-warn">
            {t('ctxSendAnyway')}
          </button>
          {!busy && compactCapable && (
            <button
              onClick={() => {
                if (compacting) return; // 在途闩双保险（disabled 已挡）
                setCompacting(true);
                // onCompact 返回压缩 Promise（内部已吞错，不会 reject）——
                // 用 finally 复位闩，避免永久卡「压缩中…」。
                void onCompact().finally(() => setCompacting(false));
              }}
              disabled={compacting}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {compacting && <BrandSpinner size={12} color="#fff" />}
              {compacting ? t('ctxOverflowCompacting') : t('ctxCompactNow')}
            </button>
          )}
        </div>
      </div>
    </ColumnOverlay>
  );
}

// ------------------------------------------------------------------ goal
// GoalBar 已拆至 ./composer/GoalBar（上方 re-export 保持导入面兼容）。

// ----------------------------------------------------------- add (+) menu

/** 控件条的 + 菜单（codex 同款）：选择文件 / 放大输入框 / 浏览器控制 / 电脑控制。
 *  当控件条因右侧面板挤压变窄时，按梯队承接底栏退避的模式开关（Goal/Swarm/Race/Plan/Permission），
 *  并在内部存在活跃模式时将加号图标着色为金色，彻底释放右侧空间以保全模型与思考深度。 */
export function AddMenu({
  sessionId,
  disabled = false,
  menuActions,
  portal = false,
  xagentActive = false,
  xagentSummary,
  sessionLinkActive = false,
  sessionLinkCount = 0,
  onOpenSessionLink,
  onOpenPrompts,
  onOpenXAgent,
  xagentAnchorRef,
  isPlan = false,
  onTogglePlan,
  planSupported = true,
  swarmMode = false,
  onToggleSwarmMode,
  goalMode = false,
  goalActive = false,
  goalEditable = true,
  onToggleGoal,
  className,
  expanded = false,
  onExpand,
  onPickFiles,
  onToolBlocked,
  voiceMenuVisible = false,
  voiceActive = false,
  voiceDisabled = false,
  onToggleVoice,
}: {
  sessionId: string;
  disabled?: boolean;
  /** 共享求解器给出的菜单归属：`+` 菜单唯一可见性输入。 */
  menuActions: readonly ComposerActionId[];
  portal?: boolean;
  xagentActive?: boolean;
  xagentSummary?: string;
  sessionLinkActive?: boolean;
  sessionLinkCount?: number;
  onOpenSessionLink?: () => void;
  onOpenPrompts?: () => void;
  onOpenXAgent?: () => void;
  xagentAnchorRef?: React.RefObject<HTMLButtonElement>;
  isPlan?: boolean;
  onTogglePlan?: () => void;
  planSupported?: boolean;
  swarmMode?: boolean;
  onToggleSwarmMode?: () => void;
  goalMode?: boolean;
  goalActive?: boolean;
  goalEditable?: boolean;
  onToggleGoal?: () => void;
  className?: string;
  expanded?: boolean;
  onExpand: () => void;
  onPickFiles: () => void;
  onToolBlocked: (support: Exclude<McpToolSupport, 'supported'>) => void;
  voiceMenuVisible?: boolean;
  voiceActive?: boolean;
  voiceDisabled?: boolean;
  onToggleVoice?: () => void;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [menuView, setMenuView] = useState<'root' | 'accounts' | 'permissions'>('root');
  const localBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRef = xagentAnchorRef ?? localBtnRef;
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  useEffect(() => {
    if (!open) setMenuView('root');
  }, [open]);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const settingsLoaded = useChatStore((s) => s.settings !== null);
  const defaultPermissionMode = useChatStore((s) => s.settings?.defaultPermissionMode);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const accountSlot = useComposerAccountSlot(meta, open && !disabled, sessionId);
  // browser/computer 的引擎支持矩阵（每会话 MCP 注入面，MCP_TOOL_SUPPORT）：
  // kimi 走唯一的 KAP 通道（无注入面）；meta 瞬态缺失不置灰。
  const toolSupport: McpToolSupport = !meta ? 'supported' : MCP_TOOL_SUPPORT[meta.engine];
  // 无注入面：置灰 + 悬浮完整说明（给替代引擎清单）。
  const blocked = toolSupport !== 'supported';
  const blockedHint = !blocked
    ? undefined
    : t('mcpToolUnsupportedHint', { engine: ENGINE_LABELS[meta!.engine] });

  // 打开设置（未启用）或按当前状态启停受管浏览器/桌面控制。
  const openControl = (kind: 'browser' | 'computer'): void => {
    if (disabled) return;
    setOpen(false);
    if (toolSupport !== 'supported') {
      onToolBlocked(toolSupport);
      return;
    }
    triggerControlMenuAction(kind, t);
  };

  // --- 折叠收纳项的状态与交互 ---
  // 1. Swarm（Kimi KAP 为原生会话切换，Antigravity 为 /swarm 前缀开关）
  const swarmKind = composerSwarmKind(meta?.engine, meta?.capabilities);
  const nativeSwarmOn = useChatStore((s) => !!s.ui[sessionId]?.swarm);
  const swarmOn =
    swarmKind === 'session-toggle'
      ? nativeSwarmOn
      : swarmKind === 'slash-prefix'
        ? swarmMode
        : false;
  const toggleSwarm = (): void => {
    if (swarmKind === 'session-toggle') {
      void useChatStore.getState().setSwarm(sessionId, !nativeSwarmOn);
      return;
    }
    if (swarmKind === 'slash-prefix') {
      onToggleSwarmMode?.();
    }
  };

  // 2. Race
  const races = useRaceStore((s) => s.races);
  const openSetup = useRaceStore((s) => s.openSetup);
  const openRace = useRaceStore((s) => s.openRace);
  const mineRaces = racesForComposer(Object.values(races), sessionId);
  const unfinishedRaces = mineRaces.filter((r) => r.stage !== 'done');
  const doneRaces = mineRaces.filter((r) => r.stage === 'done');
  const raceRunning = unfinishedRaces.some((r) => !r.interrupted);
  const handleRace = (): void => {
    if (unfinishedRaces.length > 0) openRace(unfinishedRaces[0]!.id);
    else if (doneRaces.length > 0) openRace(doneRaces[0]!.id);
    else openSetup();
  };

  // 3. Permission（值域/当前档/可见性/切换统一走 usePermissionModes）
  const perm = usePermissionModes(sessionId);

  // 4. Goal
  const goalOn = goalMode || goalActive;

  // 5. Tower（仅 kimi KAP 原生面）：菜单承接的活跃态与开启入口复用 TowerToggle。
  const towerOn = useChatStore((s) => s.ui[sessionId]?.tower === true);

  // 可见性完全来自共享菜单归属；active 状态只着色金色加号与分割线，
  // 菜单不支持的项不会出现，因此也不会留下孤立空分割线。
  const collapsed = resolveAddMenuCollapsedState({
    menuActions,
    isPlan,
    permActive:
      settingsLoaded && isComposerPermissionActive(meta?.engine, perm.current, defaultPermissionMode),
    swarmOn,
    towerOn,
    raceActive: unfinishedRaces.length > 0,
    xagentActive,
    sessionLinkActive,
    goalOn,
    voiceMenuVisible,
    voiceActive,
  });
  const triggerClass = disabled
    ? `cursor-not-allowed opacity-50 ${collapsed.hasActiveCollapsed ? 'text-accent' : 'text-ink-faint'}`
    : `${open ? 'bg-bg-hover' : 'hover:bg-bg-hover'} ${
        collapsed.hasActiveCollapsed ? 'text-accent' : open ? 'text-ink' : 'text-ink-faint hover:text-ink'
      }`;
  return (
    <div className={`relative ${className ?? ''}`}>
      <Tip content={accountSlot.switchingLabel ?? t('addMenu')}>
        <button
          ref={triggerRef}
          onClick={() => setOpen(!open)}
          disabled={disabled}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition ${triggerClass}`}
        >
          {accountSlot.switching ? <BrandSpinner size={13} color="var(--accent)" /> : <Plus size={14} />}
        </button>
      </Tip>
      {menuOpen && !disabled && (
        <Dropdown
          onClose={menuView !== 'root' ? () => setMenuView('root') : () => setOpen(false)}
          overlayOnClose={() => setOpen(false)}
          leaving={leaving}
          anchor={portal ? triggerRef.current : undefined}
        >
          {menuView === 'accounts' ? (
            <ComposerAccountSubmenu
              sessionId={sessionId}
              meta={meta}
              poolKind={accountSlot.poolKind}
              pool={accountSlot.pool}
              refreshing={accountSlot.refreshing}
              onRefresh={() => accountSlot.refresh(true)}
              onBack={() => setMenuView('root')}
              onClose={() => setOpen(false)}
            />
          ) : menuView === 'permissions' ? (
            <AddMenuPermissionSubmenu
              options={perm.options}
              current={perm.current}
              onSelect={perm.select}
              onBack={() => setMenuView('root')}
              onClose={() => setOpen(false)}
            />
          ) : (
            <AddMenuItems
              expanded={expanded}
              blockedHint={blockedHint}
              toolSupport={toolSupport}
              collapsed={collapsed}
              menuActions={menuActions}
              planSupported={planSupported}
              isPlan={isPlan}
              permCurrent={perm.current}
              permCycle={perm.cycle}
              onOpenPermissions={() => setMenuView('permissions')}
              swarmOn={swarmOn}
              raceRunning={raceRunning}
              unfinishedRacesCount={unfinishedRaces.length}
              goalOn={goalOn}
              goalEditable={goalEditable}
              xagentOn={xagentActive}
              xagentSummary={xagentSummary}
              sessionLinkOn={sessionLinkActive}
              sessionLinkCount={sessionLinkCount}
              onOpenSessionLink={onOpenSessionLink}
              onOpenPrompts={onOpenPrompts}
              onOpenXAgent={onOpenXAgent}
              towerItem={
                <TowerToggle
                  sessionId={sessionId}
                  variant="menu"
                  onTurnedOn={() => setOpen(false)}
                />
              }
              antigravitySwitch={
                <ComposerAccountAddMenuRow
                  meta={meta}
                  poolKind={accountSlot.poolKind}
                  pool={accountSlot.pool}
                  onOpenAccounts={() => setMenuView('accounts')}
                />
              }
              onClose={() => setOpen(false)}
              onPickFiles={onPickFiles}
              onExpand={onExpand}
              onOpenControl={openControl}
              onTogglePlan={onTogglePlan}
              onToggleSwarm={toggleSwarm}
              onHandleRace={handleRace}
              onToggleGoal={onToggleGoal}
              voiceActive={voiceActive}
              voiceDisabled={voiceDisabled}
              onToggleVoice={onToggleVoice}
            />
          )}
        </Dropdown>
      )}
    </div>
  );
}

// ------------------------------------------------------------- primitives

function Dropdown({
  children,
  onClose,
  align = 'left',
  leaving = false,
  anchor,
  overlayOnClose,
  overlay = true,
}: {
  children: React.ReactNode;
  onClose: () => void;
  align?: 'left' | 'right';
  leaving?: boolean;
  anchor?: HTMLElement | null;
  overlayOnClose?: () => void;
  /** 是否渲染全屏遮罩（缺省 true = 点外部关闭）。
   *
   * **输入类弹层必须传 `false`**：本组件缺省会铺一层 `fixed inset-0 z-30`，
   * 它**拦截整页的点击与滚轮**（左侧栏、消息流全都点不动滚不动），只有点它才会
   * 关闭。输入类弹层按契约禁止 click-outside 关闭，若只把 `overlayOnClose` 传成
   * 空操作（初衷是「别关」），遮罩会**永久留在页面上**吞掉所有交互 —— 必须直接
   * 不渲染遮罩，改用 取消 按钮 / Esc 关闭。 */
  overlay?: boolean;
}): JSX.Element {
  useEscClose(!leaving, onClose);
  useActivePopoverRegistration(!leaving);
  const panelRef = useRef<HTMLDivElement>(null);
  const {
    inWindowScope,
    resolvedScope,
    effectivePriority,
    panelZ,
    backdropZIndex,
    pointerRule,
    portalTarget,
  } = useWindowPortalLayer({
    open: true,
    leaving,
    z: 'z-40',
    backdropZ: 'z-30',
    portalEnabled: Boolean(anchor),
  });
  useDialogFocusPortal(panelRef, !leaving, portalTarget);
  // fixed 模式：按锚点按钮 rect 对齐（bottom-9 同款 36px 上移 + 4px 间隙 → bottom = r.top - 4）。
  const anchorStyle = (): React.CSSProperties => {
    const r = anchor?.getBoundingClientRect();
    if (!r) return {};
    const s: React.CSSProperties = { position: 'fixed', bottom: window.innerHeight - r.top + 4 };
    if (align === 'left') s.left = Math.max(8, Math.min(r.left, window.innerWidth - 220));
    else s.right = Math.max(8, window.innerWidth - r.right);
    return s;
  };
  const backdropStyle: React.CSSProperties | undefined =
    backdropZIndex !== undefined ? { zIndex: backdropZIndex, ...pointerRule } : undefined;
  const panelStyle: React.CSSProperties | undefined =
    anchor || panelZ !== undefined
      ? {
          ...(anchor ? anchorStyle() : {}),
          ...(panelZ !== undefined ? { zIndex: panelZ, ...pointerRule } : {}),
        }
      : undefined;
  const body = (
    <>
      {overlay && (
        <div
          data-layer-popover=""
          style={backdropStyle}
          className={`fixed inset-0 z-30 ${leaving ? 'overlay-out' : 'overlay-in'}`}
          onClick={
            inWindowScope
              ? (e) => {
                  e.stopPropagation();
                  (overlayOnClose ?? onClose)();
                }
              : overlayOnClose ?? onClose
          }
        />
      )}
      <div
        ref={panelRef}
        data-layer-popover=""
        style={panelStyle}
        onClick={inWindowScope ? (e) => e.stopPropagation() : undefined}
        className={`${Z_CLASS.shellPopover} min-w-40 max-w-[calc(100vw-16px)] rounded-[18px] border border-line/70 bg-bg-input py-1 shadow-xl ${leaving ? 'pop-out pointer-events-none' : 'pop-in'} ${anchor ? '' : `absolute bottom-9 ${align === 'left' ? 'left-0' : 'right-0'}`}`}
      >
        {children}
      </div>
    </>
  );
  const wrapped = resolvedScope ? (
    <LayerScopeProvider scope={resolvedScope} priority={effectivePriority}>
      {body}
    </LayerScopeProvider>
  ) : (
    body
  );
  return anchor && portalTarget ? createPortal(<ConversationSurfaceReset>{wrapped}</ConversationSurfaceReset>, portalTarget) : body;
}
