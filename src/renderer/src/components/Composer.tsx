/**
 * Composer — floating rounded input card. Control strip layout
 * (engine → mode → permissions → swarm/goal | model → effort → context
 * ring → expand → send), drag-and-drop attachments (images pinned above
 * the textarea, files as inline chips), Shift+Tab mode cycling, a goal
 * status line, and click-to-compact context ring.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ColumnOverlay from './ColumnOverlay';
import {
  CircleAlert,
  Pause,
  Pencil,
  Play,
  Plus,
  Target,
  Trash2,
} from 'lucide-react';

import { MCP_TOOL_SUPPORT, planModeEngineSupported, planModeSupported, type ChatSelection, type CodexCatalogModel, type GoalControlAction, type McpToolSupport, type OmpModelEntry, type OpencodeModelEntry, type PermissionMode, type SubagentRole, type TowerBranchList } from '@shared/types';
import { useChatStore, type QueuedMessage } from '../store/chatStore';
import { COMPOSER_BAR_PL, COMPOSER_TOP_RAILS_MX } from './chatColumnLayout';
import { engineDefaultsToGoalSupported, engineGoalBlockedIsTerminal, engineSupportsGoalLiveEdit, engineSupportsMagicKeywords } from '@shared/engineCapabilities';
import { CLAUDE_SUBAGENT_MODEL_SLUGS, subagentCapability } from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { dshPresetLabel } from '@shared/dshPresets';
import { cleanGoalObjective } from '@shared/goal';
import { fmtElapsedClock, fmtTokens } from '@shared/format';
import { requestFilePreviewWithFeedback } from '../linkActions';
import { useRaceStore } from '../store/raceStore';
import { useT, useLang, raceStageKey } from '../i18n';
import { useComposerDraft } from '../hooks/useComposerDraft';
import { useXAgentComposerPresence } from '../hooks/useXAgentComposerPresence';
import { DESKTOP_INPUT_OVERFLOW_HEIGHT, useComposerExpand } from '../hooks/useComposerExpand';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { usePermissionModes } from './permissionModes';
import { hiddenModelSlugs, modelPickerFallback } from './modelPickerFallback';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { acpEffortModels, acpEffortSelectionSupported, resolveAcpEffortSelection } from './antigravityEffort';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { BrandSpinner } from './brand';
import { showToast } from '../store/toastStore';
import TowerGlyph from './TowerGlyph';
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
import { CLAUDE_EFFORTS, EFFORTS, OMP_BASE_EFFORTS, resolveEffectiveEffort } from '../effort';
import { modelDisplayLabel, engineUsesDshCatalog } from '@shared/engineModelCatalog';
import { activeFirstRoots } from '../workspaceContext';
import { type ModelOption } from '@shared/modelCatalog';
import PlanWidget from './PlanWidget';
import { resolveVisiblePlan } from '@shared/planVisibility';
import ChangesBar from './ChangesBar';
import { useChangesRailState } from './useChangesRailState';
import ShadowGitRail from './ShadowGitRail';
import ContextOverflowRail, { useContextOverflowRailState } from './ContextOverflowRail';
import WorktreeMergeBar, { useWorktreeMergeBarState } from './WorktreeMergeBar';
import CronRail, { useCronRailState } from './CronRail';
import TowerRail, { useTowerRailState } from './TowerRail';
import { WorkflowRail, useWorkflowRailState } from './WorkflowRail';
import { BackgroundRail, useBackgroundRailData } from './BackgroundRail';
import { anyRailSlotActive, RailStack, type RailSlot } from './RailStack';
import { RailHeaderRow, RailHint } from './railRow';
import { QueuePanel } from './QueuePanel';
import {
  advanceGoalBarClock,
  clearGoalClockLedger,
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
  AddMenuItems,
  AnimatedBarItem,
  ComposerSendButton,
  DropdownItem,
  EffortSlider,
  GoalDeleteDialog,
  IconBtn,
  PlanToggle,
  SwarmToggle,
  TowerBasePickerBody,
} from './composer/ComposerBars';
import { executeComposerSend } from './composer/composerSendAction';
import { buildModelChoices } from './composer/modelPickerHelpers';
import {
  ModelCatalogView,
  ModelPickerDashboard,
  ModelSubagentsView,
  OpenCodeDetailCard,
} from './composer/ModelPickerViews';
import { useComposerMediaAndDrafts } from './composer/useComposerMediaAndDrafts';
import { useComposerMenusAndHotkeys } from './composer/useComposerMenusAndHotkeys';

export { PlanToggle };

export default function Composer({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  // 已归档会话是只读查看态：输入/发送/回退全部冻结，仅允许阅读与复制。
  const archived = !!meta?.archived;
  // 有序草稿快照（胶囊位置）与「已恢复」门闩：草稿 state/附件/卸载写回走共享
  // useComposerDraft；这里只保留 Composer 独有的 chip/segments 侧状态。
  const draftSnapshotRef = useRef<ChipDraftSnapshot | null>(null);
  const restoredDraft = useRef(false);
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
    getDraftSegments: () => (restoredDraft.current ? draftSnapshotRef.current ?? undefined : undefined),
  });
  const {
    expanded,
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
    readScrollOverflow: () => chipRef.current?.isScrollOverflowing(DESKTOP_INPUT_OVERFLOW_HEIGHT) ?? false,
    onFocusEditor: () => chipRef.current?.focusRestoringCaret(),
  });
  const [ctxFullOpen, setCtxFullOpen] = useState(false);
  const [goalMode, setGoalMode] = useState(false);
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
  const ui = useChatStore((s) => s.ui[sessionId]);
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
  const sendKey = useChatStore((s) => s.settings?.sendKey ?? 'enter');
  const sendPrompt = useChatStore((s) => s.sendPrompt);
  const selections = useChatStore((s) => s.selections[sessionId] ?? NO_SELECTIONS);
  const cancel = useChatStore((s) => s.cancel);
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  const cancelling = useChatStore((s) => !!s.cancelling[sessionId]);
  // 主进程侧投递在途（cron/赛马等来源）：无回合可停但消息应走排队、状态要可见。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  // 回退事务进行中：本会话输入不直发，走排队；用户仍可切换到其他会话。
  const undoing = useChatStore((s) => !!s.undoing[sessionId]);

  // 在途发送（含启动期等待投递）也算忙 — 后续消息走排队，避免并发 prompt。
  const busy = meta?.status === 'running' || meta?.status === 'awaiting' || sending;
  // 广义在途 = 回合在跑（busy，可停）或投递在途/回退事务（无可停）——
  // 排队/占位/按钮指示用它；停止按钮仍只看 busy。
  const inFlight = busy || dispatching || undoing;
  // 引擎启动中：不再拦发送 — 主进程 prompt 会等启动完成后自动投递
  //（ws-b 同款体验：输入永不禁用，首条消息后台补投）。
  const starting = meta?.status === 'starting';
  // 回合收尾但引擎后台任务仍存活/待接续：不拦输入，占位提示后台在跑。
  const bg = ui?.bgPending;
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
    ((bg?.alive ?? 0) > 0 || ui?.tower === true);
  // 右键翻面中止（彩蛋）：执行中且有草稿时，右下角显示的是「加入等待队列」时钟，
  // 老交互死角是「想中止须先把草稿剪切走、停完再贴回」。改为**右键就地翻面**成
  // 中止钮 —— 鼠标原地左键即停、草稿原样保留；指针移开 / 回合收尾 / 草稿清空 /
  // 切会话自动翻回。空输入时本就显示停止钮，无需翻面（canFlipStop 依赖 busy）。
  const hasDraft = !!text.trim() || attachments.length > 0 || selections.length > 0;
  useXAgentComposerPresence(sessionId, text, hasDraft, archived);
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
  const planSupported = meta ? planModeSupported(meta.engine, meta.agentPreset) : false;
  // **引擎级** Plan 支持（判据 `planModeEngineSupported(meta.engine)`，不看 dsh preset）：
  // false = 引擎根本没有 Plan 轴（如 omp，PLAN_MODE_SUPPORT=false）→ Plan 入口
  // **整条隐藏**（不是置灰）。dsh 恒 true（其 preset 差异仍由上面的 planSupported
  // 细化，minimal 下按钮仍出现且置灰，行为不变）。
  const planEngineSupported = meta ? planModeEngineSupported(meta.engine) : false;
  const isPlan = planSupported && ui?.modes.planMode === true;
  const usage = ui?.usage;
  const ctxFull = !!usage && usage.size > 0 && usage.used / usage.size >= 1;

  const media = useComposerMediaAndDrafts({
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
  });

  const send = (opts?: { force?: boolean }): void =>
    executeComposerSend({
      sessionId,
      archived,
      chipRef,
      text,
      attachments,
      selections,
      goalMode,
      inFlight,
      undoing,
      goalLiveEdit,
      ctxFull,
      injectable,
      setText,
      setAttachments,
      setGoalMode,
      setCtxFullOpen,
      collapseExpanded,
      sendPrompt,
      t,
      force: opts?.force,
    });

  /** 🎯 Goal — 目标是「模式」而非即时发送：点击只切换目标编辑模式
   *（不提交），随后按发送/回车才把输入作为 objective 提交给引擎
   *（codex thread/goal/set 与 kimi KAP goal_objective）。与 Plan 互斥。
   *  不支持的引擎按钮照常展示，点击弹「不支持」提示（产品要求：
   *  显式告知而非隐藏）。 */
  /** 目标控件可见性（底栏 + 收进 + 菜单单一真源）：引擎支持则保留；
   *  不支持则整体隐藏，但已有活跃 goal 时例外保留（防状态被静默降级）。 */
  const showGoal = goalCapable || goalActive;
  // ⚡ Swarm 仅 kimi KAP 原生面可切（会话能力快照）：+ 菜单据此决定是否收录该项。
  const swarmCapable = !!meta?.capabilities?.swarm;
  const barLayout = useComposerBarLayout(sessionId, cardRef, {
    isPlan,
    planEngineSupported,
    permissionVisible,
    showGoal,
    goalMode,
    goalActive,
    showCornerToggle: showCornerToggle && !archived,
  });
  // 压缩能力（与移动端 SessionToolbar 同解：`!== false`）—— undefined（会话未启动过）
  // 按支持处理，启动后快照纠正。用于 CtxFullDialog 的前置入口收敛。
  const compactCapable = meta?.capabilities?.compact !== false;
  const toggleGoalMode = (): void => {
    if (archived) return;
    if (!goalCapable) return; // 兜底：控件本不渲染，仅防能力快照竞态
    if (isPlan) void useChatStore.getState().setPlanMode(false); // 互斥：退出 Plan
    setGoalMode((v) => !v);
    chipRef.current?.focus();
  };

  const cycleMode = (): void => {
    if (archived || !planSupported) return;
    const setPlanMode = useChatStore.getState().setPlanMode;
    if (!isPlan) setGoalMode(false); // 进入 Plan → 退出目标模式（二者互斥）
    void setPlanMode(!isPlan);
  };

  const menus = useComposerMenusAndHotkeys({
    sessionId,
    archived,
    goalMode,
    starting,
    meta,
    text,
    sendKey,
    chipRef,
    setGoalMode,
    collapseExpanded,
    canEscapeCollapse,
    onSend: () => send(),
  });

  const images = attachments.filter((a) => a.isImage);
  const composerPlaceholder = composerPlaceholderText(t, {
    archived,
    goalMode,
    isPlan,
    inFlight,
    starting,
    bgRunning,
    sendKey,
  });

  const { imagesRowClass, inputClass } = resolveDesktopComposerClasses({
    expanded,
    showCornerToggle,
    archived,
    hasImages: images.length > 0,
  });

  return (
    <>
      <ComposerExpandShell
        expanded={expanded}
        collapsedHeight={collapsedHeight}
        slotRef={expandSlotRef}
        cardRef={cardRef}
        onDrop={media.onDrop}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = archived ? 'none' : 'copy';
        }}
        topRails={
          <TopRails
            sessionId={sessionId}
            onEditGoal={(goalText) => {
              if (archived) return;
              // 编辑 = 回填目标到输入框并进入目标模式，改完点发送即 UpdateGoal
              setText(goalText);
              setGoalMode(true);
              chipRef.current?.focus();
            }}
            onEditItem={(item) => {
              if (archived) return;
              media.restoreMessage(item.text, item.attachments, item.selections);
              if (item.goal) setGoalMode(true); // goal 队列项编辑后仍以 goal 提交
              useChatStore.getState().removeQueued(sessionId, item.id);
              chipRef.current?.focus();
            }}
            onViewSelection={(sels) => setViewingSels(sels)}
          />
        }
      >
          {/* @ 文件补全 — 与斜线菜单同位（仅工作区会话触发；上浮态卡内底栏上方弹出防顶穿标题栏）*/}
          {menus.atOpen && (
            <AtFileMenu
              query={menus.atQuery ?? ''}
              items={menus.atItems}
              active={menus.atActiveClamped}
              loading={menus.atLoading}
              inside={expanded}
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

          {/* 代码选区引用改为行内胶囊（见 insertSelectionChip），不再占卡片行 */}

          <ChipInput
            ref={chipRef}
          onDraftSnapshot={(snapshot) => { if (restoredDraft.current) draftSnapshotRef.current = snapshot; }}
            value={text}
            onChange={setText}
            disabled={archived}
            onKeyDown={menus.onKeyDown}
            onImagePaste={media.handleImagePaste}
            onSelChipsChange={media.syncSelChips}
            onFileChipsChange={media.syncFileChips}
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

          <div className={`flex items-center gap-1.5 ${COMPOSER_BAR_PL} pr-2 pb-2 ${archived ? 'pointer-events-none opacity-60' : ''}`}>
            <EngineBadge sessionId={sessionId} onSwitchEngine={flushDraft} />
            {/* + 菜单（codex 同款）：选择文件 / 放大输入框 / 浏览器 / 电脑控制。
                当输入框因右侧面板变窄时，按梯队承接从底栏退避的模式开关（Goal/Swarm/Race/Plan/Permission），
                并在内部存在活跃模式时点亮金色微标，彻底释放右侧空间以保全模型与思考深度。 */}
            <AddMenu
              sessionId={sessionId}
              disabled={archived}
              hideGoal={barLayout.hideGoal}
              hideRace={barLayout.hideRace}
              hideSwarm={barLayout.hideSwarm}
              swarmCapable={swarmCapable}
              hidePermission={barLayout.hidePermission}
              hidePlan={barLayout.hidePlan}
              isPlan={isPlan}
              onTogglePlan={cycleMode}
              planSupported={planSupported}
              goalMode={goalMode}
              goalActive={goalActive}
              goalCapable={showGoal}
              onToggleGoal={toggleGoalMode}
              expanded={expanded}
              onExpand={toggleExpanded}
              onPickFiles={() => fileInputRef.current?.click()}
              onToolBlocked={setToolBlocked}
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

            {/* PermissionPicker: 独立平滑动画展开/收起（引擎只有一档 → 整条隐藏） */}
            <AnimatedBarItem visible={barLayout.barPermission}>
              <PermissionPicker sessionId={sessionId} />
            </AnimatedBarItem>

            {/* PlanToggle: 独立平滑动画展开/收起（引擎级无 Plan 轴 → 整条隐藏） */}
            <AnimatedBarItem visible={barLayout.barPlan}>
              <PlanToggle
                isPlan={isPlan}
                onToggle={cycleMode}
                planSupported={planSupported}
              />
            </AnimatedBarItem>

            {/* SwarmToggle: 独立平滑动画展开/收起（合取 swarmCapable，消除不支持引擎下的 6px 空壳间距） */}
            <AnimatedBarItem visible={barLayout.barSwarm}>
              <SwarmToggle sessionId={sessionId} />
            </AnimatedBarItem>

            {/* TowerToggle: 独立平滑动画展开/收起（合取 towerCapable，消除不支持引擎下的 6px 空壳间距） */}
            <AnimatedBarItem visible={barLayout.barTower}>
              <TowerToggle sessionId={sessionId} />
            </AnimatedBarItem>

            {/* RaceToggle: 独立平滑动画展开/收起 */}
            <AnimatedBarItem visible={barLayout.barRace}>
              <RaceToggle sessionId={sessionId} />
            </AnimatedBarItem>

            {/* Goal: 独立平滑动画展开/收起 */}
            <AnimatedBarItem visible={barLayout.barGoal}>
              <Tip content={t('goalToggle')}>
                <button
                  onClick={toggleGoalMode}
                  className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition ${goalMode || goalActive ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
                >
                  {/* Target 是三层同心圆，fill 会糊成纯色圆点 — 保持描边，激活态靠底色/文字色区分 */}
                  <Target size={13} />
                </button>
              </Tip>
            </AnimatedBarItem>
            <ComposerCornerExpandButton
              visible={showCornerToggle}
              expanded={expanded}
              archived={archived}
              onToggle={toggleExpanded}
            />

            <div className="flex-1" />

            {/* 模型选择：永远保住！自适应弹性伸缩，拒绝硬编码100px截断；窄宽时优先隐去思考深度以保全模型名 */}
            <ModelPicker sessionId={sessionId} hideEffort={barLayout.hideEffort} />
            {/* 上下文环：合取有效 usage 与宽度阈值平滑淡出退避 */}
            <AnimatedBarItem visible={barLayout.barContextRing}>
              <ContextRing sessionId={sessionId} />
            </AnimatedBarItem>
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
              goalMode={goalMode}
              emptyInput={!text.trim() && attachments.length === 0 && selections.length === 0}
              onSend={() => send()}
              onCancel={() => void cancel()}
              setStopFlip={setStopFlip}
              setFlipBack={setFlipBack}
            />
          </div>
      </ComposerExpandShell>

      {ctxFullOpen && (
        <CtxFullDialog
          onCompact={() => {
            // **不关弹窗**：压缩是长动作（180s 量级），弹窗要留着承载「压缩中…」
            // 与禁用态 —— 关掉等于又回到「没有任何反馈」的原始症状。
            // 在途闩在 CtxFullDialog 内部（与 ContextRing 同款，见其注释）；
            // 返回 Promise 让弹窗在结算时复位闩（chatStore.compactSession 内部吞错）。
            return useChatStore.getState().compactSession();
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
      <EngineSwitchOverDialog />
    </>
  );
}

// ------------------------------------------------------------ top rails

/** 输入框上方的叠层行条卡（codex 风格）：比输入框窄，顺序 worktree合流 → 定时任务去向 → 等待发送 → 待办 → 赛马 → 变更 → Goal
 *  均无内容时整体不渲染，避免空卡片残边。worktree 的 rail 永远在最顶上。 */
export function TopRails({
  sessionId,
  onEditGoal,
  onEditItem,
  onViewSelection,
}: {
  sessionId: string;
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
  // Workflow rail: after race, before tower (契约 80: 赛马 → Workflow → 塔)
  const workflowRail = useWorkflowRailState(sessionId);
  // 后台任务 rail：原生台账快照优先，缺省回落到消息流派生（Monitor / 后台 Bash /
  // 异步子代理；Workflow 仍由上面专属 rail 承载）。数据在 Composer 只取一次，
  // 组件只渲染不重复扫描（旧实现组件内再算一遍，每秒全量扫两趟）。
  const backgroundRail = useBackgroundRailData(sessionId);
  // 行条栈注册表：**顺序 = 数组下标**；`active` 由节点自身推导（同一表达式，无法漂移）。
  // 桌面行条自带 border-b 单向底线，不参与 separator 推导（手机端由 RailStack 下发）。
  const slot = (id: string, node: JSX.Element | null | false | undefined): RailSlot => ({ id, active: !!node, render: () => node });
  const railSlots: RailSlot[] = [
    slot('merge', mergeBar && <WorktreeMergeBar sessionId={sessionId} state={mergeBar} />),
    slot('cron', cronRail && <CronRail sessionId={sessionId} />),
    slot('queue', hasQueue && <QueuePanel sessionId={sessionId} onEditItem={onEditItem} onViewSelection={onViewSelection} />),
    slot('plan', hasPlan && <PlanWidget sessionId={sessionId} />),
    slot('race', hasRace && <RaceStatusPill sessionId={sessionId} />),
    slot('workflow', workflowRail && <WorkflowRail sessionId={sessionId} />),
    slot('background', backgroundRail && <BackgroundRail sessionId={sessionId} data={backgroundRail} />),
    slot('tower', tower && <TowerRail sessionId={sessionId} />),
    slot('shadow', shadowRefusal && <ShadowGitRail sessionId={sessionId} refusal={shadowRefusal} />),
    slot('ctx', ctxOverflow && <ContextOverflowRail sessionId={sessionId} used={ctxOverflow.used} size={ctxOverflow.size} />),
    slot('changes', visibleChanges && <ChangesBar sessionId={sessionId} entries={visibleChanges} dismissKey={changesRail.dismissKey} />),
    slot('goal', hasGoal && <GoalBar sessionId={sessionId} onEdit={onEditGoal} />),
  ];
  // 空壳守卫（契约 492 ②）：可见槽位为空时整卡不渲染，杜绝零子节点的带边框空壳。
  if (!anyRailSlotActive(railSlots)) return null;
  return (
    <div className={`${COMPOSER_TOP_RAILS_MX} -mb-px overflow-hidden empty:hidden rounded-t-xl border border-b-0 border-line bg-bg`}>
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
}: {
  sessionId: string;
  onSwitchEngine: () => void;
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
          disabled={switching}
          onClick={() => setOpen(!open)}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-soft transition ${switching ? 'cursor-default opacity-70' : 'hover:bg-bg-hover hover:text-ink'}`}
        >
          {switching ? <BrandSpinner size={14} color="var(--accent)" /> : <EngineIcon engine={meta.engine} size={14} />}
        </button>
      </Tip>
      {open && !switching && (
        <Dropdown onClose={() => setOpen(false)}>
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
export function PermissionPicker({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const { options, current: shownCurrent, visible, select } = usePermissionModes(sessionId);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 触发钮锚点：本组件在底栏 AnimatedBarItem 内，菜单必须走 Dropdown 的 anchor 通道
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
          className="flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
        >
          {/* 选中态只显示档位图标，完整文案进 Tip */}
          <CurrentIcon size={13} />
        </button>
      </Tip>
      {menuOpen && (
        <Dropdown onClose={() => setOpen(false)} leaving={leaving} anchor={btnRef.current}>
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
export function TowerToggle({ sessionId }: { sessionId: string }): JSX.Element | null {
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
      })
      .catch((err: unknown) => showToast({ message: describeFailure(err), kind: 'warn' }))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <Tip content={`${on ? t('towerToggleOff') : t('towerToggleOn')}${t('towerToggleNativeTag')}`}>
        {/* 锚点包一层：Dropdown 的 fixed 坐标由锚点 rect 算出，而 Tip 会克隆子元素，
            直接把 ref 挂在 Tip 的 child 上不可靠 —— 故显式包一个 span 作锚。 */}
        <span ref={anchorRef} className="inline-flex">
          <button
            onClick={() => {
              if (busy) return;
              if (on) turnOff();
              else setBaseOpen(true);
            }}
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
      {baseOpen && (
        // 输入类弹层：**禁止 click-outside 关闭**（防误触丢掉已选的分支），
        // 只允许「取消」按钮或 Esc 关闭。
        // ⚠ `overlay={false}` 是**必须**的：Dropdown 缺省会铺一层 `fixed inset-0 z-30`
        // 遮罩吞掉整页点击与滚轮（左侧栏/消息流全点不动滚不动），且因为本弹层禁止
        // click-outside 关闭，那层遮罩会**永久留在页面上**直到用户找到 取消 —— 实测
        // 踩中（用户报「出现错误后左侧菜单都点不了滚动不了」）。不渲染遮罩即可，
        // 关闭仍由 Dropdown 内建的 Esc keydown 与「取消」按钮承担。
        // ⚠ `anchor` 走 fixed 定位：TopRails 容器带 `overflow-hidden`，absolute 会被裁。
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
      )}
    </>
  );
}

/** 🏇 赛马入口 —— 赛马寄生于宿主对话，严格按当前会话过滤： *  · 本对话有未完成赛马 → 高亮（进行中=accent，待继续=警示色），点击直入赛马视图；
 *  · 只有已完成的 → 下拉（回顾 + 发起新赛马）；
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
  const unfinished = mine.filter((r) => r.stage !== 'done');
  const doneOnes = mine.filter((r) => r.stage === 'done');
  const running = unfinished.some((r) => !r.interrupted);
  // 最近一场未完成赛马：tooltip 带上真实阶段，宿主对话里无需进赛马页
  // 就能知道「跑到哪了」；无未完成赛马时该值为 undefined。
  const activeUnfinished = unfinished.find((r) => !r.interrupted) ?? unfinished[0];
  const unfinishedTip = activeUnfinished
    ? activeUnfinished.interrupted
      ? t('composerRaceResume')
      : `${t('composerRaceRunning')} · ${t(raceStageKey(activeUnfinished.stage, Boolean(activeUnfinished.roles?.racerC)))}`
    : t('composerRaceRunning');
  // 图标与 text 着色（currentColor）：进行中=accent 色字、待继续=warn 色字。
  const tint = running
    ? 'bg-accent-soft font-medium text-accent'
    : unfinished.length
      ? 'bg-warn/15 font-medium text-warn hover:bg-bg-hover'
      : 'text-ink-faint hover:bg-bg-hover hover:text-ink';
  // 对齐 SwarmToggle 的灰/彩语义：本对话没配置过赛马时图标压淡（hover 恢复提示可点）。
  const plain = mine.length === 0;
  return (
    <div className="relative">
      <Tip content={
          unfinished.length ? unfinishedTip : doneOnes.length ? t('composerRaceReview') : t('composerRaceStart')
        }>
        <button
          ref={btnRef}
          onClick={() =>
            unfinished.length ? openRace(unfinished[0]!.id) : doneOnes.length ? setOpen(!open) : openSetup()
          }
        className={`group flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition ${tint}`}
        >
          <RaceHorse size={15} className={plain ? 'opacity-70 transition group-hover:opacity-100' : ''} />
        </button>
      </Tip>
      {menuOpen && (
        <Dropdown onClose={() => setOpen(false)} leaving={leaving} anchor={btnRef.current}>
          <div className="px-3 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{t('composerRaceMenu')}</div>
          {doneOnes.map((r) => (
            <DropdownItem
              key={r.id}
              active={false}
              onClick={() => {
                setOpen(false);
                openRace(r.id);
              }}
            >
              <span className="flex min-w-0 max-w-60 items-center gap-2">
                <RaceHorse size={12} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{r.prompt}</span>
                <span className="shrink-0 text-[10px] text-ink-faint">{t('statusDone')}</span>
              </span>
            </DropdownItem>
          ))}
          <DropdownItem
            active={false}
            onClick={() => {
              setOpen(false);
              openSetup();
            }}
          >
            {t('composerNewRace')}
          </DropdownItem>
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
  compact: _compact = false,
}: {
  sessionId: string;
  align?: 'left' | 'right';
  portal?: boolean;
  hideEffort?: boolean;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const uiModels = useChatStore((s) => s.ui[sessionId]?.models);
  // 只有真正在跑/等待操作时才提示生效说明；引擎启动/投递在途不弹。
  const effectBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const setModel = useChatStore((s) => s.setModel);
  const setSubagentModel = useChatStore((s) => s.setSubagentModel);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const kimiUnified = useChatStore((s) => s.settings?.kimiSubagentModel);
  const subagentEngine = meta?.engine;
  const subagentRoles = useChatStore((s): SubagentRole[] | undefined => (subagentEngine ? s.settings?.subagentRoles?.[subagentEngine] : undefined));
  const subagentUi = useChatStore((s) => s.ui[sessionId]?.subagents);
  const subagentRows = useMemo(() => {
    const cap = subagentCapability(subagentEngine);
    const overrides = subagentEngine && meta && cap?.scope !== 'global' ? (meta.subagentOverrides?.[subagentEngine] ?? {}) : {};
    return mergedSubagentRoles(subagentEngine, subagentRoles).map((role) => ({ ...role, effective: overrides[role.slug] ?? role.model }));
  }, [subagentRoles, meta, subagentEngine]);

  const catalog = useChatStore((s) => s.codexCatalog);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const settings = useChatStore((s) => s.settings);
  const maybeRefreshEngineConfigs = useChatStore((s) => s.maybeRefreshEngineConfigs);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  // omp 分支覆盖模型清单、off/auto+thinking[] 档位与 ompCatalog 懒加载
  //（ModelPicker / EffortPicker 共用）。
  const isOmp = meta?.engine === 'omp';
  const isDsh = meta?.engine === 'dsh';
  const isOpencode = meta?.engine === 'opencode';
  const piCatalogEngine = needsPiCatalog(meta?.engine);
  useEffect(() => {
    if (isOmp) void loadOmpCatalog();
  }, [isOmp, loadOmpCatalog]);
  useEffect(() => {
    if (isDsh) void loadDshCatalog();
  }, [isDsh, loadDshCatalog]);
  useEffect(() => {
    if (isOpencode) void loadOpencodeCatalog();
  }, [isOpencode, loadOpencodeCatalog]);
  // Pi 目录：活会话启动时会写主进程缓存；恢复的会话/未启动会话走一次性只读探针。
  useEffect(() => {
    if (piCatalogEngine) void loadPiCatalog();
  }, [piCatalogEngine, loadPiCatalog]);
  const ompLoading =
    isOmp && (!ompCatalog || (!uiModels?.available?.length && meta?.status !== 'closed' && meta?.status !== 'error'));
  const ocLoading =
    isOpencode && (!ocCatalog || (!uiModels?.available?.length && meta?.status !== 'closed' && meta?.status !== 'error'));
  // 思考深度（Effort）状态与数据源
  const override = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefault = useChatStore((s) => s.codexDefaultEffort);
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const qoderModels = useChatStore((s) => s.qoderModels);

  const catalogSlugs = catalog.map((c) => c.slug);
  // 与 Ctrl+M 共用同一目录 fallback（R2 P2）：runtime → 引擎目录 → current，
  // 含 Pi 一次性探针目录与 omp 运行时 provider 合并。
  const { current, available } = modelPickerFallback({
    engine: meta?.engine,
    current: uiModels?.current || meta?.modelId || '',
    runtimeAvailable: uiModels?.available ?? [],
    codexSlugs: catalogSlugs,
    ompCatalog,
    opencodeCatalog: ocCatalog,
    piModels,
    antigravityModels,
    qoderModels,
    hidden: hiddenModelSlugs(settings, meta?.engine),
  });
  const [open, setOpen] = useState(false);
  const [cardView, setCardView] = useState<'dashboard' | 'models' | 'subagents'>('dashboard');
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [hoveredSlug, setHoveredSlug] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState('');

  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 外部请求展开（超窗行条「换大模型」快捷入口）：nonce 驱动，重复点击重开。
  const pickerRequest = useChatStore((s) => s.modelPickerRequests[sessionId]);
  const consumedPickerRequest = useRef(pickerRequest);
  useEffect(() => {
    if (pickerRequest === undefined || pickerRequest === consumedPickerRequest.current) return;
    consumedPickerRequest.current = pickerRequest;
    setOpen(true);
  }, [pickerRequest]);

  // 重置子视图
  useEffect(() => {
    if (!open) {
      setCardView('dashboard');
      setExpandedSlug(null);
      setHoveredSlug(null);
      setModelQuery('');
    }
  }, [open]);

  const effortNotified = useRef(false);
  useEffect(() => {
    if (open) effortNotified.current = false;
  }, [open]);

  if (!current && !available.length) {
    if (ompLoading || ocLoading) {
      return (
        <Tip content={t('ocModelLoading')}>
          <span className="flex items-center px-2 py-1 text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" />
          </span>
        </Tip>
      );
    }
    return null;
  }

  const entryOf = (id: string): CodexCatalogModel | undefined => catalog.find((c) => c.slug === id);
  const ompEntryOf = (id: string): OmpModelEntry | undefined => (isOmp ? ompCatalog?.models.find((c) => c.slug === id) : undefined);
  const ocEntryOf = (id: string): OpencodeModelEntry | undefined => (isOpencode ? ocCatalog?.models.find((c) => c.slug === id) : undefined);
  const labelFor = (id: string, short?: boolean): string =>
    modelDisplayLabel(meta?.engine, id, { codexCatalog: catalog, ompCatalog, opencodeCatalog: ocCatalog, dshCatalog, piModels, kimiCatalog: uiModels?.catalog, kimiModels, claudeLabels, lang, short });
  const activeId = current || available[0]!;

  const subagentCap = subagentCapability(meta?.engine);
  const subagentEntryVisible = subagentCap?.level === 'per-role' && subagentRows.length > 0;
  const kimiUnifiedVisible = subagentCap?.level === 'unified';
  const subagentSpecificCount = subagentRows.filter((r) => r.effective !== 'inherit').length;
  const subagentConflict = subagentUi?.conflictActive === true && !!subagentUi?.conflictEnv;

  // 生效思考深度解析
  const resolved = resolveEffectiveEffort({
    engine: meta?.engine,
    override,
    activeModel: activeId,
    kimiModels,
    kimiCatalog: uiModels?.catalog,
    codexCatalog: catalog,
    codexDefaultEffort: cfgDefault,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels,
    qoderModels,
    ompThinking,
  });

  const notifyEffortIfBusy = (changed: boolean): void => {
    if (!changed || effortNotified.current) return;
    effortNotified.current = true;
    if (effectBusy) useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'effort');
  };

  const handleEffortSelect = (i: number): void => {
    if (!resolved) return;
    const value = resolved.options[Math.max(0, Math.min(resolved.options.length - 1, i))]!;
    notifyEffortIfBusy(value !== resolved.value);
    useChatStore.getState().setSessionEffort(sessionId, value);
  };

  const effortItemLabel = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
  const showFollowDefault = resolved ? !resolved.explicit : false;
  const effortDisplay = resolved
    ? showFollowDefault
      ? t('effortFollowDefault')
      : effortItemLabel(resolved.value)
    : '';

  const pick = (id: string): void => {
    if (effectBusy && id !== activeId) {
      useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'model');
    }
    void setModel(id, sessionId);

    // 档位值域与默认档由当前引擎的运行时声明与目录共同决定；未知时保留用户选择。
    let newOptions: string[] = [];
    let defaultEffort: string | undefined;
    let domainKnown = false;

    if (isOmp) {
      const oEntry = ompEntryOf(id);
      // 运行时值域带 model 归属：命中本次选择的新模型才可用（旧模型的档位对
      // 新模型无效，不能拿来当默认档）。
      const rtOptions = ompThinking?.model === id && ompThinking.available.length ? ompThinking.available : undefined;
      if (rtOptions) {
        newOptions = [...rtOptions];
        defaultEffort = newOptions[newOptions.length - 1];
        domainKnown = true;
      } else if (oEntry) {
        domainKnown = true;
        if (oEntry.reasoning !== false) {
          newOptions = oEntry.efforts?.length ? [...OMP_BASE_EFFORTS, ...oEntry.efforts] : OMP_BASE_EFFORTS;
          defaultEffort = newOptions[newOptions.length - 1];
        }
      }
    } else if (isOpencode) {
      const ocEntry = ocEntryOf(id);
      domainKnown = !!ocEntry;
      newOptions = ocEntry?.efforts ?? [];
      defaultEffort = ocEntry?.defaultEffort ?? newOptions[0];
    } else if (meta?.engine === 'dsh') {
      const dEntry = dshCatalog?.models.find((m) => m.slug === id);
      domainKnown = !!dEntry;
      newOptions = dEntry?.efforts ?? [];
      defaultEffort = dEntry?.defaultEffort;
    } else if (acpEffortSelectionSupported(meta?.engine)) {
      const models = acpEffortModels(meta?.engine, { antigravity: antigravityModels, qoder: qoderModels });
      ({ newOptions, defaultEffort, domainKnown } = resolveAcpEffortSelection(ompThinking, id, models));
    } else if (meta?.engine === 'pi') {
      // 运行时 `thinking.update`（带 model 归属）优先：它由引擎的
      // get_available_thinking_levels 归一，与当前模型严格同源。
      const rtOptions = ompThinking?.model === id && ompThinking.available.length ? ompThinking.available : undefined;
      const entry = piModels.find((m) => m.slug === id);
      if (rtOptions) {
        newOptions = [...rtOptions];
        defaultEffort = ompThinking?.current ?? rtOptions[rtOptions.length - 1];
        domainKnown = true;
      } else if (entry) {
        domainKnown = true;
        newOptions = [...entry.efforts];
        defaultEffort = entry.defaultEffort;
      }
    } else if (meta?.engine === 'kimi') {
      // 目录优先、config 别名表回落（与 resolveEffectiveEffort 同源）：目录里有、
      // config 未声明的模型也有档位面；目录缺该 id（用户自建别名）时才回落。
      const kEntry = uiModels?.catalog?.find((m) => m.model === id) ?? kimiModels.find((m) => m.alias === id);
      domainKnown = !!kEntry;
      newOptions = kEntry?.efforts ?? [];
      defaultEffort = kEntry?.defaultEffort;
    } else if (meta?.engine === 'claude') {
      newOptions = [...CLAUDE_EFFORTS];
      defaultEffort = 'max';
      domainKnown = true;
    } else {
      const entry = entryOf(id);
      newOptions = entry?.efforts ?? EFFORTS;
      defaultEffort = entry?.defaultEffort ?? cfgDefault ?? 'medium';
      domainKnown = true;
    }

    const cur = useChatStore.getState().efforts[sessionId];
    if (!domainKnown) {
      // 值域未知：保留现有 override 交给解析期兜底。
    } else if (newOptions.length < 2) {
      // 新模型不支持思考：清除显式 override，避免残留脏配置
      if (cur) {
        useChatStore.getState().setSessionEffort(sessionId, null);
      }
    } else if (cur && !newOptions.includes(cur)) {
      // 之前选过深度但新模型不支持该档：安全回落到新模型默认档或末档
      const next = defaultEffort && newOptions.includes(defaultEffort)
        ? defaultEffort
        : newOptions[newOptions.length - 1]!;
      useChatStore.getState().setSessionEffort(sessionId, next);
    }
  };

  const closeMenu = (): void => {
    if (expandedSlug) {
      setExpandedSlug(null);
    } else if (cardView !== 'dashboard') {
      setCardView('dashboard');
      setModelQuery('');
    } else {
      setOpen(false);
    }
  };

  const claudeSubagentOptions: string[] =
    subagentCapability(meta?.engine)?.usesStaticModelSlots
      ? [
          ...(uiModels?.available?.length
            ? CLAUDE_SUBAGENT_MODEL_SLUGS.filter((m) => uiModels.available.includes(m))
            : [...CLAUDE_SUBAGENT_MODEL_SLUGS]),
          ...(uiModels?.available?.includes('custom') ? ['custom'] : []),
        ]
      : available.filter((m) => m !== 'default');
  const subagentOptions = claudeSubagentOptions;

  /** 「模型 & 思考深度」二级列表的候选项：运行时 `available`（顺序与可见集真源）
   *  + 各引擎目录的短名 / provider 分组 / 行尾能力元数据。行渲染统一交给共享
   *  `ModelList`（本文件不再自己画模型行）。 */
  const modelChoices = (): ModelOption[] =>
    buildModelChoices({
      engine: meta?.engine,
      available,
      isOmp,
      isOpencode,
      isDsh,
      piCatalogEngine,
      codexCatalog: catalog,
      ompCatalog,
      opencodeCatalog: ocCatalog,
      dshCatalog,
      piModels,
      kimiCatalog: uiModels?.catalog,
      labelFor: (slug) => labelFor(slug),
    });

  return (
    <div className="relative flex min-w-0 max-w-[min(280px,44vw)]">
      {/* 复合触发胶囊 (Compound Trigger Pill) */}
      <button
        ref={btnRef}
        onClick={() => {
          if (!open) void maybeRefreshEngineConfigs();
          setOpen(!open);
        }}
        className="group flex h-8 w-full min-w-0 max-w-full cursor-pointer select-none items-center gap-2 overflow-hidden rounded-full px-3 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      >
        <Tip content={labelFor(activeId, true)} onlyOverflow>
          <span className="min-w-0 truncate font-medium text-ink">
            {labelFor(activeId, true)}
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

      {menuOpen && (
        <Dropdown onClose={closeMenu} overlayOnClose={() => setOpen(false)} align={align} leaving={leaving} anchor={portal ? btnRef.current : undefined}>
          <div className="relative w-[320px] overflow-visible text-ui">
            {/* opencode 浮动能力详情卡（鼠标悬停模型行时从侧边浮出，openchamber 同款硬指标呈现） */}
            {hoveredSlug && ocEntryOf(hoveredSlug) && (
              <OpenCodeDetailCard detail={ocEntryOf(hoveredSlug)!} align={align} />
            )}
            {/* 状态 A: 纯单体算力仪表盘 (Monolithic Dashboard View) */}
            {cardView === 'dashboard' && (
              <ModelPickerDashboard
                activeLabel={labelFor(activeId)}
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
                modelQuery={modelQuery}
                activeId={activeId}
                onBack={() => {
                  setCardView('dashboard');
                  setModelQuery('');
                }}
                onQueryChange={setModelQuery}
                onPick={(v) => {
                  pick(v);
                  setCardView('dashboard');
                  setModelQuery('');
                  setHoveredSlug(null);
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
                kimiModels={kimiModels}
                subagentRows={subagentRows}
                expandedSlug={expandedSlug}
                subagentOptions={subagentOptions}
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

            {(ompLoading || ocLoading) && (
              <div className="flex items-center gap-2 px-3 py-2 text-[11px] text-ink-faint">
                <BrandSpinner size={12} color="var(--accent)" />
                <span>{t('ocModelLoading')}</span>
              </div>
            )}
          </div>
        </Dropdown>
      )}
    </div>
  );
}

/** 思考深度 — codex 桌面版同款滑条交互：弹层里一列 4 档滑轨，
 *  拖动/点击档位即选，标题行实时显示当前档位名。sidechat 复用（align="left"）。
 *  opencode：档位 = 模型 reasoning variants 键名（none/high 等），无 variants
 *  的模型自动隐藏；未显式选择时不下发 variant（跟随 server 默认）。 */
export function EffortPicker({ sessionId, align = 'right' }: { sessionId: string; align?: 'left' | 'right' }): JSX.Element | null {
  const t = useT();
  const override = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefault = useChatStore((s) => s.codexDefaultEffort);
  const maybeRefreshEngineConfigs = useChatStore((s) => s.maybeRefreshEngineConfigs);
  const models = useChatStore((s) => s.ui[sessionId]?.models);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const catalog = useChatStore((s) => s.codexCatalog);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const qoderModels = useChatStore((s) => s.qoderModels);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const kimiModels = useChatStore((s) => s.kimiModels);
  // 只有真正在跑/等待操作时才提示生效说明；引擎启动/投递在途不弹。
  const effectBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving: effortLeaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  // 每次打开弹层重置：一次拖拽/会话内只弹一次生效说明（防滑块拖动连发）
  const effortNotified = useRef(false);
  useEffect(() => {
    if (open) effortNotified.current = false;
  }, [open]);
  // 弹层用 fixed 定位（与 RightDock 的 dropAt 同策略）——absolute 会被
  // DockReveal 的 overflow 裁剪链切掉，sidechat 面板里弹层右侧被吃。
  const popupStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const s: React.CSSProperties = { position: 'fixed', bottom: window.innerHeight - r.top + 4, width: 256 };
    if (align === 'left') s.left = r.left; else s.right = Math.max(8, window.innerWidth - r.right);
    return s;
  };
  // omp 分支覆盖模型清单、off/auto+thinking[] 档位与 ompCatalog 懒加载
  //（ModelPicker / EffortPicker 共用）。
  const isOmp = meta?.engine === 'omp';
  // omp 精细档来自模型目录 thinking[]，目录是懒加载的 → 此前只有设置页
  // 赛马面板会触发拉取，普通会话里 ompCatalog 恒为 null，档位退化成
  // off/auto 两档。挂载即拉（in-flight 去重 + 主进程缓存，代价低）。
  useEffect(() => {
    if (isOmp) void loadOmpCatalog();
  }, [isOmp, loadOmpCatalog]);
  const isKimi = meta?.engine === 'kimi';
  const isClaude = meta?.engine === 'claude';
  const needsDshCatalogForEffort = engineUsesDshCatalog(meta?.engine);
  // dsh：思考档值域 = session/modelCatalog 目录 reasoning.efforts；目录是懒加载的，
  // 启动预拉未完成的窗口期挂载即补拉（in-flight 去重 + 主进程按代次缓存）。
  useEffect(() => {
    if (needsDshCatalogForEffort) void loadDshCatalog();
  }, [needsDshCatalogForEffort, loadDshCatalog]);
  // claude：思考档 = /effort 斜杠命令；未显选时展示 max 并显式下发。
  // 注：isClaude 分支在下方实体解析后（需 activeModel/open 已就绪）统一处理。
  // 档位列表优先取 catalog 里当前模型声明的档位。
  // 引擎未运行时回退到持久化的 meta.modelId。
  const activeModel = models?.current || models?.available[0] || meta?.modelId;
  // 生效档解析走共享单一真源（src/renderer/src/effort.ts）——此处的显示值
  // 与 sendPromptTo 的下发值严格一致（所见即所得）；undefined = 无档位面
  // （控件隐藏/占位，不下发）。
  const resolved = resolveEffectiveEffort({
    engine: meta?.engine,
    override,
    activeModel: activeModel ?? '',
    kimiModels,
    kimiCatalog: models?.catalog,
    codexCatalog: catalog,
    codexDefaultEffort: cfgDefault,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels,
    qoderModels,
    ompThinking,
  });
  // kimi：值域来自 config.toml 声明（off + support_efforts，always_thinking
  // 模型（off）；无档位声明的模型隐控件。下发路径 = prompt 带
  // setSessionConfigOption(thinking)（kimi CLI 0.30 新增）。
  // 运行中切换思考深度 → 弹出生效说明（生效值未变或已在本次弹层内提示过则不重复弹）
  const notifyEffortIfBusy = (changed: boolean): void => {
    if (!changed || effortNotified.current) return;
    effortNotified.current = true;
    if (effectBusy) useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'effort');
  };
  const labelForEffort = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
  const makeEffortSelect = (list: readonly string[], currentVal: string) => (i: number): void => {
    const value = list[Math.max(0, Math.min(list.length - 1, i))]!;
    notifyEffortIfBusy(value !== currentVal);
    useChatStore.getState().setSessionEffort(sessionId, value);
  };

  if (isKimi) {
    if (!resolved) return null;
    const { value: kEffort, options: kEfforts, index: kIdx } = resolved;
    const kSelect = makeEffortSelect(kEfforts, kEffort);
    return (
      <div className="relative">
        <>
          <button
            ref={btnRef}
            onClick={() => {
              if (!open) void maybeRefreshEngineConfigs();
              setOpen(!open);
            }}
            className="flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            <span>{labelForEffort(kEffort)}</span>
          </button>
        </>
        {menuOpen && (
          <>
            <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div style={popupStyle()} className={`z-40 rounded-2xl border border-line bg-bg-input p-4 shadow-lg ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
              <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{labelForEffort(kEffort)}</span>
              </div>
              <EffortSlider index={kIdx} count={kEfforts.length} onSelect={kSelect} value={kEffort} />
              {kEfforts.length > 1 && (
                <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                  {kEfforts.map((e) => (
                    <span key={e}>{labelForEffort(e)}</span>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  }
  // omp：值域 = off/auto + 目录 thinking[] 精细档；非 reasoning 模型隐控件。
  if (isOmp) {
    // 目录未就绪（懒拉取中）且运行时未推送「当前模型」的 thinking 值域 →
    // BrandSpinner 占位，避免先展示 off/auto 假两档误导选择；运行时已推送时跳过
    // 等待。运行时值域按 model 归属判定 —— 切模型后引擎未回推时旧值域等同未就绪。
    const rtForActiveModel =
      !!ompThinking?.available.length &&
      (!ompThinking.model || !activeModel || ompThinking.model === activeModel);
    if (!ompCatalog && !rtForActiveModel) {
      return (
        <>
          <span className="flex items-center px-2 py-1 text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" />
          </span>
        </>
      );
    }
    if (!resolved) return null;
    const { value: ompEffort, options: ompEfforts, index: ompIdx } = resolved;
    const ompSelect = makeEffortSelect(ompEfforts, ompEffort);
    return (
      <div className="relative">
        <>
          <button
            ref={btnRef}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            <span>{labelForEffort(ompEffort)}</span>
          </button>
        </>
        {menuOpen && (
          <>
            <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div style={popupStyle()} className={`z-40 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
              <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{labelForEffort(ompEffort)}</span>
              </div>
              <EffortSlider index={ompIdx} count={ompEfforts.length} onSelect={ompSelect} value={ompEffort} />
              {ompEfforts.length > 1 && (
                <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                  {ompEfforts.map((e) => (
                    <span key={e}>{labelForEffort(e)}</span>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  }
  // claude：思考档 = /effort 斜杠命令的档位（回合间热切）；未显选时展示默认
  // max（sendPromptTo 以该档显式下发）。
  if (isClaude) {
    if (!resolved) return null;
    const { value: cEffort, options: CLAUDE_EFFORTS, index: cIdx } = resolved;
    const cSelect = makeEffortSelect(CLAUDE_EFFORTS, cEffort);
    return (
      <div className="relative">
        <>
          <button
            ref={btnRef}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            <span>{labelForEffort(cEffort)}</span>
          </button>
        </>
        {menuOpen && (
          <>
            <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div style={popupStyle()} className={`z-40 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
              <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{labelForEffort(cEffort)}</span>
              </div>
              <EffortSlider index={cIdx} count={CLAUDE_EFFORTS.length} onSelect={cSelect} value={cEffort} />
              {CLAUDE_EFFORTS.length > 1 && (
                <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                  {CLAUDE_EFFORTS.map((e) => (
                    <span key={e}>{labelForEffort(e)}</span>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  }
  // codex / opencode 统一壳：opencode 无 reasoning variants 的模型不渲染
  // 思考深度控件（resolved 为 undefined）。
  if (!resolved) return null;
  const { value: effort, options: efforts, index: idx, explicit } = resolved;
  // opencode 目录无默认档字段且未显选时，展示「跟随默认」而非具体档 —
  // 发送侧 explicit=false 不下发，避免把预览档强加给服务端。
  const showFollowDefault = !explicit;

  const select = makeEffortSelect(efforts, effort);

  return (
    <div className="relative">
      <>
        <button
          ref={btnRef}
          onClick={() => {
            // 同 ModelPicker：展开时后台刷新（TTL 节流；档位元数据同源于 catalog）。
            if (!open) void maybeRefreshEngineConfigs();
            setOpen(!open);
          }}
          className="flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
        >
          <span>{showFollowDefault ? t('effortFollowDefault') : labelForEffort(effort)}</span>
        </button>
      </>
      {menuOpen && (
        <>
          <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
          <div style={popupStyle()} className={`z-40 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
            <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{showFollowDefault ? t('effortFollowDefault') : labelForEffort(effort)}</span>
            </div>
            <EffortSlider index={idx} count={efforts.length} onSelect={select} value={effort} />
            {efforts.length > 1 && (
              <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                {efforts.map((e) => (
                  <span key={e}>{labelForEffort(e)}</span>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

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
  // 等宽右对齐触发钮（与旧 absolute right-0 bottom-9 同视觉；fixed 口径同 EffortPicker）。
  const popupStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4,
      right: Math.max(8, window.innerWidth - r.right),
    };
  };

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
      {open &&
        createPortal(
          <>
            <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
            <div style={popupStyle()} className="z-40 w-72 rounded-2xl border border-line bg-bg-input p-4 shadow-lg">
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
                    void compactSession().finally(() => setCompacting(false));
                  }}
                  disabled={compacting}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {compacting && <BrandSpinner size={12} color="#fff" />}
                  {compacting ? t('ctxOverflowCompacting') : t('compactStart')}
                </button>
              )}
            </div>
          </>,
          document.body,
        )}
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

/** Goal 状态行 —— 内嵌输入框顶部的一体行条（引擎真实 goal 状态，
 *  codex thread/goal/updated 推 objective/status/usage，无客户端伪造）。 */
export function GoalBar({ sessionId, onEdit }: { sessionId: string; onEdit: (initial: string) => void }): JSX.Element | null {
  const t = useT();
  const goal = useChatStore((s) => s.goals[sessionId]);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const isPlan = useChatStore((s) => s.ui[sessionId]?.modes.planMode === true);
  const controlGoal = useChatStore((s) => s.controlGoal);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // 暂停/继续的在途闩（与移动端 `GoalStatusPill.control` 的 `pendingAction` 同口径）：
  // `controlGoal` 不做乐观更新（goal 只由引擎 `goal.update` 事件喂），故首次点击到
  // 事件回推之间按钮仍显示旧态 —— 双击会发两次 `session.goalControl`。dsh 走斜杠命令
  // 面（`runSlashCommand('/goal pause')`，引擎可拒绝）→ 第二次失败经 store 的
  // announceSystem 落一条「⚠ Goal 操作失败」噪声（与压缩连点同型）。
  const [pendingAction, setPendingAction] = useState<GoalControlAction | null>(null);
  const runControl = (action: GoalControlAction): void => {
    if (pendingAction) return;
    setPendingAction(action);
    // controlGoal 内部已吞错（失败走 announceSystem），不会 reject → finally 必达。
    void controlGoal(action).finally(() => setPendingAction(null));
  };
  // 执行中（含投递在途）时删除确认弹窗给「同时停止当前回合」选项。
  const busy = useChatStore((s) => {
    const m = s.sessions.find((x) => x.id === sessionId);
    return m?.status === 'running' || m?.status === 'awaiting' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  const [, tick] = useState(0);

  // Local ticker so the elapsed display moves between engine pushes.
  useEffect(() => {
    if (!goal || goal.status !== 'active') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [goal]);

  // goal 清掉后回收台账条目（complete / clear 后 GoalBar 消失）。
  useEffect(() => {
    if (!goal) clearGoalClockLedger(sessionId);
  }, [sessionId, goal]);

  // codex 同款：plan 模式激活时隐藏 goal 状态（二者互斥）。
  if (!goal || isPlan) return null;

  const displaySeconds = advanceGoalBarClock(sessionId, goal);

  const paused = goal.status === 'paused';
  // 轮次进度（dsh / claude）：引擎侧自动续跑的**第几轮**。
  //   · dsh 有 maxGoalRounds → 主行「第 N 轮」、上限进 tip；
  //   · claude 来自 active_goal.iterations（通常无上限）→ 同样显示当前轮；
  //   · codex/kimi 无此字段 → null，展示退回 tokens 口径。
  // 任一字段在场即渲染（maxGoalRounds 单独在场时按 0 起算，保持旧数据兼容）。
  const goalRounds =
    goal.roundsStarted === undefined && goal.maxGoalRounds === undefined
      ? null
      : {
          started: goal.roundsStarted ?? 0,
          max: goal.maxGoalRounds,
          label: t('goalRoundCurrent', { n: goal.roundsStarted ?? 0 }),
        };
  // 仅 Claude 的 blocked 是「Stop hook 结构性失效」且其 resume 只改本地状态、
  // 不会真正重启引擎 —— 这种情况下 resume 按钮是误导，只保留 edit/delete。
  // 其它引擎的 blocked/usageLimited/budgetLimited 仍可能通过 resume 恢复
  // （如充值/重新登录后 relaunch），沿用原控制面。
  const claudeBlockedTerminal = engineGoalBlockedIsTerminal(meta?.engine) && goal.status === 'blocked';
  // 中途替换能力（与 Composer 底栏同口径：能力快照优先、未启动按引擎能力表兜底）。
  const goalLiveEdit = meta?.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta?.engine);
  const terminalGoal = claudeBlockedTerminal;
  const statusKey =
    goal.status === 'blocked'
      ? ('goalStatusBlocked' as const)
      : goal.status === 'usageLimited'
        ? ('goalStatusUsageLimited' as const)
        : goal.status === 'budgetLimited'
          ? ('goalStatusBudgetLimited' as const)
          : null;
  const statusLabel =
    goal.status === 'active'
      ? t('goalRunning')
      : goal.status === 'paused'
        ? `${t('goal')} · ${t('goalPause')}`
        : statusKey
          ? `${t('goal')} · ${t(statusKey)}`
          : `${t('goal')} · ${goal.status}`;

  // 计数 tip：有轮次上限（dsh）时走轮次口径；无上限（claude 的 active_goal.iterations）
  // 时主行已显示「第 N 轮」，tip 留给 token/预算 —— 否则 claude 的 tokensUsed 在整个
  // GoalBar 里没有任何出口（旧实现挂 token tip，接轮次后不能把它挤掉）。
  const goalTokenTip = `${t('goalTokensTitle', { n: fmtTokens(goal.tokensUsed) })}${goal.tokenBudget ? t('goalTokensBudget', { n: fmtTokens(goal.tokenBudget) }) : ''}`;

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 行条网格五槽（契约 542）：Goal 无手动隐藏，但隐藏槽 32px **仍然保留**，
          使本行右缘与其它行条贯通（旧实现用 px-3，右缘比同类向外凸出 20px）。 */}
      <RailHeaderRow
        icon={
          /* 计数 tip 按引擎口径：dsh 只给轮次（不给 token 计量），其余引擎给 tokens/预算。
              两者互斥——dsh 的 tokensUsed 恒 0，挂 token tip 会显示「已用 0 tokens」。 */
          <Tip
            content={goalRounds && goalRounds.max !== undefined ? t('goalRoundTip', { n: goalRounds.started, m: goalRounds.max }) : goalTokenTip}
            side="bottom"
          >
            <span className="inline-flex">
              <Target size={13} strokeWidth={2} />
            </span>
          </Tip>
        }
        iconTone={goal.status === 'active' ? 'text-accent' : 'text-ink-faint'}
        title={statusLabel}
        badge={
          /* 轮次进度（dsh）：续跑轮次是它的唯一进度语义，直接进主行。 */
          goalRounds ? (
            <span className="shrink-0 font-sans text-[11px] leading-[19px] tabular-nums text-ink-soft">
              {goalRounds.label}
            </span>
          ) : undefined
        }
        summary={
          <Tip content={cleanGoalObjective(goal.objective)} side="bottom">
            <span className="min-w-0 flex-1 truncate leading-[19px]">{cleanGoalObjective(goal.objective)}</span>
          </Tip>
        }
        actions={
          /* 动作簇在指标列**左侧**：Goal 计时器因此恒落 R-56，与后台任务的耗时同一条垂线
              （上一版把动作放尾标槽，把计时器推到 R-84~R-108，实测与 BackgroundRail 错开 28~52px）。 */
          <>
            {!terminalGoal &&
              (paused ? (
                <IconBtn title={t('goalResume')} disabled={pendingAction !== null} onClick={() => runControl('resume')}>
                  {pendingAction === 'resume' ? <BrandSpinner size={11} /> : <Play size={11} />}
                </IconBtn>
              ) : (
                <IconBtn title={t('goalPause')} disabled={pendingAction !== null} onClick={() => runControl('pause')}>
                  {pendingAction === 'pause' ? <BrandSpinner size={11} /> : <Pause size={11} />}
                </IconBtn>
              ))}
            {(!busy || goalLiveEdit) && (
              <IconBtn title={t('goalEdit')} onClick={() => onEdit(cleanGoalObjective(goal.objective))}>
                <Pencil size={11} />
              </IconBtn>
            )}
            <IconBtn title={t('goalDelete')} onClick={() => setDeleteOpen(true)}>
              <Trash2 size={11} />
            </IconBtn>
          </>
        }
        metrics={<span className="min-w-[4.2rem] text-right text-[11px] text-ink-faint">{fmtElapsedClock(displaySeconds * 1000)}</span>}
        trail="none"
      />
      {/* 引擎自报的「上次评估未通过」原因（claude active_goal.last_reason）：
          只在 active 时存在，属于「还在推进」的状态说明，不是 blocked 终态。
          单行截断 + Tip 看全文，避免长原因把输入区顶高。 */}
      {goal.lastReason && (
        <RailHint className="flex items-center gap-1 pb-1.5 text-[11px] leading-[16px] text-ink-faint">
          <CircleAlert size={11} className="shrink-0" />
          <span className="shrink-0">{t('goalLastReasonLabel')}</span>
          <Tip content={goal.lastReason} side="bottom" onlyOverflow delay={500}>
            <span className="min-w-0 flex-1 truncate">{goal.lastReason}</span>
          </Tip>
        </RailHint>
      )}
      <GoalDeleteDialog
        open={deleteOpen}
        sessionId={sessionId}
        objective={cleanGoalObjective(goal.objective)}
        busy={busy}
        onClose={() => setDeleteOpen(false)}
      />
    </div>
  );
}

// ----------------------------------------------------------- add (+) menu

/** 控件条的 + 菜单（codex 同款）：选择文件 / 放大输入框 / 浏览器控制 / 电脑控制。
 *  当控件条因右侧面板挤压变窄时，按梯队承接底栏退避的模式开关（Goal/Swarm/Race/Plan/Permission），
 *  并在内部存在活跃模式时点亮金色微标，彻底释放右侧空间以保全模型与思考深度。 */
export function AddMenu({
  sessionId,
  disabled = false,
  hideGoal = false,
  hideRace = false,
  hideSwarm = false,
  swarmCapable = false,
  hidePermission = false,
  hidePlan = false,
  isPlan = false,
  onTogglePlan,
  planSupported = true,
  goalMode = false,
  goalActive = false,
  goalCapable = true,
  onToggleGoal,
  className,
  expanded = false,
  onExpand,
  onPickFiles,
  onToolBlocked,
}: {
  sessionId: string;
  disabled?: boolean;
  hideGoal?: boolean;
  hideRace?: boolean;
  hideSwarm?: boolean;
  swarmCapable?: boolean;
  hidePermission?: boolean;
  hidePlan?: boolean;
  isPlan?: boolean;
  onTogglePlan?: () => void;
  planSupported?: boolean;
  goalMode?: boolean;
  goalActive?: boolean;
  goalCapable?: boolean;
  onToggleGoal?: () => void;
  className?: string;
  expanded?: boolean;
  onExpand: () => void;
  onPickFiles: () => void;
  onToolBlocked: (support: Exclude<McpToolSupport, 'supported'>) => void;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const browserUse = useChatStore((s) => s.settings?.browserUse.enabled ?? false);
  const computerUse = useChatStore((s) => s.settings?.computerUse ?? false);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  // browser/computer 的引擎支持矩阵（每会话 MCP 注入面，MCP_TOOL_SUPPORT）：
  // kimi 走唯一的 KAP 通道（无注入面）；meta 瞬态缺失不置灰。
  const toolSupport: McpToolSupport = !meta ? 'supported' : MCP_TOOL_SUPPORT[meta.engine];
  // 无注入面：置灰 + 悬浮完整说明（给替代引擎清单）。
  const blocked = toolSupport !== 'supported';
  const blockedHint = !blocked
    ? undefined
    : t('mcpToolUnsupportedHint', { engine: ENGINE_LABELS[meta!.engine] });

  // 打开受管浏览器/桌面面板：引擎无注入面 → 瞬态提示（点击有说明，悬浮另有
  // tooltip）；开关未开 → 跳设置页引导开启（项目无全局 toast，用设置跳转代替
  // 提示）；已开 → ensure 懒启动（幂等）+ dock 切到对应 tab。
  const openControl = (kind: 'browser' | 'computer'): void => {
    if (disabled) return;
    setOpen(false);
    if (toolSupport !== 'supported') {
      onToolBlocked(toolSupport);
      return;
    }
    const enabled = kind === 'browser' ? browserUse : computerUse;
    if (!enabled) {
      useChatStore.getState().openSettings();
      return;
    }
    useChatStore.getState().setRightPanel(sessionId, { activeTab: kind, open: true });
    void (kind === 'browser' ? window.cyberslots.browserEnsure() : window.cyberslots.computerEnsure()).catch(() => undefined);
  };

  // --- 折叠收纳项的状态与交互 ---
  // 1. Swarm（仅 kimi KAP 原生面有此项：其余引擎不渲染，委派交由模型自主。
  //    能力经 swarmCapable prop 从 Composer 传入）
  const swarmOn = useChatStore((s) => !!s.ui[sessionId]?.swarm);
  const toggleSwarm = (): void => {
    void useChatStore.getState().setSwarm(sessionId, !swarmOn);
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

  // 活跃状态与各收纳项显隐：严格按「hideX && xCapable」合取，杜绝不支持某能力的引擎在 + 菜单留下孤立空分割线
  const collapsed = resolveAddMenuCollapsedState({
    hidePlan,
    planEngineSupported: meta ? planModeEngineSupported(meta.engine) : false,
    isPlan,
    hidePermission,
    permVisible: perm.visible,
    permActive: perm.current === 'yolo',
    hideSwarm,
    swarmCapable,
    swarmOn,
    hideRace,
    raceActive: unfinishedRaces.length > 0,
    hideGoal,
    goalCapable,
    goalOn,
  });
  return (
    <div className={`relative ${className ?? ''}`}>
      <Tip content={t('addMenu')}>
        <button
          onClick={() => setOpen(!open)}
          disabled={disabled}
          className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition ${disabled ? 'cursor-not-allowed text-ink-faint opacity-50' : open ? 'bg-bg-hover text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
        >
          <Plus size={14} />
          {collapsed.hasActiveCollapsed && (
            <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-accent pointer-events-none" />
          )}
        </button>
      </Tip>
      {menuOpen && !disabled && (
        <Dropdown onClose={() => setOpen(false)} leaving={leaving}>
          <AddMenuItems
            expanded={expanded}
            blockedHint={blockedHint}
            toolSupport={toolSupport}
            collapsed={collapsed}
            planSupported={planSupported}
            isPlan={isPlan}
            permCurrent={perm.current}
            permCycle={perm.cycle}
            swarmOn={swarmOn}
            raceRunning={raceRunning}
            unfinishedRacesCount={unfinishedRaces.length}
            goalOn={goalOn}
            onClose={() => setOpen(false)}
            onPickFiles={onPickFiles}
            onExpand={onExpand}
            onOpenControl={openControl}
            onTogglePlan={onTogglePlan}
            onToggleSwarm={toggleSwarm}
            onHandleRace={handleRace}
            onToggleGoal={onToggleGoal}
          />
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
  useEscClose(true, onClose);
  // fixed 模式：按锚点按钮 rect 对齐（bottom-9 同款 36px 上移 + 4px 间隙 → bottom = r.top - 4）。
  const anchorStyle = (): React.CSSProperties => {
    const r = anchor?.getBoundingClientRect();
    if (!r) return {};
    const s: React.CSSProperties = { position: 'fixed', bottom: window.innerHeight - r.top + 4 };
    if (align === 'left') s.left = r.left;
    else s.right = Math.max(8, window.innerWidth - r.right);
    return s;
  };
  const body = (
    <>
      {overlay && (
        <div className={`fixed inset-0 z-30 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={overlayOnClose ?? onClose} />
      )}
      <div
        style={anchor ? anchorStyle() : undefined}
        className={`z-40 min-w-40 rounded-[18px] border border-line/70 bg-bg-input py-1 shadow-xl ${leaving ? 'pop-out pointer-events-none' : 'pop-in'} ${anchor ? '' : `absolute bottom-9 ${align === 'left' ? 'left-0' : 'right-0'}`}`}
      >
        {children}
      </div>
    </>
  );
  return anchor ? createPortal(body, document.body) : body;
}
