/**
 * Composer — floating rounded input card. Control strip layout
 * (engine → mode → permissions → swarm/goal | model → effort → context
 * ring → expand → send), drag-and-drop attachments (images pinned above
 * the textarea, files as inline chips), Shift+Tab mode cycling, a goal
 * status line, and click-to-compact context ring.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ColumnOverlay from './ColumnOverlay';
import { HeightMorph } from './HeightMorph';
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  CornerDownRight,
  CircleAlert,
  ClipboardList,
  Cpu,
  Flame,
  Globe,
  GripVertical,
  Hand,
  Image as ImageIcon,
  Maximize2,
  Monitor,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  ShieldCheck,
  Square,
  Target,
  Trash2,
  Users,
  X,
  Zap,
} from 'lucide-react';

import type { FsNode, SlashItem } from '@shared/ipc';
import type { ChatSelection, CodexCatalogModel, EngineId, GoalControlAction, McpToolSupport, OmpModelEntry, OpencodeModelEntry, PermissionMode, SubagentRole, TowerBranchList } from '@shared/types';
import { MCP_TOOL_SUPPORT, OMP_RUNTIME_PROVIDERS, planModeEngineSupported, planModeSupported } from '@shared/types';
import { engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { CLAUDE_SUBAGENT_MODEL_SLUGS, isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { dshPresetLabel } from '@shared/dshPresets';
import { cleanGoalObjective } from '@shared/goal';
import { fmtCtxWindow, fmtElapsedClock, fmtTokens } from '@shared/format';
import { advanceGoalClock, type GoalClock } from '@shared/goalDuration';
import { useChatStore, type DraftAttachment, type QueuedMessage } from '../store/chatStore';
import { requestFilePreviewWithFeedback } from '../linkActions';
import { useRaceStore } from '../store/raceStore';
import { useT, useLang, type MsgKey, raceStageKey, subagentInheritLabel } from '../i18n';
import { registerComposerHandler } from '../shortcuts';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { BrandSpinner } from './brand';
import { showToast } from '../store/toastStore';
import TowerGlyph from './TowerGlyph';
import { Select } from './Select';
import { Tip } from './Tip';
import { IMAGE_RE, ImageThumb, Lightbox, draftLightboxSlots } from './attachments';
import SelectionViewerModal from './SelectionViewerModal';
import EngineSwitchOverDialog from './EngineSwitchOverDialog';
import { escapeAttr, splitChipMarkers, type ChipDraftSnapshot } from '../chipMarkers';
import { copyRich, copyText } from '../lib/clipboard';
import { RaceHorse } from './RaceHorse';
import RaceStatusPill, { activeComposerRace, racesForComposer } from './race/RaceStatusPill';
import ChipInput, { type ChipInputHandle } from './ChipInput';
import SlashMenu from './SlashMenu';
import AtFileMenu from './AtFileMenu';
import { isAnnotationSelection, isRaceArtifactSelection, isTerminalSelection, selectionLineCount, selectionRangeLabel } from '../selections';
import { CLAUDE_EFFORTS, EFFORTS, OMP_BASE_EFFORTS, resolveEffectiveEffort } from '../effort';
import { activeFirstRoots } from '../workspaceContext';
import { OMP_PROVIDER_LABELS, modelDisplayLabel } from './race/modelCatalogs';
import { TREE_NODE_MIME } from './workspace/FileTree';
import PlanWidget from './PlanWidget';
import { resolveVisiblePlan } from '@shared/planVisibility';
import ChangesBar from './ChangesBar';
import ShadowGitRail from './ShadowGitRail';
import ContextOverflowRail, { useContextOverflowRailState } from './ContextOverflowRail';
import WorktreeMergeBar, { useWorktreeMergeBarState } from './WorktreeMergeBar';
import CronRail, { useCronRailState } from './CronRail';
import TowerRail, { useTowerRailState } from './TowerRail';
import { WorkflowRail, useWorkflowRailState } from './WorkflowRail';
import { BackgroundRail, useBackgroundRailData } from './BackgroundRail';
import { resolveVisibleChanges } from '@shared/changesVisibility';
import { useChangedFiles } from './workspace/WorkspacePanel';

/** zustand selector 稳定引用（避免 `?? []` 每次新建导致多余重渲染）。 */
const NO_SELECTIONS: ChatSelection[] = [];

/** 批注/录制引用携带的附件路径：录制引用是**多图**（attachmentPaths，逐步裁图），
 *  普通批注引用仍是单张 attachmentPath —— 只取单张会丢 N-1 张并留下孤儿文件。 */
function annotationAttachmentPaths(sels: ChatSelection[]): string[] {
  const out: string[] = [];
  for (const s of sels) {
    if (!isAnnotationSelection(s)) continue;
    if (s.attachmentPaths?.length) out.push(...s.attachmentPaths);
    else if (s.attachmentPath) out.push(s.attachmentPath);
  }
  return out;
}

const PERM_LABEL_KEYS: Record<PermissionMode, MsgKey> = {
  default: 'permManual',
  auto: 'permAuto',
  yolo: 'permYolo',
};

/** 权限下拉项副标题（codex 同款两行布局）— 一句话说清审批/沙箱差异。 */
const PERM_DESC_KEYS: Record<PermissionMode, MsgKey> = {
  default: 'permManualDesc',
  auto: 'permAutoDesc',
  yolo: 'permYoloDesc',
};

/** 权限档位图标 — 举手拦截 → 沙箱内放行 → 火焰狂奔（与 ShieldCheck 拉开轮廓差异）。 */
const PERM_ICONS: Record<PermissionMode, typeof Hand> = {
  default: Hand,
  auto: ShieldCheck,
  yolo: Flame,
};

/** 下拉列表里的图标着色（询问=蓝 安全=绿 危险=橙）——仅限列表，
 *  输入框触发按钮上的选中图标保持中性灰，避免控件条里过于抢眼。 */
const PERM_ICON_TINTS: Record<PermissionMode, string> = {
  default: 'text-info',
  auto: 'text-ok',
  yolo: 'text-warn',
};

const EFFORT_LABEL_KEYS: Record<string, MsgKey> = {
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXhigh',
  max: 'effortMax',
  off: 'effortOff',
  auto: 'effortAuto',
};

/** omp-rpc 的思考值域＝off/auto + 模型目录 thinking[] 精细档（动态扩展）。 */

/** oh-my-pi 魔法关键词（独立小写词触发，代码块/路径内不算 — 这里只做宽松提示）。 */
const MAGIC_KEYWORD_RE = /(^|\s)(ultrathink|orchestrate|workflowz)(\s|$)/;

type Attachment = DraftAttachment;

/** 从文本中移除已知附件路径对应的 `name(path)` 序列化标记。
 *  回退/队列回填的消息文本可能包含旧格式的嵌入式芯片文本——
 *  现在芯片走独立 DOM 通道，需剥离文本中的冗余副本避免双重显示。 */
function stripChipRefs(text: string, paths: string[]): string {
  let out = text;
  for (const p of paths) {
    if (IMAGE_RE.test(p)) continue;
    const name = p.split(/[\\/]/).pop() ?? p;
    // 精确匹配 `name(path)` 后跟可选空格（serialize 在 chip 后追加 nbsp→空格）。
    const marker = `${name}(${p})`;
    let idx = out.indexOf(marker);
    while (idx >= 0) {
      let end = idx + marker.length;
      if (end < out.length && (out[end] === ' ' || out[end] === '\u00A0')) end++;
      out = out.slice(0, idx) + out.slice(end);
      idx = out.indexOf(marker);
    }
  }
  return out;
}

/** 底栏模式开关的平滑收放包装容器（水平宽度/透明度/缩放协同平滑过渡，右外边距抵消父级 gap）。
 *  ⚠ 收放靠 overflow-hidden + scale 实现：容器会裁剪后代浮层，且 transform 会把后代的
 *  position:fixed 降级为「相对本容器」定位。故子项内的弹层（权限档位菜单 / 赛马菜单 /
 *  上下文面板）必须 createPortal 出容器、再按触发钮 rect 做 fixed 定位 —— 就地渲染会被
 *  整块裁掉，表现为「点了没反应、菜单弹不出来」。 */
function AnimatedBarItem({
  visible,
  children,
}: {
  visible: boolean;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div
      className={`flex shrink-0 items-center overflow-hidden transition-all duration-200 ease-out ${
        visible
          ? 'max-w-[120px] opacity-100 scale-100'
          : 'pointer-events-none max-w-0 opacity-0 scale-90 -mr-1.5'
      }`}
      style={{
        transitionTimingFunction: 'cubic-bezier(0.32, 0.72, 0, 1)',
      }}
    >
      {children}
    </div>
  );
}

export default function Composer({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  // 已归档会话是只读查看态：输入/发送/回退全部冻结，仅允许阅读与复制。
  const archived = !!meta?.archived;
  // 初值取会话草稿 — 切会话时 ChatView 按 key 整树重建，本地 state 会丢；
  // 未发送文本 + 图片附件靠 store 按会话保留（卸载时写回，见下方 effect）。
  const [text, setText] = useState(() => useChatStore.getState().drafts[sessionId] ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>(
    () => useChatStore.getState().draftAttachments?.[sessionId] ?? [],
  );
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (archived) setExpanded(false);
  }, [archived]);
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
  const draftSnapshotRef = useRef<ChipDraftSnapshot | null>(null);
  const restoredDraft = useRef(false);
  const restoringDraft = useRef(false);
  const knownSelIds = useRef<Set<string>>(new Set());
  // 「放大输入框」打开瞬间从 ChipInput 取到的原光标（排除胶囊文本的纯文本
  // 偏移；null = 无可用落点）。只在 onExpand 写入、由 ExpandDialog 挂载时消费，
  // 不参与渲染，故用 ref 而非 state（不额外触发重渲染）。
  const expandCaretRef = useRef<number | null>(null);
  // 「+ 选择文件」的隐藏系统文件选择器。
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 控件条响应式收缩：右侧面板挤压变窄时，核心认知资产（模型名/发送按钮）死守到底。
  // 左侧低频开关按独立优先级一个一个精确识别收起进 + 菜单（收起/展开带 200ms 平滑动效）：
  //   1. Goal: cardWidth < 530px
  //   2. Race: cardWidth < 490px
  //   3. Swarm: cardWidth < 450px
  //   4. Permission: cardWidth < 410px
  //   5. Plan: cardWidth < 370px
  // 极度狭窄时，右侧次级资产依次退避：
  //   6. ContextRing: cardWidth < 330px
  //   7. Effort: cardWidth < 280px
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardWidth, setCardWidth] = useState(800);
  const hideGoal = cardWidth < 530;
  const hideRace = cardWidth < 490;
  const hideSwarm = cardWidth < 450;
  // 塔开关排在 Swarm 之后、赛马之前（同为「多 Agent 编排」类），窄屏先让塔退场。
  const hideTower = cardWidth < 470;
  const hidePermission = cardWidth < 410;
  const hidePlan = cardWidth < 370;
  const hideContextRing = cardWidth < 330;
  const hideEffort = cardWidth < 280;
  const ui = useChatStore((s) => s.ui[sessionId]);
  const goalActive = useChatStore((s) => !!s.goals[sessionId]);
  // 🎯 Goal 能力判定（底栏控件与回退回填共用单一真源）：看会话能力快照
  //（主进程侧 adapter 可选方法推送；kimi 只有 KAP 通道有 goal，ACP 降级会话
  //  没有）；未启动过时按 codex 兜底。
  // 注：goal 面 native 集实为六家含 antigravity（engineCapabilities.ts），此处改判
  // = 未启动会话提前显示 goal 入口的行为变更，产品裁决前冻结现状（只登记不改判）。
  const goalCapable = meta?.capabilities?.goal ?? meta?.engine === 'codex';
  // 中途替换能力（codex 线程级元数据与回合正交）：busy 时 goal 提交直发替换
  // 原 goal 继续任务，不入 FIFO 队列；不支持的引擎 busy 提交仍排队、GoalBar
  //  编辑按钮 busy 时隐藏。未启动过时按引擎能力表兜底（goalLiveEdit native 仅 codex）。
  const goalLiveEdit = meta?.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta?.engine);
  const sendKey = useChatStore((s) => s.settings?.sendKey ?? 'enter');
  const sendPrompt = useChatStore((s) => s.sendPrompt);
  const selections = useChatStore((s) => s.selections[sessionId] ?? NO_SELECTIONS);
  const removeSelection = useChatStore((s) => s.removeSelection);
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
  // 引擎（如 omp-rpc）也会满足后台任务条件——按钮不得谎报「注入当前回合」，那些引擎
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
  // false = 引擎根本没有 Plan 轴（如 omp-rpc，PLAN_MODE_SUPPORT=false）→ Plan 入口
  // **整条隐藏**（不是置灰）。dsh 恒 true（其 preset 差异仍由上面的 planSupported
  // 细化，minimal 下按钮仍出现且置灰，行为不变）。
  const planEngineSupported = meta ? planModeEngineSupported(meta.engine) : false;
  const isPlan = planSupported && ui?.modes.planMode === true;
  const usage = ui?.usage;
  const ctxFull = !!usage && usage.size > 0 && usage.used / usage.size >= 1;

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const updateWidth = (): void => setCardWidth(el.clientWidth);
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 回退后把被移除的提问回填输入框（nonce 驱动，消费即清）。
  // 回填用 msg.text 里的 `name(path)` 标记原位解析（与气泡渲染同一套
  // splitChipMarkers），不能 strip 后把文件胶囊插到当前光标/末尾 ——
  // 那会把「胶囊在正文前」的消息还原成「正文在前、胶囊在后」。
  const undoDraft = useChatStore((s) => s.composerDrafts[sessionId]);
  useEffect(() => {
    if (!undoDraft) return;
    // 归档态不回填：undo 事务入口已禁止，这里仅消费掉竞态窗口的残留信号。
    if (archived) {
      useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
      return;
    }
    restoredDraft.current = true; // 回退回填优先，普通草稿不得覆盖它。
    restoreMessage(undoDraft.text, undoDraft.attachments, undoDraft.selections);
    // goal 提问回退后仍以 goal 重发（= goal 编辑语义，与队列项编辑路径同口径）。
    // 能力守卫：引擎不支持 goal 时置 goalMode 会让用户困在无出口的目标模式
    //（目标开关按 showGoal 隐藏），退化为普通消息回填。
    if (undoDraft.goal && goalCapable) setGoalMode(true);
    chipRef.current?.focus();
    useChatStore.setState((s) => ({ composerDrafts: { ...s.composerDrafts, [sessionId]: undefined } }));
  }, [undoDraft, sessionId, archived, goalCapable]);

  // 快捷键体系（shortcuts.ts）：注册输入框聚焦/插字能力；切会话挂载即自动聚焦
  //（ChatView 按 key 整树重建 → 每次切会话聚焦一次），读消息用 Esc 乒乓切焦点。
  useEffect(() => {
    if (!archived) chipRef.current?.focus();
    return registerComposerHandler({
      focus: () => chipRef.current?.focus(),
      insertText: (s) => chipRef.current?.insertTextAtCaret(s),
    });
  }, [sessionId, archived]);

  // 普通草稿只有一个恢复入口：有序快照优先，旧附件清单仅作兼容。
  useEffect(() => {
    if (restoredDraft.current || archived) return;
    restoredDraft.current = true;
    const state = useChatStore.getState();
    const snapshot = state.draftSegments[sessionId];
    if (snapshot && snapshot.text === (state.drafts[sessionId] ?? '')) {
      const ids = new Set((state.selections[sessionId] ?? []).map((s) => s.id));
      const parts = snapshot.segments.filter((s) => (s.type !== 'sel' && s.type !== 'ann') || ids.has(s.id));
      knownSelIds.current = new Set(parts.flatMap((s) => s.type === 'sel' || s.type === 'ann' ? [s.id] : []));
      // 快照之外的新选区由后续选区 effect 补入，恢复期间不得按 DOM 剪掉它们。
      restoringDraft.current = true;
      try { chipRef.current?.setSegments(parts, true); }
      finally { restoringDraft.current = false; }
    } else {
      for (const f of state.draftAttachments[sessionId] ?? []) {
        if (!f.isImage) chipRef.current?.insertFileChip(f.name, f.path, f.dir, true);
      }
      draftSnapshotRef.current = chipRef.current?.getDraftSnapshot() ?? null;
    }
  }, [sessionId, archived]);

  // 卸载时把未发送内容存为会话草稿（纯内存，重启不保留）。
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  /** DOM 已在卸载 layout 阶段 detach，只能使用输入期间同步缓存的快照。 */
  const flushDraft = (): void => {
    if (!useChatStore.getState().sessions.some((m) => m.id === sessionId)) return;
    const snapshot = restoredDraft.current ? draftSnapshotRef.current : null;
    const plain = snapshot?.text ?? textRef.current;
    const files = snapshot?.segments.flatMap((s) => s.type === 'file'
      ? [{ name: s.name, path: s.path, dir: s.dir, isImage: false }] : []);
    useChatStore.setState((s) => ({
      drafts: { ...s.drafts, [sessionId]: plain },
      draftAttachments: { ...s.draftAttachments, [sessionId]: files
        ? [...attachmentsRef.current.filter((a) => a.isImage), ...files] : attachmentsRef.current },
      draftSegments: snapshot
        ? { ...s.draftSegments, [sessionId]: snapshot.segments.length ? snapshot : undefined }
        : s.draftSegments,
    }));
  };
  useEffect(() => () => flushDraft(), [sessionId]);

  const send = (opts?: { force?: boolean }): void => {
    if (archived) return;
    // text state 不含胶囊文本（chip 走 attachments 独立通道）；发送时取
    // DOM 的完整序列化（含 `name(path)`），供 UserBubble 解析回行内 chip。
    const fullText = chipRef.current?.getSerializedText()?.trim() ?? text.trim();
    if (!fullText && attachments.length === 0 && selections.length === 0) return;
    // Goal 模式：发送 = 把输入作为 objective 提交（codex thread/goal/set），
    // 与 codex `/goal <objective>` 的提交语义一致，不产出普通对话回合。
    // 附件（图片/文件）随 objective 一起上送 —— 主进程侧转写或路径附注
    // （goal API 无附件载体）；此前静默丢弃，图片发不出去。
    if (goalMode) {
      if (!fullText) return;
      const annPaths = annotationAttachmentPaths(selections);
      const paths = attachments.length || annPaths.length ? [...attachments.map((a) => a.path), ...annPaths] : undefined;
      setText('');
      for (const a of attachments) if (a.preview) URL.revokeObjectURL(a.preview);
      setAttachments([]);
      setGoalMode(false);
      chipRef.current?.setPlainText('');
      // busy/投递/回退期间 goal 提交入 FIFO 队列 —— 否则主进程虽然会
      // 串行等待空闲，但可能抢在已排队普通消息之前动笔（按钮此时显示的就是
      // 「加入等待队列」图标，行为必须与图标一致）。例外：具备中途替换能力
      // 的引擎（goalLiveEdit，codex）且非回退事务时直发 —— 「替换原 goal
      // 继续任务」而非排队等新 goal；回退事务在重置引擎绑定，直发会撞车，
      // 一律入队。
      if (inFlight && (undoing || !goalLiveEdit)) {
        useChatStore.getState().enqueueTo(sessionId, fullText, paths, undefined, { goal: true });
      } else {
        void useChatStore.getState().setGoal(fullText, paths);
      }
      chipRef.current?.focus();
      return;
    }
    // 上下文 100%：先弹确认弹窗要求压缩，避免静默丢失早期内容。
    // busy 也弹——运行中发送会入队，压缩按钮禁用，但至少让用户知道这条
    // 消息带着超窗上下文排队（回合结束后照常补发）。
    if (ctxFull && !opts?.force) {
      setCtxFullOpen(true);
      return;
    }
    const annPaths = annotationAttachmentPaths(selections);
    const paths = attachments.length || annPaths.length ? [...attachments.map((a) => a.path), ...annPaths] : undefined;
    const sels = selections.length ? selections : undefined;
    setText('');
    for (const a of attachments) if (a.preview) URL.revokeObjectURL(a.preview);
    setAttachments([]);
    if (sels) useChatStore.getState().clearSelections(sessionId);
    // 清空行内胶囊（文件 + 选区），避免发送后胶囊残留在输入框里。
    chipRef.current?.setPlainText('');
    // 在途注入：见 `injectable` 判据（等待后台任务/塔模式 → 立即注入当前回合）。
    // 引擎拒绝注入时 steerLive 内部自动降级入队（附件与选区一并带走）。
    if (injectable) {
      void useChatStore
        .getState()
        .steerLive(sessionId, fullText, paths, sels)
        .then((r) => {
          if (r === 'steered') showToast({ message: t('injectedIntoRunningTurn') });
        })
        .catch(() => undefined);
    } else if (inFlight) {
      // 忙碌/投递在途时入队，回合结束（或投递完成开跑）后自动依次发送
      useChatStore.getState().enqueue(fullText, paths, sels);
    } else {
      void sendPrompt(fullText, paths, sels);
    }
    chipRef.current?.focus();
  };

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

  // Ctrl+Tab / Shift+Tab 全局切 Agent/Plan — 必须挂在 window 上：焦点不在
  // 输入框时浏览器默认的 Tab 导航会把焦点跳到其它按钮（黄色 focus 框）。
  useEffect(() => {
    const togglePlanMode = (): void => {
      const meta = useChatStore.getState().sessions.find((m) => m.id === sessionId);
      if (meta?.archived || (meta && !planModeSupported(meta.engine, meta.agentPreset))) return;
      const next = !(useChatStore.getState().ui[sessionId]?.modes.planMode === true);
      if (next) setGoalMode(false); // 进入 Plan → 退出目标模式
      void useChatStore.getState().setPlanMode(next);
    };
    const onGlobalKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return;
      const ctrlTab = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      const shiftTab = e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
      if (!ctrlTab && !shiftTab) return;
      e.preventDefault();
      togglePlanMode();
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [sessionId]);

  // Ctrl+M / Ctrl+Shift+M 循环模型、Ctrl+E / Ctrl+Shift+E 循环思考深度 —
  // 全局 window 级（焦点不在输入框也生效）；无可用列表 / 无思考档位面时
  // 静默无动作，不打扰。
  useEffect(() => {
    const cycleModel = (dir: 1 | -1): void => {
      const s = useChatStore.getState();
      const meta = s.sessions.find((m) => m.id === sessionId);
      if (!meta || meta.archived) return;
      const uiModels = s.ui[sessionId]?.models;
      const current = uiModels?.current || meta.modelId || '';
      // 与 ModelPicker 的 available 兜底解析保持一致（codex catalog / omp-rpc slugs / opencode slugs / current）。
      const catalogSlugs = s.codexCatalog.map((c) => c.slug);
      const ompSlugs = meta.engine === 'omp-rpc' ? (s.ompCatalog?.models ?? []).map((m) => m.slug) : [];
      const ocSlugs = meta.engine === 'opencode' ? (s.opencodeCatalog?.models ?? []).map((m) => m.slug) : [];
      const rawAvailable = uiModels?.available.length
        ? uiModels.available
        : meta.engine === 'codex'
          ? catalogSlugs.length
            ? catalogSlugs
            : current
              ? [current]
              : []
          : meta.engine === 'omp-rpc'
            ? current
              ? [current]
              : [] // 模型值域未到前不展示目录全量（目录 ≠ 会话可用集）
            : ompSlugs.length
              ? current && !ompSlugs.includes(current)
                ? [current, ...ompSlugs]
                : ompSlugs
              : meta.engine === 'opencode'
                ? ocSlugs.length
                  ? current && !ocSlugs.includes(current)
                    ? [current, ...ocSlugs]
                    : ocSlugs
                  : current
                    ? [current]
                    : []
                : current
                  ? [current]
                  : [];
      // antigravity/omp-rpc/opencode 隐藏黑名单过滤（始终保留当前模型，同 ModelPicker）。
      // omp-rpc 取 `ompRpcHiddenModels`。改口径须与 ModelPicker 两处同步。
      const hidden =
        meta.engine === 'antigravity'
          ? (s.settings?.antigravityHiddenModels ?? [])
          : meta.engine === 'omp-rpc'
            ? (s.settings?.ompRpcHiddenModels ?? [])
            : meta.engine === 'opencode'
              ? (s.settings?.opencodeHiddenModels ?? [])
              : [];
      const available = hidden.length
        ? rawAvailable.filter((m) => m === current || !hidden.includes(m))
        : rawAvailable;
      if (available.length < 2) return;
      const idx = available.indexOf(current);
      const next =
        idx >= 0 ? available[(idx + dir + available.length) % available.length]! : available[dir === 1 ? 0 : available.length - 1]!;
      if (next !== current) void s.setModel(next, sessionId);
    };

    const cycleEffort = (dir: 1 | -1): void => {
      const s = useChatStore.getState();
      const meta = s.sessions.find((m) => m.id === sessionId);
      if (!meta || meta.archived) return;
      const ui = s.ui[sessionId];
      const activeModel = ui?.models?.current || ui?.models?.available[0] || meta.modelId || '';
      const resolved = resolveEffectiveEffort({
        engine: meta.engine,
        override: s.efforts[sessionId],
        activeModel,
        kimiModels: s.kimiModels,
        kimiCatalog: ui?.models?.catalog,
        codexCatalog: s.codexCatalog,
        codexDefaultEffort: s.codexDefaultEffort,
        opencodeCatalog: s.opencodeCatalog,
        ompCatalog: s.ompCatalog,
        dshCatalog: s.dshCatalog,
        ompThinking: ui?.thinking,
      });
      if (!resolved || resolved.options.length < 2) return;
      const next = resolved.options[(resolved.index + dir + resolved.options.length) % resolved.options.length]!;
      useChatStore.getState().setSessionEffort(sessionId, next);
    };

    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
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
  }, [sessionId]);

  // 切换会话时重置目标编辑模式（Composer 不随会话 remount）。
  useEffect(() => setGoalMode(false), [sessionId]);

  // ---------------------------------------------------------- 斜线命令菜单
  // 触发：输入仅为 `/token`（/ 开头、无空格无换行）— 与各引擎「/name 须在
  // 消息起始处生效」的语义一致；goal 模式（输入是 objective）不触发。
  const [slashItems, setSlashItems] = useState<SlashItem[]>([]);
  const [slashActive, setSlashActive] = useState(0);
  // 引擎运行时推送的命令（claude init.slash_commands / kimi / omp-rpc
  // available_commands / kimi KAP skills / opencode 服务端命令）—— 传给主进程，
  // 由主进程用全生态扫描索引回贴来源（全局/项目 + skill/command 类别）。
  const engineCmds = useChatStore((s) => s.ui[sessionId]?.commands);
  // Esc 关闭 = 记住关闭时的文本，文本不变不再弹出（继续输入即恢复）。
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const slashQuery = !goalMode && /^\/[^\s]*$/.test(text) ? text.slice(1) : null;
  const slashOpen = !archived && slashQuery !== null && slashDismissed !== text;

  // ------------------------------------------------------------ @ 文件补全
  // 触发来自 ChipInput 光标上下文（而非 text 全串）：仅 work 会话 + 光标前
  // 未闭合 @query 时打开；候选 = 工作区目录（query 含路径时进入对应子目录）。
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [atItems, setAtItems] = useState<FsNode[]>([]);
  const [atActive, setAtActive] = useState(0);
  const [atLoading, setAtLoading] = useState(false);
  const settings = useChatStore((s) => s.settings);
  const workspace = meta?.workspaceId ? settings?.workspaces.find((w) => w.id === meta.workspaceId) : undefined;
  // 候选 = 会话级 roots；active 目录优先（命中排序与默认路径基准一致）。
  const atRoots = meta?.chatMode === 'work' ? activeFirstRoots(meta, workspace) : [];
  const atOpen = !archived && !slashOpen && !goalMode && atQuery !== null && atRoots.length > 0;

  // text/选区变化后重读光标上下文（ChipInput 的 onChange 同步回调里选区仍有效）。
  useEffect(() => {
    setAtQuery(chipRef.current?.atMentionQuery()?.query ?? null);
  }, [text, goalMode, sessionId]);

  // 查询变化 → 从根/子目录拉一页候选。名字前缀优先、子串次之；目录排在文件前。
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

  // 每次唤起都重新扫描（目录扫描很轻；用户可能刚装了新 skill/command），
  // 并带上引擎推送命令交主进程合并、回贴来源后回传完整候选池。
  // 引擎从 starting 转 ready 也重扫：启动期空结果只显示「引擎启动中」，
  // ready 后引擎命令清单才可能到齐（部分引擎不推 commands.update）。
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
    // 只依赖真正影响扫描范围/时机的字段（meta 引用每轮渲染都变）。
  }, [slashOpen, starting, sessionId, meta?.cwd, meta?.engine, engineCmds]);

  // 实时过滤：名称精确 > 前缀 > 子串 > 描述命中；组内相关度+字母序，
  // 展示顺序 命令组 → 技能组 → 引擎命令组。slashItems 已是主进程合并
  //（目录扫描项 + 回贴来源的推送命令）后的完整候选池，此处只做过滤/排序/分组。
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

  // 查询串变化时回到第一项。
  useEffect(() => setSlashActive(0), [slashQuery]);

  const slashActiveClamped = slashMatches.length ? Math.min(slashActive, slashMatches.length - 1) : 0;

  /** 选中候选：把输入整体替换为触发词 `/name `（尾部空格使触发条件失效，菜单自然关闭）。 */
  const acceptSlash = (item: SlashItem): void => {
    chipRef.current?.setPlainText(`/${item.name} `);
    setSlashDismissed(null);
  };

  /** @ 候选：目录 → 原样写回 @dir/ 继续深入；文件 → 替换为文件胶囊。 */
  const acceptAt = (node: FsNode): void => {
    if (node.dir) {
      chipRef.current?.completeAtMentionText(`@${node.name}/`);
    } else {
      chipRef.current?.completeAtMentionFile(node.name, node.path);
    }
  };

  const atActiveClamped = atItems.length ? Math.min(atActive, atItems.length - 1) : 0;

  // 新选区到达 → 行内胶囊插到输入框光标处（而非顶部卡片行），光标落在
  // 胶囊之后可直接提问。切会话只刷新名单不插入；队列编辑回填的选区
  // 文本里已有标记，用 skip 标志跳过插胶囊（只回填 store 快照）。
  const selSessionRef = useRef(sessionId);
  const skipSelInsert = useRef(false);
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
    // 补插整批事务化：每颗插入都会 emit，若途中按 DOM 存活名单剪枝，
    // 会把同批尚未插入的选区从 store 误删（快照之外多新选区时复现）。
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
      // 插入会顺带删掉光标处的旧节点（如新旧替换），事务期被屏蔽的
      // 对账在这里按最终 DOM 补做一次，保证 store 与胶囊存活一致。
      const el = chipRef.current;
      if (el) {
        const ids = el.getDraftSnapshot().segments.flatMap((s) => (s.type === 'sel' || s.type === 'ann' ? [s.id] : []));
        const cur = useChatStore.getState().selections[sessionId] ?? [];
        for (const s of cur) if (!ids.includes(s.id)) removeSelection(sessionId, s.id);
      }
    }
  }, [selections, sessionId, t]);

  /** 输入框里的选区胶囊被删（退格/剪切/清空）→ 同步移除 store 快照，
   *  避免发送时夹带看不见的选区块。 */
  const syncSelChips = (ids: string[]): void => {
    if (restoringDraft.current) return;
    const cur = useChatStore.getState().selections[sessionId] ?? [];
    for (const s of cur) if (!ids.includes(s.id)) removeSelection(sessionId, s.id);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (archived) return;
    // Shift+Tab 由上面的 window 监听统一处理（避免双重触发）。
    // @ 文件菜单优先于斜线菜单（两者不会同时打开）。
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
    // 斜线菜单打开时优先接管导航/确认/关闭键（IME 组合中不拦截，让输入法先用键）。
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
        // 拦截冒泡：这次 Esc 已消费（关菜单），不再触发 shortcuts.ts 的焦点乒乓。
        e.stopPropagation();
        setSlashDismissed(text);
        return;
      }
    }
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    // 发送键可配：Enter 发送（Shift+Enter 换行）/ Ctrl+Enter 发送（Enter 换行）
    if (sendKey === 'ctrl-enter') {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        send();
      }
      return;
    }
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      send();
    }
  };

  /** 回填路径列表（回退/队列编辑）：图片进缩略图附件，非图片插行内胶囊。
   *  insertChips=false 时只同步附件状态/图片预览，行内文件胶囊改由
   *  setSegments 按原位置重建（避免「先插胶囊、再被 value 回填 effect
   *  统一追加到正文末尾」的顺序失真）。
   *  silent —— 状态由调用方同步，不触发 emit（避免正文被回写清掉）。 */
  const restorePaths = (paths: string[], insertChips = true): void => {
    if (!paths.length) return;
    setAttachments((prev) => {
      const known = new Set(prev.map((a) => a.path));
      const fresh = paths
        .filter((p) => !known.has(p))
        .map((p) => ({
          path: p,
          name: p.split(/[\\/]/).pop() ?? p,
          isImage: IMAGE_RE.test(p),
        }));
      return fresh.length ? [...prev, ...fresh] : prev;
    });
    if (insertChips) {
      for (const p of paths) {
        if (!IMAGE_RE.test(p)) chipRef.current?.insertFileChip(p.split(/[\\/]/).pop() ?? p, p, undefined, true);
      }
    }
    // 异步加载图片预览：回退/队列回填时只有磁盘路径，需读盘转 data URL
    // 才能让缩略图显示实际内容（否则 ImageThumb 退化为空白图标占位）。
    for (const p of paths) {
      if (!IMAGE_RE.test(p)) continue;
      // 读盘失败（文件已删/不可读）登记 previewFailed：缩略图与灯箱显「不可用」而不是永久占位。
      const markPreviewFailed = (): void => {
        setAttachments((prev) =>
          prev.map((a) => (a.path === p && !a.preview ? { ...a, previewFailed: true } : a)),
        );
      };
      window.cyberslots
        .attachmentDataUrl(p)
        .then((dataUrl) => {
          if (!dataUrl) {
            markPreviewFailed();
            return;
          }
          setAttachments((prev) =>
            prev.map((a) => (a.path === p && !a.preview ? { ...a, preview: dataUrl, previewFailed: false } : a)),
          );
        })
        .catch(markPreviewFailed);
    }
  };

  // 录制复核「放入输入框」的追加交付（store.composerAppends）：文本插到当前光标、
  // 图片并进附件行 —— 非破坏性，用户已有草稿/胶囊/附件原样保留（与 restoreMessage
  // 的整段回填相反）。消费即清；归档会话直接丢弃载荷（输入框只读）。
  const appendDraft = useChatStore((s) => s.composerAppends[sessionId]);
  useEffect(() => {
    if (!appendDraft) return;
    useChatStore.setState((s) => ({ composerAppends: { ...s.composerAppends, [sessionId]: undefined } }));
    if (archived) return;
    if (appendDraft.text) {
      // 分隔判定用**含胶囊**的序列化文本：输入框里可能只有文件/选区胶囊（纯文本
      // state 为空），只按 state 判会让备注紧贴胶囊写进同一段。
      const hasContent = (chipRef.current?.getSerializedText() ?? text).trim().length > 0;
      const prefix = hasContent ? '\n\n' : '';
      chipRef.current?.insertTextAtCaret(prefix + appendDraft.text);
    }
    if (appendDraft.images?.length) restorePaths(appendDraft.images, false);
  }, [appendDraft, sessionId, archived]);

  /** 按消息全文原位回填输入框（回退/队列编辑共用）：
   *  - 有已知附件路径时，用 splitChipMarkers 把 `name(path)` 标记切回
   *    segment，再交给 ChipInput.setSegments 按原顺序重建 DOM；
   *  - 无标记（旧格式/纯文本）退回 strip + 追加胶囊的兼容路径；
   *  - 队列项携带的选区引用先注册进 store（skipSelInsert 防止自动插入
   *    重复胶囊 —— setSegments 已按标记位置重建选区胶囊）。 */
  const restoreMessage = (text: string, attachments?: string[], selections?: ChatSelection[]): void => {
    const parts =
      attachments?.length || selections?.length
        ? splitChipMarkers(text, attachments, selections, t)
        : null;
    if (selections?.length) {
      skipSelInsert.current = true;
      for (const sel of selections) useChatStore.getState().addSelection(sessionId, sel);
    }
    if (parts && chipRef.current) {
      restorePaths(attachments ?? [], false);
      chipRef.current.setSegments(parts);
    } else {
      const cleanText = attachments?.length ? stripChipRefs(text, attachments) : text;
      setText(cleanText);
      restorePaths(attachments ?? []);
    }
  };

  /** 非图片文件/文件夹 → 行内胶囊插到光标处（attachments 由 onFileChipsChange
   *  从 DOM 同步），彻底绕开「胶囊可见但发送时丢」的旧病。 */
  const insertFileChips = (items: Array<{ name: string; path: string; dir?: boolean }>): void => {
    for (const it of items) chipRef.current?.insertFileChip(it.name, it.path, it.dir);
  };

  // FileTree 右键「添加到对话」→ store 信号 → 自动插入行内文件胶囊。
  const pendingComposerFiles = useChatStore((s) => s.pendingComposerFiles[sessionId]);
  useEffect(() => {
    if (!pendingComposerFiles?.length) return;
    if (archived) {
      // 归档后丢弃插入信号：输入框只读，不能把文件胶囊塞进 DOM。
      useChatStore.setState((s) => ({ pendingComposerFiles: { ...s.pendingComposerFiles, [sessionId]: [] } }));
      return;
    }
    for (const it of pendingComposerFiles) chipRef.current?.insertFileChip(it.name, it.path, it.dir);
    useChatStore.setState((s) => ({ pendingComposerFiles: { ...s.pendingComposerFiles, [sessionId]: [] } }));
  }, [pendingComposerFiles, sessionId, archived]);

  const addFiles = (fileList: File[]): void => {
    if (archived) return;
    const imgs: Attachment[] = [];
    const refs: Array<{ name: string; path: string }> = [];
    for (const file of fileList) {
      const path = window.cyberslots.getPathForFile(file);
      if (!path) continue;
      if (IMAGE_RE.test(path)) {
        // 图片：缩略图附件（可预览）。
        if (attachments.some((a) => a.path === path)) continue;
        imgs.push({ path, name: file.name, isImage: true, preview: URL.createObjectURL(file) });
      } else {
        // 非图片：行内胶囊插到光标处（与文本同一行）。
        refs.push({ name: file.name, path });
      }
    }
    if (imgs.length) setAttachments((prev) => [...prev, ...imgs]);
    if (refs.length) insertFileChips(refs);
  };

  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault();
    if (archived) return;
    // 右侧文件树内部拖拽 → 没有 File 对象，读自定义 MIME（自带目录标记）。
    const rawNode = e.dataTransfer.getData(TREE_NODE_MIME);
    if (rawNode) {
      try {
        const node = JSON.parse(rawNode) as { name: string; path: string; dir: boolean };
        if (!node.dir && IMAGE_RE.test(node.path)) {
          // 工作区图片 → 图片附件（无 File 对象，缩略图用图标占位；
          // 异步读盘加载预览 data URL，同 restorePaths）。
          if (!attachments.some((a) => a.path === node.path)) {
            setAttachments((prev) =>
              prev.some((a) => a.path === node.path) ? prev : [...prev, { path: node.path, name: node.name, isImage: true }],
            );
            window.cyberslots.attachmentDataUrl(node.path).then((dataUrl) => {
              if (!dataUrl) return;
              setAttachments((prev) =>
                prev.map((a) => (a.path === node.path && !a.preview ? { ...a, preview: dataUrl } : a)),
              );
            });
          }
        } else {
          // 工作区文件/文件夹 → 行内胶囊插到光标处（与文本同一行）。
          insertFileChips([{ name: node.name, path: node.path, dir: node.dir }]);
        }
      } catch {
        // 损坏的拖拽数据 → 忽略。
      }
      return;
    }
    addFiles(Array.from(e.dataTransfer.files));
  };

  // 粘贴图片（Ctrl+V）：剪贴板里是原始图像数据（无文件路径），写临时
  // 文件拿到路径再当附件加入；预览直接用 File 生成 object URL。
  // 返回 true = 含图片已处理（ChipInput 据此阻止默认粘贴）。
  const handleImagePaste = (items: DataTransferItem[]): boolean => {
    if (archived) return true;
    const imageItems = items.filter((it) => it.type.startsWith('image/'));
    if (imageItems.length === 0) return false;
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const preview = URL.createObjectURL(file);
      void file.arrayBuffer().then(async (buf) => {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
        setAttachments((prev) =>
          prev.some((a) => a.path === path)
            ? prev
            : [...prev, { path, name: `${t('pastedImage')}.${ext}`, isImage: true, preview }],
        );
      });
    }
    return true;
  };

  const removeAttachment = (path: string): void =>
    setAttachments((prev) => {
      const hit = prev.find((a) => a.path === path);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((a) => a.path !== path);
    });

  /** DOM 文件胶囊存活清单 → attachments（图片仍以 state 为准；删除胶囊 =
   *  删除附件，发送不夹带看不见的引用）。 */
  const syncFileChips = (refs: Array<{ name: string; path: string; dir: boolean }>): void => {
    setAttachments((prev) => {
      const imgs = prev.filter((a) => a.isImage);
      const files = refs.map((r) => ({ path: r.path, name: r.name, isImage: false, dir: r.dir || undefined }));
      const next = [...imgs, ...files];
      if (next.length === prev.length && next.every((a, i) => a.path === prev[i]!.path)) return prev;
      return next;
    });
  };

  /** 输入框「全选 → 复制/剪切」：图片缩略图在 editable 之外，由 ChipInput
   *  判定全选后交到这里异步写剪贴板。与「复制提问」共用 data-cyberslots-copy
   *  契约（图片 <img data-copy-img> + 选区快照 data-sels + 胶囊 data-chip），
   *  粘贴回任一输入框走 ChipInput.onPaste 既有还原通道。cut 时同步清空图片
   *  附件（文本/胶囊已由 ChipInput 同步删除）。 */
  const onFullCopyCut = (
    e: React.ClipboardEvent<HTMLDivElement>,
    { text, html, selids, cut }: { text: string; html: string; selids: string[]; cut: boolean },
  ): void => {
    const images = attachments.filter((a) => a.isImage);
    if (!text && !images.length) return; // 空输入框无图片：无可复制内容。
    e.preventDefault();
    // 只带当前输入框里活着的选区快照（跨会话粘贴回注册，胶囊可点可发送）。
    const sels = selids.length ? selections.filter((s) => selids.includes(s.id)) : [];
    void (async () => {
      // text/plain = 序列化正文（外部应用兼容）；text/html = 应用内可还原容器；
      // 单图再附原生位图，外部应用（微信/Word 等）可直接粘出图片。
      // 富路径失败由 copyRich 内部退回纯文本（剪贴板不可用时也不会同步抛）。
      const imgDataUrls: string[] = [];
      for (const img of images) {
        // 取位图失败（附件在 attach 后被删、IPC 抖动）不该拖垮整条复制：
        // 兜住它，让 text/plain + text/html 照常写进去。
        const dataUrl = await window.cyberslots.attachmentDataUrl(img.path).catch(() => null);
        if (dataUrl) imgDataUrls.push(dataUrl);
      }
      const imgTags = imgDataUrls.map((d) => `<img data-copy-img="1" src="${d}" alt="">`);
      const selsAttr = sels.length ? ` data-sels="${escapeAttr(JSON.stringify(sels))}"` : '';
      const container = `<div data-cyberslots-copy="1"${selsAttr}>${imgTags.join('')}${html}</div>`;
      const ok = await copyRich({
        text,
        html: container,
        imageDataUrl: imgDataUrls.length === 1 ? imgDataUrls[0] : undefined,
      });
      if (cut && ok) {
        // 剪切只在**复制真的落地后**才生效。此前是先清附件再复制，而兜底那句
        // `copyText('')` 在空串守卫下返回 false —— 纯图片输入（text 为空，见入口
        // 判据）一旦富路径失败，就真的变成「图没了、剪贴板也空」，注释声称防住的
        // 正是这一条。失败时保留附件 = 与编辑器里「剪切失败内容不动」一致。
        for (const img of images) if (img.preview) URL.revokeObjectURL(img.preview);
        setAttachments((prev) => prev.filter((a) => !a.isImage));
      }
    })().catch(() => {
      // 前置步骤抛了也不能静默：退回纯文本复制。cut 尚未生效（附件仍在原处），
      // 不存在静默丢失。
      void copyText(text);
    });
  };

  const images = attachments.filter((a) => a.isImage);
  const composerPlaceholder = archived
    ? t('inputArchived')
    : goalMode
      ? t('goalPlaceholder')
      : isPlan && !inFlight && !starting && !bgRunning
        ? t('planPlaceholder')
      : starting && !inFlight
        ? t('inputStarting')
        : inFlight
          ? t('inputBusy')
          : bgRunning
            ? t('inputBgRunning')
            : sendKey === 'ctrl-enter'
              ? t('inputPlaceholderCtrl')
              : t('inputPlaceholder');

  return (
    <div className="shrink-0 px-6 pb-5 pt-1">
      <div ref={cardRef} className="mx-auto max-w-3xl">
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
            restoreMessage(item.text, item.attachments, item.selections);
            if (item.goal) setGoalMode(true); // goal 队列项编辑后仍以 goal 提交
            useChatStore.getState().removeQueued(sessionId, item.id);
            chipRef.current?.focus();
          }}
          onViewSelection={(sels) => setViewingSels(sels)}
        />
        <div
          onDrop={onDrop}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = archived ? 'none' : 'copy';
          }}
          className="relative rounded-modal border border-line/70 bg-bg-input shadow-sm"
        >
          {/* @ 文件补全 — 与斜线菜单同位（仅工作区会话触发）*/}
          {atOpen && (
            <AtFileMenu
              query={atQuery ?? ''}
              items={atItems}
              active={atActiveClamped}
              loading={atLoading}
              onActiveChange={setAtActive}
              onPick={acceptAt}
            />
          )}
          {/* 斜线命令菜单 — 悬浮于输入卡片正上方（输入 / 唤起）*/}
          {slashOpen && (
            <SlashMenu
              items={slashMatches}
              active={slashActiveClamped}
              starting={starting}
              onActiveChange={setSlashActive}
              onPick={acceptSlash}
            />
          )}
          {/* 图片附件 — 输入框内顶部缩略图（点击放大，悬停右上角 × 移除）*/}
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pb-1 pt-3">
              {images.map((a, i) => (
                <ImageThumb
                  key={a.path}
                  att={a}
                  onOpen={() => setLightbox(i)}
                  onRemove={() => {
                    if (!archived) removeAttachment(a.path);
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
            onKeyDown={onKeyDown}
            onImagePaste={handleImagePaste}
            onSelChipsChange={syncSelChips}
            onFileChipsChange={syncFileChips}
            onSelectionsPaste={(sels) => {
              if (archived) return;
              // 「复制提问」粘贴还原：快照回注册目标会话 store；胶囊已由
              // ChipInput 插进 DOM，用 skipSelInsert 跳过自动插入（与队列
              // 回填同款防重，避免同一选区出现两颗胶囊）。
              skipSelInsert.current = true;
              for (const sel of sels) useChatStore.getState().addSelection(sessionId, sel);
            }}
            onSelectionClick={(selId) => {
              const cur = useChatStore.getState().selections[sessionId] ?? [];
              const found = cur.find((s) => s.id === selId);
              if (found) setViewingSels([found]);
            }}
            onFileClick={(p) => void requestFilePreviewWithFeedback(sessionId, p)}
            onFullCopyCut={onFullCopyCut}
            placeholder={composerPlaceholder}
            className="no-scrollbar max-h-32 min-h-[3.25rem] overflow-y-auto px-4 pb-1 pt-3 text-body"
          />

          {/* oh-my-pi 魔法关键词提示 — 正文里的 ultrathink/orchestrate/workflowz
              会静默触发特殊行为（深度思考/并行编排），此处提醒不拦截。 */}
          {(meta?.engine === 'omp-rpc') && MAGIC_KEYWORD_RE.test(text) && (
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

          <div className={`flex items-center gap-1.5 pl-[9px] pr-2 pb-2 ${archived ? 'pointer-events-none opacity-60' : ''}`}>
            <EngineBadge sessionId={sessionId} onSwitchEngine={flushDraft} />
            {/* + 菜单（codex 同款）：选择文件 / 放大输入框 / 浏览器 / 电脑控制。
                当输入框因右侧面板变窄时，按梯队承接从底栏退避的模式开关（Goal/Swarm/Race/Plan/Permission），
                并在内部存在活跃模式时点亮金色微标，彻底释放右侧空间以保全模型与思考深度。 */}
            <AddMenu
              sessionId={sessionId}
              disabled={archived}
              hideGoal={hideGoal}
              hideRace={hideRace}
              hideSwarm={hideSwarm}
              swarmCapable={swarmCapable}
              hidePermission={hidePermission}
              hidePlan={hidePlan}
              isPlan={isPlan}
              onTogglePlan={cycleMode}
              planSupported={planSupported}
              goalMode={goalMode}
              goalActive={goalActive}
              goalCapable={showGoal}
              onToggleGoal={toggleGoalMode}
              onExpand={() => {
                // 先把原输入框的落点抓下来（焦点已移去菜单/外部时取记忆的最后
                // 光标），再开弹窗 —— ExpandDialog 无落点时统一兜底到末尾。
                expandCaretRef.current = chipRef.current?.caretTextOffset() ?? null;
                setExpanded(true);
              }}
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
                if (list.length) addFiles(list);
                e.target.value = '';
              }}
            />

            {/* PermissionPicker: 独立平滑动画展开/收起 */}
            <AnimatedBarItem visible={!hidePermission}>
              <PermissionPicker sessionId={sessionId} />
            </AnimatedBarItem>

            {/* PlanToggle: 独立平滑动画展开/收起（引擎级无 Plan 轴 → 整条隐藏） */}
            <AnimatedBarItem visible={!hidePlan && planEngineSupported}>
              <PlanToggle
                isPlan={isPlan}
                onToggle={cycleMode}
                planSupported={planSupported}
              />
            </AnimatedBarItem>

            {/* SwarmToggle: 独立平滑动画展开/收起 */}
            <AnimatedBarItem visible={!hideSwarm}>
              <SwarmToggle sessionId={sessionId} />
            </AnimatedBarItem>

            {/* TowerToggle: 独立平滑动画展开/收起（塔 = 多 Agent 编排，与 Swarm 同类相邻） */}
            <AnimatedBarItem visible={!hideTower}>
              <TowerToggle sessionId={sessionId} />
            </AnimatedBarItem>

            {/* RaceToggle: 独立平滑动画展开/收起 */}
            <AnimatedBarItem visible={!hideRace}>
              <RaceToggle sessionId={sessionId} />
            </AnimatedBarItem>

            {/* Goal: 独立平滑动画展开/收起 */}
            <AnimatedBarItem visible={!hideGoal && showGoal}>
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

            <div className="flex-1" />

            {/* 模型选择：永远保住！自适应弹性伸缩，拒绝硬编码100px截断；仅在极窄(<280px)时隐藏思考深度 */}
            <ModelPicker sessionId={sessionId} hideEffort={hideEffort} />
            {/* 上下文环：极窄(<330px)时平滑淡出退避 */}
            <AnimatedBarItem visible={!hideContextRing}>
              <ContextRing sessionId={sessionId} />
            </AnimatedBarItem>
            {inFlight ? (
              hasDraft ? (
                // 有输入 → 常态为「加入等待队列」（时钟），本轮结束后自动发送。
                // 彩蛋：右键就地翻面成中止钮（不打断草稿），移开指针自动翻回。
                stopFlip ? (
                  <Tip content={cancelling ? t('stopping') : t('stop')}>
                    <button
                      onClick={() => {
                        // 不用 disabled：禁用态不派发指针事件，会吞掉下面的
                        // pointerleave（翻面钮的「移开即翻回」全靠它）。
                        if (!cancelling) void cancel();
                      }}
                      onContextMenu={(e) => {
                        // 再右键翻回时钟（与翻面互为逆操作），不打断草稿。
                        e.preventDefault();
                        setStopFlip(false);
                        setFlipBack(true);
                      }}
                      aria-disabled={cancelling}
                      aria-label={cancelling ? t('stopping') : t('stop')}
                      onPointerLeave={() => {
                        // 已点停止（cancelling）就不再翻回：此刻按钮是「正在停止」
                        // 的唯一反馈，指针移开仍须停在原地直到回合真正收尾。
                        if (cancelling) return;
                        setStopFlip(false);
                        setFlipBack(true);
                      }}
                      className="composer-flip-in flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80"
                    >
                      {cancelling ? <BrandSpinner size={14} color="var(--bg)" /> : <Square size={13} fill="currentColor" />}
                    </button>
                  </Tip>
                ) : (
                  // 等待后台任务 / 塔模式：图标与行为必须一致（时钟 = 排队，
                  // 折返箭头 = 注入当前回合）。右键翻面中止的彩蛋两种形态都保留。
                  <Tip content={injectable ? t('injectIntoRun') : t('enqueue')}>
                    <button
                      onClick={() => send()}
                      onContextMenu={(e) => {
                        if (!canFlipStop) return; // busy 竞态（回合恰已收尾）：无回合可停，放行系统菜单
                        e.preventDefault();
                        setFlipBack(false);
                        setStopFlip(true);
                      }}
                      onAnimationEnd={() => setFlipBack(false)}
                      aria-label={injectable ? t('injectIntoRun') : t('enqueue')}
                      className={`${flipBack ? 'composer-flip-back' : ''} flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90`}
                    >
                      {injectable ? <CornerDownRight size={15} /> : <Clock size={15} />}
                    </button>
                  </Tip>
                )
              ) : busy ? (
                // 回合在跑且输入为空 → 同位显示中止按钮
                <Tip content={cancelling ? t('stopping') : t('stop')}>
                  <button
                    onClick={() => void cancel()}
                    disabled={cancelling}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80 disabled:opacity-80"
                  >
                    {cancelling ? <BrandSpinner size={14} color="var(--bg)" /> : <Square size={13} fill="currentColor" />}
                  </button>
                </Tip>
              ) : (
                // 广义在途且无可停对象（投递在途/回退事务/…来源只增不减）且输入为空
                // → 只读进行中指示：尚无回合可停，不显示中止按钮（点了也停不下任何
                // 东西，纯误导）。文案统一「正在处理」—— 在途来源枚举不完（回退事务
                // 就曾漏标），不按来源写 tip。
                <Tip content={t('working')}>
                  <button
                    disabled
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white"
                  >
                    <BrandSpinner size={14} color="#fff" />
                  </button>
                </Tip>
              )
            ) : (
              <Tip content={goalMode ? t('goalSet') : undefined} disabled={!goalMode}>
                <button
                  onClick={() => send()}
                  disabled={archived || (!text.trim() && attachments.length === 0 && selections.length === 0)}
                  aria-label={goalMode ? t('goalSet') : t('send')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90 disabled:opacity-30"
                >
                  {goalMode ? <Target size={14} /> : <ArrowUp size={15} />}
                </button>
              </Tip>
            )}
          </div>
        </div>
      </div>

      {expanded && (
        <ExpandDialog
          value={text}
          caret={expandCaretRef.current}
          images={images}
          onChange={setText}
          onSend={() => {
            setExpanded(false);
            send();
          }}
          onClose={() => setExpanded(false)}
          onOpenImage={setLightbox}
          onRemoveImage={removeAttachment}
          onPasteImages={handleImagePaste}
          onDropFiles={addFiles}
        />
      )}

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
    </div>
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
  // 与 ChangesBar 共用同一可见性判定（数据同右侧面板的 useChangedFiles，
  // 编辑/回合结束自动重取；接受/回退的手动刷新走 chatStore nonce，全实例同步）。
  const { entries: changeEntries } = useChangedFiles(sessionId);
  const changesDismissed = useChatStore((s) => s.dismissedChanges[sessionId]);
  const visibleChanges = resolveVisibleChanges(changeEntries, changesDismissed);
  const hasRace = useRaceStore((s) => !!activeComposerRace(Object.values(s.races), sessionId));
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
  if (
    !hasQueue &&
    !hasGoal &&
    !hasPlan &&
    !visibleChanges &&
    !hasRace &&
    !workflowRail &&
    !backgroundRail &&
    !mergeBar &&
    !cronRail &&
    !shadowRefusal &&
    !ctxOverflow &&
    !tower
  )
    return null;
  return (
    <div className="mx-6 -mb-px overflow-hidden rounded-t-xl border border-b-0 border-line bg-bg-panel">
      {mergeBar && <WorktreeMergeBar sessionId={sessionId} state={mergeBar} />}
      {cronRail && <CronRail sessionId={sessionId} />}
      <QueuePanel sessionId={sessionId} onEditItem={onEditItem} onViewSelection={onViewSelection} />
      <PlanWidget sessionId={sessionId} />
      <RaceStatusPill sessionId={sessionId} />
      {workflowRail && <WorkflowRail sessionId={sessionId} />}
      {backgroundRail && <BackgroundRail sessionId={sessionId} data={backgroundRail} />}
      {tower && <TowerRail sessionId={sessionId} />}
      {shadowRefusal && <ShadowGitRail sessionId={sessionId} refusal={shadowRefusal} />}
      {ctxOverflow && <ContextOverflowRail sessionId={sessionId} used={ctxOverflow.used} size={ctxOverflow.size} />}
      {visibleChanges && <ChangesBar sessionId={sessionId} entries={visibleChanges} />}
      <GoalBar sessionId={sessionId} onEdit={onEditGoal} />
    </div>
  );
}

// ------------------------------------------------------------ send queue

const EMPTY_QUEUE: QueuedMessage[] = [];

/** Pending-send outbox above the input (qoder-style "等待发送 N" 行条)。
 *  首次收到消息后默认展开，展开后可拖拽排序、编辑回填、删除、steer。 */
function QueuePanel({
  sessionId,
  onEditItem,
  onViewSelection,
}: {
  sessionId: string;
  onEditItem: (item: QueuedMessage) => void;
  onViewSelection?: (sels: ChatSelection[]) => void;
}): JSX.Element | null {
  const t = useT();
  const queue = useChatStore((s) => s.queues[sessionId]) ?? EMPTY_QUEUE;
  const removeQueued = useChatStore((s) => s.removeQueued);
  const moveQueued = useChatStore((s) => s.moveQueued);
  const steerQueued = useChatStore((s) => s.steerQueued);
  const cancelSteer = useChatStore((s) => s.cancelSteer);
  // 「引导中可撤回」能力位：仅 claude / opencode / dsh 为 true（旧快照缺省 =
  // false）。false 的会话绝不渲染撤回图标 —— 不伪造一条必然失败的撤回入口。
  const steerCancelCapable = useChatStore(
    (s) => s.sessions.find((m) => m.id === sessionId)?.capabilities?.steerCancel === true,
  );
  const [open, setOpen] = useState(() => queue.length > 0);
  const dragFrom = useRef<number | null>(null);
  // Transient per-panel notice after a steer attempt falls back / re-routes /
  // is cancelled (or cannot be cancelled).
  const [steerNotice, setSteerNotice] = useState<{
    id: string;
    kind: 'moved' | 'head' | 'sent' | 'cancelled' | 'cancelConsumed' | 'cancelFailed';
  } | null>(null);
  /** 正在尝试引导的队列项（IPC 往返期间的行内进行中态）。 */
  const [steeringId, setSteeringId] = useState<string | null>(null);
  /** 正在撤回的队列项（撤回 IPC 往返期间按钮显示 spinner）。 */
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  useEffect(() => {
    if (!steerNotice) return;
    const timer = setTimeout(() => setSteerNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [steerNotice]);

  // 队列新增消息时，头部条闪一下 accent；第一条消息到达时默认展开。
  const [bump, setBump] = useState(0);
  const prevLen = useRef(queue.length);
  useEffect(() => {
    const grew = queue.length > prevLen.current;
    if (grew) setBump((n) => n + 1);
    if (prevLen.current === 0 && queue.length > 0) setOpen(true);
    prevLen.current = queue.length;
  }, [queue.length]);

  if (queue.length === 0) return null;

  return (
    <div className="border-b border-line bg-bg-panel">
      <button
        key={bump}
        onClick={() => setOpen(!open)}
        className="queue-bump flex w-full items-center gap-2 px-3 py-1.5 text-[12px] transition"
      >
        <ChevronRight size={12} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="min-w-0 flex-1 truncate text-left font-medium text-ink">
          {t('queueWaiting')} {queue.length}
        </span>
        {!open && queue[0] && (
          <span className="min-w-0 max-w-[50%] shrink-0 truncate text-ink-faint">{queue[0].text}</span>
        )}
      </button>
      {open && (
        // px-3 由容器统一承担：行内容左缘对齐标题行 chevron 左缘（与 PlanWidget 同手法），行自身不再垫 px-2。
        <div className="px-3 pb-1">
          {queue.map((item, i) => (
            <div
              key={item.id}
              draggable
              onDragStart={() => (dragFrom.current = i)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (dragFrom.current !== null && dragFrom.current !== i) moveQueued(sessionId, dragFrom.current, i);
                dragFrom.current = null;
              }}
              className="queue-row-in group flex items-baseline gap-1.5 py-1 transition hover:bg-bg-hover"
            >
              <GripVertical size={13} className="shrink-0 cursor-grab self-center text-ink-faint/60 group-hover:text-ink-faint" />
              <Tip content={item.text} side="bottom">
                <span className="min-w-0 flex-1 truncate text-[12px] leading-[20px] text-ink">
                  {item.text}
                </span>
              </Tip>
              {item.goal && (
                // goal 队列项角标（与移动端 `!!q.goal` 同款）：busy 时 goal 提交
                //（含 GoalBar 编辑）入 FIFO 是既定设计，但无标识会被误认为普通消息。
                <Tip content={t('queueGoalTip')} side="bottom">
                  <span className="flex shrink-0 items-center self-center rounded bg-bg-panel px-1 py-0.5 text-[10px] text-accent">
                    <Target size={10} />
                  </span>
                </Tip>
              )}
              {item.source === 'cron' && (
                // 定时任务角标：会话忙碌时由主进程插入的排队消息，与用户手打
                // 排队区分；hover 提示任务名与「本轮结束后自动发送」。
                <Tip content={t('queueCronTitle', { name: item.cronTaskName ?? t('queueCronBadge') })} side="bottom">
                  <span
                    className="flex shrink-0 items-center gap-1 self-center rounded bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent"
                  >
                    <Clock size={10} />
                    <span className="max-w-[140px] truncate">{item.cronTaskName ?? t('queueCronBadge')}</span>
                  </span>
                </Tip>
              )}
              {item.selections && item.selections.length > 0 && (
                <Tip content={item.selections.map((s) => (isAnnotationSelection(s) ? s.instruction : isRaceArtifactSelection(s) ? s.title : s.fileName)).join(', ')} side="bottom">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onViewSelection?.(item.selections!);
                    }}
                    className="shrink-0 self-center rounded bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent"
                  >
                    +{item.selections.length} {t('selRefs')}
                  </button>
                </Tip>
              )}
              {item.attachments && item.attachments.length > 0 && (
                <Tip content={item.attachments.join('\n')} side="bottom">
                  <span
                    className="flex shrink-0 items-center gap-1 self-center rounded bg-bg-panel px-1.5 py-0.5 text-[10px] text-ink-soft"
                  >
                    {/* translate-y-[0.5px] 光学校正：10px 小字行盒 15px，items-center
                        几何居中后回形针图标视心偏高 ~0.8px（实测 Δmass -0.77），
                        下移 0.5px 后与「N 附件」文字质量中心重合（Δmass≈-0.27）。 */}
                    <Paperclip size={10} className="translate-y-[0.5px] text-ink-faint" />
                    {item.attachments.length} {t('attachments')}
                  </span>
                </Tip>
              )}
              {(item.steering || steeringId === item.id) && (
                <span className="flex shrink-0 items-center gap-1 self-center text-[11px] text-accent">
                  <BrandSpinner size={11} color="var(--accent)" />
                  {t('queueItemSteering')}
                </span>
              )}
              {item.steering && steerCancelCapable ? (
                // 撤回入口：仅 steerCancel=true 的会话（claude / opencode / dsh）且
                // steer 已被引擎受理（item.steering && item.steerAcked !== false）
                // 后出现。steer IPC 仍在途（steeringId === item.id 或
                // item.steerAcked === false，后者覆盖 remote.steer 转发/面板重挂载
                // 等拿不到本地 steeringId 的路径）或撤回在途时只显示 spinner ——
                // 未受理的 steer 没有可撤回的引擎侧实体。
                steeringId === item.id || cancellingId === item.id || item.steerAcked === false ? (
                  <Tip content={t('queueSteerCancelling')}>
                    <button
                      type="button"
                      disabled
                      aria-label={t('queueSteerCancelling')}
                      className="flex items-center justify-center self-center rounded-md p-1 text-ink-faint disabled:opacity-40"
                    >
                      <BrandSpinner size={12} color="var(--accent)" />
                    </button>
                  </Tip>
                ) : (
                  <Tip content={t('queueSteerCancel')}>
                    <button
                      type="button"
                      aria-label={t('queueSteerCancel')}
                      disabled={cancellingId !== null || steeringId !== null}
                      onClick={() => {
                        setCancellingId(item.id);
                        void cancelSteer(sessionId, item.id)
                          .then((r) => {
                            // 成功：store 已只清 steering、保留队列项原位（本行
                            // 自动恢复成普通排队行）；这里只给一次性回执。
                            if (r === 'cancelled') setSteerNotice({ id: item.id, kind: 'cancelled' });
                            // 已被当前回合消费：保持 steering，等 user.echo 移除；
                            // 明确告知撤回失败，不静默删除、不假装成功。
                            else if (r === 'consumed')
                              setSteerNotice({ id: item.id, kind: 'cancelConsumed' });
                            else if (r !== 'none')
                              setSteerNotice({ id: item.id, kind: 'cancelFailed' });
                          })
                          .catch(() => setSteerNotice({ id: item.id, kind: 'cancelFailed' }))
                          .finally(() => setCancellingId(null));
                      }}
                      className="flex items-center justify-center self-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err disabled:opacity-40"
                    >
                      <X size={12} />
                    </button>
                  </Tip>
                )
              ) : (
                <Tip content={t('queueSteer')}>
                  <button
                    disabled={steeringId !== null || item.steering || cancellingId === item.id}
                    onClick={() => {
                      setSteeringId(item.id);
                      void steerQueued(sessionId, item.id)
                        .then((r) => {
                          if (r === 'moved' || r === 'head' || r === 'sent') setSteerNotice({ id: item.id, kind: r });
                        })
                        .finally(() => setSteeringId(null))
                        .catch(() => undefined);
                    }}
                    className="flex items-center justify-center self-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-accent disabled:opacity-40"
                  >
                    <ArrowUp size={12} className="rotate-45" />
                  </button>
                </Tip>
              )}
              {/* 引导中的行隐藏编辑/删除：引擎侧仍持有该条 steer，本地删掉会
                  「界面没了、引擎照样消费」；撤回成功（steering 清掉）后恢复。 */}
              {!item.steering && steeringId !== item.id && (
                <>
                  <Tip content={t('queueEdit')}>
                    <button
                      onClick={() => onEditItem(item)}
                      className="flex items-center justify-center self-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <Pencil size={12} />
                    </button>
                  </Tip>
                  <Tip content={t('remove')}>
                    <button
                      onClick={() => removeQueued(sessionId, item.id)}
                      className="flex items-center justify-center self-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                    >
                      <Trash2 size={12} />
                    </button>
                  </Tip>
                </>
              )}
            </div>
          ))}
          {steerNotice && (
            // pl-[19px] = 行首槽（GripVertical 13px）+ gap-1.5（6px）：提示条左缘与队列行
            // 正文/标题正文同列（12px 容器内边距 + 19px），不再顶到图标列而显得向左探出。
            <div className="pl-[19px] pb-1 text-[11px] text-warn">
              {t(
                steerNotice.kind === 'moved'
                  ? 'queueSteerMoved'
                  : steerNotice.kind === 'sent'
                    ? 'queueSteerSent'
                    : steerNotice.kind === 'cancelled'
                      ? 'queueSteerCancelled'
                      : steerNotice.kind === 'cancelConsumed'
                        ? 'queueSteerCancelConsumed'
                        : steerNotice.kind === 'cancelFailed'
                          ? 'queueSteerCancelFailed'
                          : 'queueSteerHead',
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------ mode/engine

export function PlanToggle({
  isPlan,
  onToggle,
  planSupported,
}: {
  isPlan: boolean;
  onToggle: () => void;
  compact?: boolean;
  planSupported: boolean;
}): JSX.Element {
  const t = useT();
  const tooltip = !planSupported
    ? t('planUnsupportedDsh')
    : isPlan
      ? t('planModeActiveTip')
      : t('planModeEnterTip');

  return (
    <Tip content={tooltip}>
      <button
        onClick={onToggle}
        disabled={!planSupported}
        aria-label={t('modePlan')}
        className={`flex items-center rounded-full px-2.5 py-1 text-ui transition active:scale-[0.98] ${
          !planSupported
            ? 'cursor-not-allowed text-ink-faint/40'
            : isPlan
              ? 'bg-accent-soft font-medium text-accent shadow-xs hover:opacity-90'
              : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        <ClipboardList size={13} className="shrink-0" />
      </button>
    </Tip>
  );
}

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
  const openAgySwitch = useChatStore((s) => s.openAgySwitch);
  const availability = useChatStore((s) => s.engineAvailability);
  // dsh 模式清单：dsh 项展开为「模式子项」时的数据源（其余引擎不读）。
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const workspaces = useChatStore((s) => s.settings?.workspaces);
  const engineOrder = useEngineOrder();
  const engineSwitch = useChatStore((s) => s.engineSwitch);
  const engineSwitchPlanning = useChatStore((s) => s.engineSwitchPlanning);
  const [open, setOpen] = useState(false);
  if (!meta) return null;
  // 五引擎：按设置 engineOrder 列出除当前引擎外的全部选项。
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
          {meta.engine === 'antigravity' && (
            <>
              <DropdownItem
                active={false}
                onClick={() => {
                  setOpen(false);
                  openAgySwitch(sessionId);
                }}
              >
                <span className="flex items-center gap-2">
                  <EngineIcon engine="antigravity" size={13} />
                  {t('agySwitchEntry')}
                </span>
              </DropdownItem>
              <div className="my-1 border-t border-line" />
            </>
          )}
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
  const ui = useChatStore((s) => s.ui[sessionId]);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const setMode = useChatStore((s) => s.setMode);
  // 只有真正在跑/等待操作时才提示生效说明；引擎启动/投递在途不弹。
  const effectBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 触发钮锚点：本组件在底栏 AnimatedBarItem 内，菜单必须走 Dropdown 的 anchor 通道
  // portal 到 body，就地 absolute 会被收放容器的 overflow 裁剪链裁没（点击无反应）。
  const btnRef = useRef<HTMLButtonElement>(null);
  const current = ui?.modes.current ?? 'default';
  const options: PermissionMode[] = ['default', 'auto', 'yolo'];
  // antigravity headless 无交互式审批 → 「手动审批(default)」不可用（选了只会软拒工具）。
  const isAgy = meta?.engine === 'antigravity';
  const label = (m: PermissionMode): string => t(PERM_LABEL_KEYS[m]);
  const CurrentIcon = PERM_ICONS[current];

  return (
    <div className="relative">
      <Tip content={label(current)}>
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
            const disabled = isAgy && m === 'default';
            const Icon = PERM_ICONS[m];
            return (
              <DropdownItem
                key={m}
                active={m === current}
                onClick={() => {
                  if (disabled) return;
                  setOpen(false);
                  // 运行中切换权限 → 弹出生效说明（选当前档不算切换，不弹）
                  if (effectBusy && m !== current) {
                    useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'permission');
                  }
                  void setMode(m);
                }}
              >
                <Tip content={disabled ? t('headlessNoApproval') : undefined} disabled={!disabled}>
                  <span
                    className={`flex items-start gap-2 ${disabled ? 'cursor-not-allowed text-ink-faint opacity-40' : ''}`}
                  >
                    {/* 图标对齐标题首行：text-ui 行高 20px，3px 图标居中需下移 (20-13)/2；置灰项不着色 */}
                    <Icon size={13} className={`mt-[3.5px] shrink-0 ${disabled ? '' : PERM_ICON_TINTS[m]}`} />
                    <span className="block">
                      {label(m)}
                      {/* 副标题小字 — 选中态不继承 accent，保持弱化层级 */}
                      <span className="mt-0.5 block whitespace-nowrap text-[11px] font-normal leading-4 text-ink-faint">
                        {t(PERM_DESC_KEYS[m])}
                      </span>
                    </span>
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

/** ⚡ Swarm — 仅 kimi KAP 有原生面（capabilities.swarm）：会话级 swarm_mode
 *  开关（引擎 IAgentSwarmService，强制并行模式），状态由 swarm.update 回声驱动（含引擎自发退出）。
 *  其余引擎无原生面不渲染 —— 子代理委派交由模型按任务自主决策，
 *  不再注入提示词软引导（swarmBoost 已废除）。 */
function SwarmToggle({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const nativeCapable = useChatStore(
    (s) => !!s.sessions.find((m) => m.id === sessionId)?.capabilities?.swarm,
  );
  const on = useChatStore((s) => !!s.ui[sessionId]?.swarm);
  if (!nativeCapable) return null;
  const toggle = (): void => {
    void useChatStore.getState().setSwarm(sessionId, !on);
  };
  return (
    <Tip content={`${on ? t('swarmOn') : t('swarmOff')}${t('swarmNativeTag')}`}>
      <button
        onClick={toggle}
        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition ${on
          ? 'bg-accent-soft font-medium text-accent'
          : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
          }`}
      >
        <Zap size={13} fill={on ? 'currentColor' : 'none'} />
      </button>
    </Tip>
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
          <div className="w-[340px] space-y-3 p-3">
            <div className="text-[12px] font-semibold text-ink">{t('towerBaseTitle')}</div>
            <p className="text-[11.5px] leading-5 text-ink-faint">{t('towerBaseHint')}</p>
            {branches === null ? (
              <div className="flex items-center gap-2 text-[11.5px] leading-5 text-ink-faint">
                <BrandSpinner size={12} color="var(--ink-faint)" />
                {t('towerBaseLoading')}
              </div>
            ) : !branches.ok ? (
              <div className="space-y-2">
                {/* 失败态**分类**告知（见组件头注释的三态）：不是仓库 / git 不可用 /
                    其它。笼统写一句「加载失败」会让用户查错方向 —— 例如 git 没装
                    却跑去检查仓库。 */}
                <p className="text-[11.5px] leading-5 text-err">
                  {branches.reason === 'not-a-repo'
                    ? t('towerBaseNotRepo')
                    : branches.reason === 'unavailable'
                      ? t('towerBaseUnavailable')
                      : t('towerBaseLoadFailed')}
                </p>
                <button
                  onClick={() => setReload((n) => n + 1)}
                  className="rounded-full border border-line px-3 py-1 text-[12px] font-medium text-ink-soft transition hover:border-accent hover:bg-bg-hover"
                >
                  {t('towerBaseRetry')}
                </button>
              </div>
            ) : branches.branches.length === 0 ? (
              <p className="text-[11.5px] leading-5 text-ink-faint">{t('towerBaseEmpty')}</p>
            ) : (
              <Select
                value={base}
                onChange={setBase}
                aria-label={t('towerBaseTitle')}
                className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none"
              >
                {branches.branches.map((b) => (
                  <option key={b} value={b}>
                    {/* 当前分支在标签上标出来 —— 「默认选中它」的理由必须可见，
                        否则用户会以为程序随便挑了一个。 */}
                    {b === branches.current ? t('towerBaseCurrent', { branch: b }) : b}
                  </option>
                ))}
              </Select>
            )}
            {/* 游离 HEAD：没有可默认的当前分支，且引擎无法自行推断 base —— 必须显式选。 */}
            {branches?.ok && branches.current === null && (
              <p className="text-[11px] leading-4 text-warn">{t('towerBaseDetached')}</p>
            )}
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setBaseOpen(false)}
                className="rounded-full px-3 py-1 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover"
              >
                {t('towerBaseCancel')}
              </button>
              <button
                onClick={turnOn}
                disabled={busy || !canTurnOn}
                className="flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy && <BrandSpinner size={12} color="#fff" />}
                {t('towerBaseConfirm')}
              </button>
            </div>
          </div>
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
  compact = false,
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
  const maybeRefreshEngineConfigs = useChatStore((s) => s.maybeRefreshEngineConfigs);
  const agyHiddenList = useChatStore((s) => s.settings?.antigravityHiddenModels);
  const ompRpcHiddenList = useChatStore((s) => s.settings?.ompRpcHiddenModels);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const ocHiddenList = useChatStore((s) => s.settings?.opencodeHiddenModels);
  // omp-rpc 与 omp 同二进制同目录 → ModelPicker/EffortPicker 的 omp 分支一并覆盖它
  // （模型清单、off/auto+thinking[] 档位、ompCatalog 懒加载触发）。
  const isOmp = meta?.engine === 'omp-rpc';
  const isDsh = meta?.engine === 'dsh';
  const isOpencode = meta?.engine === 'opencode';
  useEffect(() => {
    if (isOmp) void loadOmpCatalog();
  }, [isOmp, loadOmpCatalog]);
  useEffect(() => {
    if (isDsh) void loadDshCatalog();
  }, [isDsh, loadDshCatalog]);
  useEffect(() => {
    if (isOpencode) void loadOpencodeCatalog();
  }, [isOpencode, loadOpencodeCatalog]);
  const ompLoading =
    isOmp && (!ompCatalog || (!uiModels?.available?.length && meta?.status !== 'closed' && meta?.status !== 'error'));
  const ocLoading =
    isOpencode && (!ocCatalog || (!uiModels?.available?.length && meta?.status !== 'closed' && meta?.status !== 'error'));
  // 思考深度（Effort）状态与数据源
  const override = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefault = useChatStore((s) => s.codexDefaultEffort);
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);

  const catalogSlugs = catalog.map((c) => c.slug);
  const current = uiModels?.current || meta?.modelId || '';
  const ompSlugs = isOmp ? (ompCatalog?.models ?? []).map((m) => m.slug) : [];
  const ocSlugs = isOpencode ? (ocCatalog?.models ?? []).map((m) => m.slug) : [];
  let rawAvailable =
    uiModels?.available.length
      ? uiModels.available
      : meta?.engine === 'codex'
        ? catalogSlugs.length
          ? catalogSlugs
          : current
            ? [current]
            : []
        : meta?.engine === 'omp-rpc'
          ? current
            ? [current]
            : []
          : ompSlugs.length
            ? current && !ompSlugs.includes(current)
              ? [current, ...ompSlugs]
              : ompSlugs
            : isOpencode
              ? ocSlugs.length
                ? current && !ocSlugs.includes(current)
                  ? [current, ...ocSlugs]
                  : ocSlugs
                : current
                  ? [current]
                  : []
              : current
                ? [current]
                : [];
  if (isOmp) {
    const runtimeSlugs = (ompCatalog?.models ?? [])
      .filter((m) => (OMP_RUNTIME_PROVIDERS as readonly string[]).includes(m.provider.toLowerCase()))
      .map((m) => m.slug);
    if (runtimeSlugs.length) {
      const merged = current && !rawAvailable.includes(current) ? [current, ...rawAvailable] : [...rawAvailable];
      for (const slug of runtimeSlugs) if (!merged.includes(slug)) merged.push(slug);
      rawAvailable = merged;
    }
  }
  const available =
    meta?.engine === 'antigravity' && agyHiddenList?.length
      ? rawAvailable.filter((m) => m === current || !agyHiddenList.includes(m))
      : meta?.engine === 'omp-rpc' && ompRpcHiddenList?.length
        ? rawAvailable.filter((m) => m === current || !ompRpcHiddenList.includes(m))
        : meta?.engine === 'opencode' && ocHiddenList?.length
          ? rawAvailable.filter((m) => m === current || !ocHiddenList.includes(m))
          : rawAvailable;
  const ompGroups = useMemo(() => {
    if (!isOmp || !ompCatalog) return null;
    const out = new Map<string, string[]>();
    for (const slug of available) {
      const entry = ompCatalog.models.find((m) => m.slug === slug);
      const pid =
        entry?.provider ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')).toLowerCase() : '');
      const list = out.get(pid) ?? [];
      list.push(slug);
      out.set(pid, list);
    }
    return out;
  }, [isOmp, ompCatalog, available]);
  const ocGroups = useMemo(() => {
    if (!isOpencode || !ocCatalog) return null;
    const out = new Map<string, string[]>();
    for (const slug of available) {
      const entry = ocCatalog.models.find((m) => m.slug === slug);
      const pname = entry?.providerName ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : 'Other');
      const list = out.get(pname) ?? [];
      list.push(slug);
      out.set(pname, list);
    }
    return out;
  }, [isOpencode, ocCatalog, available]);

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
    modelDisplayLabel(meta?.engine, id, { codexCatalog: catalog, ompCatalog, opencodeCatalog: ocCatalog, dshCatalog, kimiCatalog: uiModels?.catalog, kimiModels, claudeLabels, lang, short });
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

    // 解析新模型的思考深度合法值域与默认档。
    // domainKnown=false（目标模型的档位值域未知，如 omp-rpc 静态目录未就绪且运行时
    // 未推送）时不清不猜：清掉 override 反而丢用户选择，解析期
    // （resolveEffectiveEffort）自会按当前可用值域兜底，界面同样不会停在旧模型。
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
    meta?.engine === 'claude'
      ? [
          ...(uiModels?.available?.length
            ? CLAUDE_SUBAGENT_MODEL_SLUGS.filter((m) => uiModels.available.includes(m))
            : [...CLAUDE_SUBAGENT_MODEL_SLUGS]),
          ...(uiModels?.available?.includes('custom') ? ['custom'] : []),
        ]
      : available.filter((m) => m !== 'default');
  const subagentOptions = claudeSubagentOptions;

  const ompGroupLabel = (pid: string): string => {
    const entry = ompCatalog?.models.find((m) => m.provider === pid);
    return OMP_PROVIDER_LABELS[pid] ?? entry?.providerName ?? pid;
  };

  return (
    <div className="relative min-w-0">
      {/* 复合触发胶囊 (Compound Trigger Pill) */}
      <button
        ref={btnRef}
        onClick={() => {
          if (!open) void maybeRefreshEngineConfigs();
          setOpen(!open);
        }}
        className="group flex h-8 min-w-0 max-w-[min(280px,44vw)] cursor-pointer select-none items-center gap-2 rounded-full px-3 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      >
        <span className="min-w-0 truncate font-medium text-ink">
          {labelFor(activeId, true)}
        </span>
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
            {hoveredSlug && ocEntryOf(hoveredSlug) && (() => {
              const detail = ocEntryOf(hoveredSlug)!;
              return (
                <div className={`pointer-events-none absolute bottom-0 z-50 w-60 rounded-xl border border-line/70 bg-bg-input p-3 shadow-xl backdrop-blur-md ${align === 'left' ? 'left-full ml-2' : 'right-full mr-2'}`}>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-ui font-semibold text-ink">
                      {detail.displayName ?? detail.modelID}
                    </span>
                  </div>
                  <div className="mb-2 truncate font-mono text-[10px] text-ink-faint">
                    {detail.slug}
                  </div>
                  <div className="space-y-1 text-[10.5px] leading-4 text-ink-soft">
                    <div className="flex justify-between gap-3">
                      <span className="shrink-0 text-ink-faint">{t('ocDetailCapability')}</span>
                      <span className="min-w-0 truncate text-right">
                        {[
                          detail.toolCall && 'Tool calling',
                          detail.reasoning && 'Reasoning',
                          detail.attachment && t('ocDetailAttachment'),
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="shrink-0 text-ink-faint">{t('ocDetailIO')}</span>
                      <span className="min-w-0 truncate text-right">
                        {`${(detail.inputModalities ?? ['text']).join(',')} → ${(detail.outputModalities ?? ['text']).join(',')}`}
                      </span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="shrink-0 text-ink-faint">{t('ocDetailPrice')}</span>
                      <span className="min-w-0 truncate text-right">
                        {detail.costInput == null && detail.costOutput == null
                          ? t('ocDetailUnpriced')
                          : `In $${detail.costInput ?? '?'} · Out $${detail.costOutput ?? '?'}`}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })()}
            {/* 状态 A: 纯单体算力仪表盘 (Monolithic Dashboard View) */}
            {cardView === 'dashboard' && (
              <div className="space-y-3 p-3">
                {/* 1. 主控模型识别行（水平居中，纯净大字，无 1M 杂质，整行点击切模型） */}
                <button
                  onClick={() => setCardView('models')}
                  className="group flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-center transition hover:bg-bg-hover active:scale-[0.99]"
                >
                  <span className="shrink-0 text-accent text-[12px]">✦</span>
                  <span className="truncate text-[13.5px] font-semibold text-ink transition-colors group-hover:text-accent">
                    {labelFor(activeId)}
                  </span>
                  <ChevronRight size={13} className="shrink-0 text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />
                </button>

                {/* 2. 思考深度星尘能量舱（紧随主脑，自然延展，无嵌套小框） */}
                <HeightMorph open={!!resolved} duration={180}>
                  {resolved ? (
                    <div className="space-y-1.5 px-1 pt-0.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-ink-faint">
                          {t('effort')}
                        </span>
                        <span className="text-[12px] font-medium text-ink transition-colors duration-200">
                          {effortDisplay}
                        </span>
                      </div>
                      <div className="py-0.5">
                        <EffortSlider
                          index={resolved.index}
                          count={resolved.options.length}
                          onSelect={handleEffortSelect}
                        />
                      </div>
                      <div className="flex justify-between px-0.5 text-[10px] text-ink-faint transition-opacity duration-200">
                        {resolved.options.map((e) => (
                          <span
                            key={e}
                            className={`transition-colors duration-150 ${e === resolved.value ? 'font-semibold text-ink' : ''}`}
                          >
                            {effortItemLabel(e)}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </HeightMorph>

                {/* 3. 子代理极简幽灵行（仅在支持多代理时透出，无沉重大盒子） */}
                {(subagentEntryVisible || kimiUnifiedVisible) && (
                  <button
                    onClick={() => setCardView('subagents')}
                    className="group flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1 text-left text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px]">
                      <Users size={12} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
                      <span className="truncate">
                        {t('subagentModels')} ({kimiUnifiedVisible
                          ? ((kimiUnified?.model ?? 'inherit') === 'inherit' ? '0' : '1') + '/1'
                          : subagentSpecificCount + '/' + subagentRows.length})
                      </span>
                    </div>
                    <ChevronRight size={12} className="shrink-0 text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />
                  </button>
                )}
              </div>
            )}

            {/* 状态 B: 主模型选择列表 (Model Catalog View) */}
            {cardView === 'models' && (
              <div className="flex flex-col">
                {/* 1. 固顶吸顶导航栏（返回 + 搜索，不随列表滚动而滚出视口） */}
                <div className="flex shrink-0 items-center gap-1.5 border-b border-line/60 px-2.5 pb-2 pt-1.5">
                  <button
                    onClick={() => {
                      setCardView('dashboard');
                      setModelQuery('');
                    }}
                    className="group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-left text-ui transition hover:bg-bg-hover active:scale-[0.98]"
                  >
                    <ChevronLeft size={14} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
                    <span className="font-medium text-[12.5px] text-ink">返回</span>
                  </button>
                  {/* 仅当设置后最终可见模型数 > 8 时才透出搜索框 */}
                  {available.length > 8 ? (
                    <div className="relative min-w-0 flex-1">
                      <input
                        type="text"
                        autoFocus
                        value={modelQuery}
                        onChange={(e) => setModelQuery(e.target.value)}
                        placeholder="搜索模型…"
                        className="h-7 w-full rounded-lg border border-line/60 bg-bg pl-7 pr-6 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent/60"
                      />
                      <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-faint" />
                      {modelQuery && (
                        <button
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setModelQuery('')}
                          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="ml-auto pr-1 text-[11px] font-medium text-ink-faint">{t('model')}</span>
                  )}
                </div>

                {/* 2. 独立滚动的模型列表区 */}
                <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 py-1">
                  {(() => {
                    const mq = modelQuery.trim().toLowerCase();
                    const matches = (slug: string): boolean =>
                      !mq || slug.toLowerCase().includes(mq) || labelFor(slug).toLowerCase().includes(mq);

                    const modelRow = (m: string): JSX.Element => {
                      const entry = entryOf(m);
                      const oEntry = ompEntryOf(m);
                      const ocEntry = ocEntryOf(m);
                      const isCur = m === activeId;
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            pick(m);
                            setCardView('dashboard');
                            setModelQuery('');
                            setHoveredSlug(null);
                          }}
                          onMouseEnter={() => setHoveredSlug(m)}
                          onMouseLeave={() => setHoveredSlug((cur) => (cur === m ? null : cur))}
                          className={`group flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] transition active:scale-[0.99] ${
                            isCur
                              ? 'bg-accent-soft text-accent font-medium'
                              : 'text-ink hover:bg-bg-hover active:bg-bg-hover'
                          }`}
                        >
                          <span className="min-w-0 flex-1 truncate font-normal leading-5">{labelFor(m)}</span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {entry && (
                              <span className="flex items-center gap-1 font-mono text-[10px] text-ink-faint">
                                {entry.contextWindow ? fmtCtxWindow(entry.contextWindow) : ''}
                                {entry.inputModalities?.includes('image') && <ImageIcon size={10} />}
                              </span>
                            )}
                            {!entry && oEntry?.contextWindow ? (
                              <span className="font-mono text-[10px] text-ink-faint">{fmtCtxWindow(oEntry.contextWindow)}</span>
                            ) : null}
                            {!entry && !oEntry && ocEntry ? (
                              <span className="flex items-center gap-1 font-mono text-[10px] text-ink-faint">
                                {ocEntry.contextWindow ? fmtCtxWindow(ocEntry.contextWindow) : ''}
                                {ocEntry.inputModalities?.includes('image') && <ImageIcon size={10} />}
                              </span>
                            ) : null}
                            {isCur && <Check size={13} className="shrink-0 text-accent" strokeWidth={2.5} />}
                          </div>
                        </button>
                      );
                    };

                    if (ompGroups) {
                      const rendered = [...ompGroups.entries()]
                        .map(([pid, slugs], groupIdx) => {
                          const matchedSlugs = slugs.filter(matches);
                          if (matchedSlugs.length === 0) return null;
                          return (
                            <div key={pid} className={groupIdx > 0 ? 'mt-1.5 pt-2 border-t border-line/30' : 'pt-0.5'}>
                              <div className="flex items-center justify-between px-2.5 pb-1 pt-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span>{ompGroupLabel(pid)}</span>
                                <span className="text-[9.5px] font-normal text-ink-faint/70 tabular-nums">
                                  {matchedSlugs.length}
                                </span>
                              </div>
                              <div className="space-y-0.5">
                                {matchedSlugs.map(modelRow)}
                              </div>
                            </div>
                          );
                        })
                        .filter(Boolean);
                      if (rendered.length === 0) {
                        return <div className="px-3 py-6 text-center text-ui text-ink-faint">{t('ocNoMatch') || '无匹配模型'}</div>;
                      }
                      return <div className="space-y-0.5">{rendered}</div>;
                    }
                    if (ocGroups) {
                      const rendered = [...ocGroups.entries()]
                        .map(([pname, slugs], groupIdx) => {
                          const matchedSlugs = slugs.filter(matches);
                          if (matchedSlugs.length === 0) return null;
                          return (
                            <div key={pname} className={groupIdx > 0 ? 'mt-1.5 pt-2 border-t border-line/30' : 'pt-0.5'}>
                              <div className="flex items-center justify-between px-2.5 pb-1 pt-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
                                <span>{pname}</span>
                                <span className="text-[9.5px] font-normal text-ink-faint/70 tabular-nums">
                                  {matchedSlugs.length}
                                </span>
                              </div>
                              <div className="space-y-0.5">
                                {matchedSlugs.map(modelRow)}
                              </div>
                            </div>
                          );
                        })
                        .filter(Boolean);
                      if (rendered.length === 0) {
                        return <div className="px-3 py-6 text-center text-ui text-ink-faint">{t('ocNoMatch') || '无匹配模型'}</div>;
                      }
                      return <div className="space-y-0.5">{rendered}</div>;
                    }

                    const filteredAvailable = available.filter(matches);
                    if (filteredAvailable.length === 0) {
                      return <div className="px-3 py-6 text-center text-ui text-ink-faint">{t('ocNoMatch') || '无匹配模型'}</div>;
                    }
                    return <div className="space-y-0.5 pt-0.5">{filteredAvailable.map(modelRow)}</div>;
                  })()}
                </div>
              </div>
            )}

            {/* 状态 C: 子代理分配列表 (Subagents View) */}
            {cardView === 'subagents' && (
              <div className="flex flex-col">
                <div className="flex shrink-0 items-center gap-1.5 border-b border-line/60 px-2.5 pb-2 pt-1.5">
                  <button
                    onClick={() => {
                      setCardView('dashboard');
                      setExpandedSlug(null);
                    }}
                    className="group flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-left text-ui transition hover:bg-bg-hover active:scale-[0.98]"
                  >
                    <ChevronLeft size={14} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
                    <span className="font-medium text-[12.5px] text-ink">{t('subagentModels')}</span>
                  </button>
                  {/* 作用域 chip：一眼区分「改本对话」与「改整个引擎」（后者只读，去设置页改）。 */}
                  <span className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
                    {subagentCap?.scope === 'global' ? t('subagentScopeEngine') : t('subagentScopeSession')}
                  </span>
                </div>
                <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain px-1.5 py-1">
                {subagentConflict && (
                  <div className="mx-3 my-1 rounded-md bg-warn/10 px-2 py-1.5 text-[10.5px] leading-4 text-warn">
                    {t('subagentEnvConflict', { env: String(subagentUi?.conflictEnv ?? '') })}
                  </div>
                )}
                {/* 引擎级作用域（opencode/kimi）：这里只读 —— 该引擎的子代理模型
                    是全局的，在对话里改会静默影响全部对话，控件位置与作用域不符
                    会误导。唯一写入口是引擎设置页。 */}
                {subagentCap?.scope === 'global' && subagentEngine ? (
                  <div className="px-3 py-2">
                    <p className="mb-1.5 text-[10.5px] leading-4 text-ink-faint">
                      {t('subagentReadonlyHint', { engine: ENGINE_LABELS[subagentEngine] })}
                    </p>
                    {kimiUnifiedVisible ? (
                      <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-hover/60 px-2 py-1.5">
                        <span className="text-[11px] text-ink-soft">{t('kimiSubagentCardTitle')}</span>
                        <span className="shrink-0 font-mono text-[10.5px] text-ink">
                          {(kimiUnified?.model ?? 'inherit') === 'inherit' ? t('subagentFollowMain') : kimiUnified?.model}
                        </span>
                      </div>
                    ) : (
                      subagentRows.map((row) => (
                        <div key={row.slug} className="flex items-center justify-between gap-2 px-0.5 py-1">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="w-4 shrink-0 text-center text-[12px]">{row.icon ?? ''}</span>
                            <span className="truncate text-[11.5px] text-ink-soft">{row.displayName}</span>
                          </span>
                          <span className="min-w-0 shrink-0 truncate font-mono text-[10.5px] text-ink-faint">
                            {row.effective === 'inherit' ? subagentInheritLabel(t, subagentEngine, row.slug) : labelFor(row.effective)}
                          </span>
                        </div>
                      ))
                    )}
                    <button
                      onClick={() => {
                        // 先收起本弹层再跳设置页：留着开着会在设置页上继续盖着旧面板
                        //（同「打开受管浏览器/桌面面板」的 openControl 既有范例）。
                        setOpen(false);
                        useChatStore.getState().openSettings({ engine: subagentEngine });
                      }}
                      className="mt-1.5 flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] text-accent transition hover:bg-bg-hover"
                    >
                      {t('subagentGoEngineSettings')} <ChevronRight size={11} />
                    </button>
                  </div>
                ) : null}
                {kimiUnifiedVisible && subagentCap?.scope !== 'global' && (
                  <div className="px-1 py-1">
                    <div className="px-3 pb-1 pt-0.5">
                      <span className="block text-[10px] text-ink-faint">{t('kimiSubagentCardHint')}</span>
                    </div>
                    <DropdownItem active={(kimiUnified?.model ?? 'inherit') === 'inherit'} onClick={() => void saveSettings({ kimiSubagentModel: { model: 'inherit', force: false } })}>
                      <span className="pl-6">{t('subagentFollowMain')}</span>
                    </DropdownItem>
                    {kimiModels.filter((m) => isValidSubagentModel('kimi', m.alias)).map((m) => (
                      <DropdownItem key={m.alias} active={kimiUnified?.model === m.alias} onClick={() => void saveSettings({ kimiSubagentModel: { model: m.alias, force: false } })}>
                        <span className="pl-6">{m.alias}</span>
                      </DropdownItem>
                    ))}
                    <label className="mt-1 flex items-center gap-2 border-t border-line px-3 py-1.5">
                      <input type="checkbox" disabled={(kimiUnified?.model ?? 'inherit') === 'inherit'} checked={kimiUnified?.force === true} onChange={(e) => void saveSettings({ kimiSubagentModel: { model: kimiUnified?.model ?? 'inherit', force: e.target.checked } })} />
                      <span className="text-[11px] text-ink-soft">{t('kimiSubagentForce')}</span>
                    </label>
                  </div>
                )}
                {!kimiUnifiedVisible && subagentCap?.scope !== 'global' && subagentRows.map((row) => {
                  const expanded = expandedSlug === row.slug;
                  const value = row.effective === 'inherit' ? subagentInheritLabel(t, subagentEngine, row.slug) : labelFor(row.effective);
                  return (
                    <div key={row.slug}>
                      <button
                        disabled={subagentConflict}
                        onClick={() => setExpandedSlug(expanded ? null : row.slug)}
                        className="block w-full px-3 py-1.5 text-left transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-50"
                      >
                        <span className="flex items-center gap-2">
                          <span className="w-4 shrink-0 text-center text-[12px]">{row.icon ?? ''}</span>
                          <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{row.displayName}</span>
                          <span className="shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-soft">
                            {value}
                          </span>
                          {expanded ? <ChevronDown size={12} className="shrink-0 text-ink-faint" /> : <ChevronRight size={12} className="shrink-0 text-ink-faint" />}
                        </span>
                        <span className="mt-0.5 block truncate pl-6 text-[10px] text-ink-faint">{row.description}</span>
                      </button>
                      {expanded && !subagentConflict && (
                        <div className="pb-1">
                          {subagentOptions.map((m) => (
                            <DropdownItem key={m} active={m === row.effective} onClick={() => { if (m !== row.effective) void setSubagentModel(sessionId, row.slug, m); setExpandedSlug(null); }}>
                              <span className="pl-6">{m === 'inherit' ? subagentInheritLabel(t, subagentEngine, row.slug) : labelFor(m)}</span>
                            </DropdownItem>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
                {/* 生效说明一行：仅在「改动要等引擎重启、且本会话引擎此刻在跑」时
                    出现 —— 执行中的回合不受影响，下一条消息才用新模型。空闲时
                    不渲染（主进程已把空闲会话的引擎挂起，下次发送天然读新配置）。 */}
                {!subagentCap?.hotApply && subagentCap?.scope !== 'global' && effectBusy && (
                  <p className="border-t border-line/60 px-3 pb-1 pt-1.5 text-[10.5px] leading-4 text-ink-faint">
                    {t('subagentApplyBusyHint')}
                  </p>
                )}
                </div>
              </div>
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
  const isOpencode = meta?.engine === 'opencode';
  // omp-rpc 与 omp 同二进制同目录 → ModelPicker/EffortPicker 的 omp 分支一并覆盖它
  // （模型清单、off/auto+thinking[] 档位、ompCatalog 懒加载触发）。
  const isOmp = meta?.engine === 'omp-rpc';
  // omp-rpc 精细档来自模型目录 thinking[]，目录是懒加载的 → 此前只有设置页
  // 赛马面板会触发拉取，普通会话里 ompCatalog 恒为 null，档位退化成
  // off/auto 两档。挂载即拉（in-flight 去重 + 主进程缓存，代价低）。
  useEffect(() => {
    if (isOmp) void loadOmpCatalog();
  }, [isOmp, loadOmpCatalog]);
  const isKimi = meta?.engine === 'kimi';
  const isClaude = meta?.engine === 'claude';
  const isDsh = meta?.engine === 'dsh';
  // dsh：思考档值域 = session/modelCatalog 目录 reasoning.efforts；目录是懒加载的，
  // 启动预拉未完成的窗口期挂载即补拉（in-flight 去重 + 主进程按代次缓存）。
  useEffect(() => {
    if (isDsh) void loadDshCatalog();
  }, [isDsh, loadDshCatalog]);
  // claude：思考档 = /effort 斜杠命令的档位（low/medium/high/xhigh/max），
  // 运行时回合间热切（scripts/probe-claude-effort.mjs 实测）。未显选时展示
  // 默认 max 但不写 override（sendPromptTo 以该默认档显式下发）。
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

  if (isKimi) {
    if (!resolved) return null;
    const { value: kEffort, options: kEfforts, index: kIdx } = resolved;
    const kLabel = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
    const kSelect = (i: number): void => {
      const value = kEfforts[Math.max(0, Math.min(kEfforts.length - 1, i))]!;
      notifyEffortIfBusy(value !== kEffort);
      useChatStore.getState().setSessionEffort(sessionId, value);
    };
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
            <span>{kLabel(kEffort)}</span>
          </button>
        </>
        {menuOpen && (
          <>
            <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div style={popupStyle()} className={`z-40 rounded-2xl border border-line bg-bg-input p-4 shadow-lg ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
              <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{kLabel(kEffort)}</span>
              </div>
              <EffortSlider index={kIdx} count={kEfforts.length} onSelect={kSelect} />
              <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                {kEfforts.map((e) => (
                  <span key={e}>{kLabel(e)}</span>
                ))}
              </div>
            </div>
          </>
        )}
      </div>
    );
  }
  // omp-rpc：值域 = off/auto + 目录 thinking[] 精细档；非 reasoning 模型隐控件。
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
    const ompLabel = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
    const ompSelect = (i: number): void => {
      const value = ompEfforts[Math.max(0, Math.min(ompEfforts.length - 1, i))]!;
      notifyEffortIfBusy(value !== ompEffort);
      useChatStore.getState().setSessionEffort(sessionId, value);
    };
    return (
      <div className="relative">
        <>
          <button
            ref={btnRef}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            <span>{ompLabel(ompEffort)}</span>
          </button>
        </>
        {menuOpen && (
          <>
            <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div style={popupStyle()} className={`z-40 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
              <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{ompLabel(ompEffort)}</span>
              </div>
              <EffortSlider index={ompIdx} count={ompEfforts.length} onSelect={ompSelect} />
              <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                {ompEfforts.map((e) => (
                  <span key={e}>{ompLabel(e)}</span>
                ))}
              </div>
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
    const cLabel = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
    const cSelect = (i: number): void => {
      const value = CLAUDE_EFFORTS[Math.max(0, Math.min(CLAUDE_EFFORTS.length - 1, i))]!;
      notifyEffortIfBusy(value !== cEffort);
      useChatStore.getState().setSessionEffort(sessionId, value);
    };
    return (
      <div className="relative">
        <>
          <button
            ref={btnRef}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            <span>{cLabel(cEffort)}</span>
          </button>
        </>
        {menuOpen && (
          <>
            <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div style={popupStyle()} className={`z-40 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
              <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{cLabel(cEffort)}</span>
              </div>
              <EffortSlider index={cIdx} count={CLAUDE_EFFORTS.length} onSelect={cSelect} />
              <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                {CLAUDE_EFFORTS.map((e) => (
                  <span key={e}>{cLabel(e)}</span>
                ))}
              </div>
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
  const label = (e: string): string => (EFFORT_LABEL_KEYS[e] ? t(EFFORT_LABEL_KEYS[e]!) : e);
  // opencode 目录无默认档字段且未显选时，展示「跟随默认」而非具体档 —
  // 发送侧 explicit=false 不下发，避免把预览档强加给服务端。
  const showFollowDefault = !explicit;

  const select = (i: number): void => {
    const value = efforts[Math.max(0, Math.min(efforts.length - 1, i))]!;
    notifyEffortIfBusy(value !== effort);
    useChatStore.getState().setSessionEffort(sessionId, value);
  };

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
          <span>{showFollowDefault ? t('effortFollowDefault') : label(effort)}</span>
        </button>
      </>
      {menuOpen && (
        <>
          <div className={`fixed inset-0 z-30 ${effortLeaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
          <div style={popupStyle()} className={`z-40 rounded-[22px] border border-line/70 bg-bg-input p-4 shadow-xl ${effortLeaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
            <div className="mb-3 flex items-center">
                <span className="text-ui font-medium text-ink">{showFollowDefault ? t('effortFollowDefault') : label(effort)}</span>
            </div>
            <EffortSlider index={idx} count={efforts.length} onSelect={select} />
            <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
              {efforts.map((e) => (
                <span key={e}>{label(e)}</span>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** 4-stop slider: filled cosmic stardust track up to the thumb, dots on the rest.
 *  星尘能量轨 + 聚光 Thumb；拉满档（xhigh/max）白矮星高能爆发。 */
function EffortSlider({ index, count, onSelect }: { index: number; count: number; onSelect: (i: number) => void }): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const steps = Math.max(1, count - 1);
  const safeIndex = Math.max(0, Math.min(steps, index));
  const safeRatio = safeIndex / steps;
  const maxed = index >= steps;

  const pick = (clientX: number): void => {
    const el = trackRef.current;
    if (!el || count < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onSelect(Math.round(ratio * steps));
  };

  const animCls = isDragging ? '!transition-none' : 'transition-all duration-200 ease-out';

  return (
    <div
      ref={trackRef}
      onPointerDown={(e) => {
        setIsDragging(true);
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        pick(e.clientX);
      }}
      onPointerMove={(e) => isDragging && pick(e.clientX)}
      onPointerUp={() => setIsDragging(false)}
      onPointerCancel={() => setIsDragging(false)}
      className="relative h-7 cursor-pointer touch-none select-none"
    >
      <div className="effort-track-base absolute left-0 right-0 top-1/2 h-5 -translate-y-1/2 rounded-full" />
      <div
        className={`absolute left-0 top-1/2 h-5 -translate-y-1/2 overflow-hidden rounded-full ${animCls} ${
          maxed ? 'effort-max-fill' : 'effort-energy-fill'
        }`}
        style={{
          width: `calc(${safeRatio} * (100% - 20px) + 20px)`,
          minWidth: 20,
        }}
      >
        <div className="effort-stardust-particles absolute inset-0 opacity-40" />
      </div>
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={`${count}-${i}`}
          className={`absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
            i <= safeIndex ? (maxed ? 'effort-node-maxed' : 'effort-node-active') : 'effort-node-inactive'
          }`}
          style={{ left: `calc(${(i / steps)} * (100% - 20px) + 10px)` }}
        />
      ))}
      <span
        className={`effort-thumb absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
          maxed ? 'effort-max-thumb' : ''
        }`}
        style={{ left: `calc(${safeRatio} * (100% - 20px) + 10px)` }}
      />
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
  // 其余引擎的压缩确实会开回合：claude / omp-rpc 的 `compact()` → `prompt('/compact')`
  // 置 `promptActive` + 发 `session.status running`（ClaudeAdapter.ts:897,907 /
  // OmpRpcAdapter 同款 running 帧），codex / kimi 亦有 running 帧 —— 对它们 `busy` 分支本就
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

/** GoalBar 计时锚点台账（模块级，按 sessionId）—— 引擎只在结算点（回合边界/
 *  goal 工具调用）推 timeUsedSeconds，两次推送间本地墙钟外推。放模块级而非
 *  组件 ref：切会话回来组件重挂载时 ref 归零、基线被重置成最后一次快照旧值，
 *  长回合（引擎中途不推送）表现为计时回跳「超过 N 分钟显示不出来」。 */
const goalClockLedger = new Map<string, { objective: string; src: number; at: number; shown: number; clock?: GoalClock }>();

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
    if (!goal) goalClockLedger.delete(sessionId);
  }, [sessionId, goal]);

  // codex 同款：plan 模式激活时隐藏 goal 状态（二者互斥）。
  if (!goal || isPlan) return null;

  // 换了目标 = 新 goal，单调保护归零；快照值变化 → 重置外推基线。
  // dsh 走**绝对时刻 + 暂停感知**（createdAtMs/updatedAtMs）：重挂载不再从 0 重计，
  // 且「暂停→继续」不把暂停时长算进读数（见 @shared/goalDuration）。其余引擎无这些
  // 字段，维持原「引擎已耗时 + 墙钟外推」。
  let entry = goalClockLedger.get(sessionId);
  if (!entry || entry.objective !== goal.objective) {
    entry = { objective: goal.objective, src: goal.timeUsedSeconds, at: Date.now(), shown: 0, clock: undefined };
  } else if (entry.src !== goal.timeUsedSeconds) {
    entry = { ...entry, src: goal.timeUsedSeconds, at: Date.now() };
  }
  const adv = advanceGoalClock(entry.clock, goal);
  if (adv.seconds !== null) {
    // 绝对锚点轨：advanceGoalClock 自带 fresh 重置与单调保护，直接采信。
    entry.clock = adv.clock ?? undefined;
    entry.shown = adv.seconds;
  } else {
    const extrapolated =
      goal.status === 'active'
        ? entry.src + Math.floor((Date.now() - entry.at) / 1000)
        : goal.timeUsedSeconds;
    entry.shown = Math.max(entry.shown, extrapolated);
  }
  goalClockLedger.set(sessionId, entry);
  const displaySeconds = entry.shown;

  const paused = goal.status === 'paused';
  // 轮次进度（dsh / claude）：引擎侧自动续跑的**第几轮**。
  //   · dsh 有 maxGoalRounds → 主行「第 N 轮」、上限进 tip；
  //   · claude 来自 active_goal.iterations（通常无上限）→ 同样显示当前轮；
  //   · codex/kimi/agy 无此字段 → null，展示退回 tokens 口径。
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
  // （如 agy 切号/充值后 relaunch），沿用原控制面。
  const claudeBlockedTerminal = meta?.engine === 'claude' && goal.status === 'blocked';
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
    <div className="border-b border-line bg-bg-panel">
      <div className="flex items-baseline gap-2 px-3 py-1.5 text-[12px]">
        {/* 计数 tip 按引擎口径：dsh 只给轮次（不给 token 计量），其余引擎给 tokens/预算。
            两者互斥——dsh 的 tokensUsed 恒 0，挂 token tip 会显示「已用 0 tokens」。 */}
        {goalRounds ? (
          <Tip content={goalRounds.max === undefined ? goalTokenTip : t('goalRoundTip', { n: goalRounds.started, m: goalRounds.max })} side="bottom">
            <span className="inline-flex shrink-0 self-center">
              <Target size={12} className={goal.status === 'active' ? 'text-accent' : 'text-ink-faint'} />
            </span>
          </Tip>
        ) : (
          <Tip content={goalTokenTip} side="bottom">
            <span className="inline-flex shrink-0 self-center">
              <Target size={12} className={goal.status === 'active' ? 'text-accent' : 'text-ink-faint'} />
            </span>
          </Tip>
        )}
        <span className="shrink-0 font-medium leading-[19px] text-ink">{statusLabel}</span>
        {/* 轮次进度（dsh）：续跑轮次是它的唯一进度语义，直接进主行。 */}
        {goalRounds && (
          <span className="shrink-0 font-sans text-[11px] leading-[19px] tabular-nums text-ink-soft">
            {goalRounds.label}
          </span>
        )}
        <Tip content={cleanGoalObjective(goal.objective)} side="bottom">
          <span className="min-w-0 flex-1 truncate leading-[19px] text-ink-soft">
            {cleanGoalObjective(goal.objective)}
          </span>
        </Tip>
        <span
          className="shrink-0 min-w-[4.2rem] text-right font-mono text-[11px] leading-[19px] tabular-nums text-ink-faint"
        >
          {fmtElapsedClock(displaySeconds * 1000)}
        </span>
        {!terminalGoal && (paused ? (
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
      </div>
      {/* 引擎自报的「上次评估未通过」原因（claude active_goal.last_reason）：
          只在 active 时存在，属于「还在推进」的状态说明，不是 blocked 终态。
          单行截断 + Tip 看全文，避免长原因把输入区顶高。 */}
      {goal.lastReason && (
        <div className="flex items-center gap-1 px-3 pb-1.5 text-[11px] leading-[16px] text-ink-faint">
          <CircleAlert size={11} className="shrink-0" />
          <span className="shrink-0">{t('goalLastReasonLabel')}</span>
          <Tip content={goal.lastReason} side="bottom" onlyOverflow delay={500}>
            <span className="min-w-0 flex-1 truncate">{goal.lastReason}</span>
          </Tip>
        </div>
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

/** 清除 Goal 确认弹窗 —— 清除不可逆（objective 与用量计数丢失），且「清除
 *  ≠ 停止任务」：引擎只是回合结束后不再自动续跑，当前回合照常跑完；执行中
 *  额外给「同时停止当前回合」选项（默认勾选，先停回合再清 goal，复用停止
 *  按钮的 cancelSession —— 它内部会先暂停 goal 防引擎中断后自动续跑）。 */
function GoalDeleteDialog({
  open,
  sessionId,
  objective,
  busy,
  onClose,
}: {
  open: boolean;
  sessionId: string;
  objective: string;
  busy: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  const [alsoStop, setAlsoStop] = useState(true);
  const [pending, setPending] = useState(false);
  useEscClose(open, onClose);
  if (!mounted) return null;

  const confirm = (): void => {
    if (pending) return;
    setPending(true);
    void (async () => {
      const s = useChatStore.getState();
      // 停止只看真实可停状态（回合在跑）；勾选时回合可能刚好已结束 → 重查。
      const m = s.sessions.find((x) => x.id === sessionId);
      const stillBusy = m?.status === 'running' || m?.status === 'awaiting' || !!s.sending[sessionId];
      // 先停回合再清 goal：反过来先清的话 cancel 内部暂停 goal 会扑空报警告。
      // 两个 action 内部各自捕获并公告错误，不抛出。
      if (alsoStop && stillBusy) await s.cancelSession(sessionId);
      await s.controlGoal('clear');
      setPending(false);
      onClose();
    })();
  };

  return (
    <ColumnOverlay z="z-40" className="flex items-center justify-center bg-transparent" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className={`w-[420px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}>
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <Target size={15} className="text-accent" />
          {t('goalDeleteTitle')}
        </div>
        <Tip content={objective} side="bottom">
          <div className="mb-3 truncate rounded-lg bg-bg-panel px-3 py-2 text-[12px] text-ink-soft">
            {objective}
          </div>
        </Tip>
        <p className="mb-4 text-ui leading-6 text-ink-soft">{t('goalDeleteBody')}</p>
        {busy && (
          <label className="mb-4 flex items-center gap-2 text-ui text-ink-soft">
            <input type="checkbox" checked={alsoStop} onChange={(e) => setAlsoStop(e.target.checked)} />
            {t('goalDeleteStopAlso')}
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button
            onClick={confirm}
            disabled={pending}
            className="flex items-center gap-1.5 rounded-lg bg-err px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {pending && <BrandSpinner size={12} color="#fff" />}
            {t('goalDeleteConfirm')}
          </button>
        </div>
      </div>
    </ColumnOverlay>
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
  const blockedCls = blocked ? ' opacity-45 cursor-not-allowed' : '';
  const item =
    'flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover';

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

  // 3. Permission
  const permUi = useChatStore((s) => s.ui[sessionId]);
  const currentPerm: PermissionMode = permUi?.modes.current ?? 'default';
  const effectBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const setMode = useChatStore((s) => s.setMode);
  const isAgy = meta?.engine === 'antigravity';
  const cyclePermission = (): void => {
    const opts: PermissionMode[] = isAgy ? ['auto', 'yolo'] : ['default', 'auto', 'yolo'];
    const idx = opts.indexOf(currentPerm);
    const next = opts[(idx + 1) % opts.length] as PermissionMode;
    if (effectBusy && next !== currentPerm) {
      useChatStore.getState().raiseSettingEffectNotice(meta?.engine, 'permission');
    }
    void setMode(next);
  };
  const CurrentPermIcon = PERM_ICONS[currentPerm];

  // 4. Goal
  const goalOn = goalMode || goalActive;

  // 活跃状态判定：如果收进加号菜单的模式中有处于生效中的，加号按钮挂金色微点提示
  const raceActive = unfinishedRaces.length > 0;
  const hasActiveCollapsed =
    (hidePlan && isPlan) ||
    (hideSwarm && swarmOn) ||
    (hideRace && raceActive) ||
    (hideGoal && goalOn);
  // Plan 行可见性：引擎级无 Plan 轴（`planModeEngineSupported(meta.engine)` === false，如
  // omp-rpc）→ 不进菜单，也不占 hasAnyCollapsed（否则会留一条空分割线）。dsh 恒可见
  // （置灰与否由 planSupported prop 决定，行为不变）。
  const planEngineSupported = meta ? planModeEngineSupported(meta.engine) : false;
  const planVisible = hidePlan && planEngineSupported;
  const hasAnyCollapsed =
    hideGoal || hideRace || hideSwarm || hidePermission || planVisible;
  return (
    <div className={`relative ${className ?? ''}`}>
      <Tip content={t('addMenu')}>
        <button
          onClick={() => setOpen(!open)}
          disabled={disabled}
          className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition ${disabled ? 'cursor-not-allowed text-ink-faint opacity-50' : open ? 'bg-bg-hover text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
        >
          <Plus size={14} />
          {hasActiveCollapsed && (
            <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-accent pointer-events-none" />
          )}
        </button>
      </Tip>
      {menuOpen && !disabled && (
        <Dropdown onClose={() => setOpen(false)} leaving={leaving}>
          <button
            onClick={() => {
              setOpen(false);
              onPickFiles();
            }}
            className={item}
          >
            <Paperclip size={13} className="text-ink-faint" />
            {t('addFiles')}
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onExpand();
            }}
            className={item}
          >
            <Maximize2 size={13} className="text-ink-faint" />
            {t('expandInput')}
          </button>
          <Tip content={blockedHint} disabled={!blockedHint}>
            <button onClick={() => openControl('browser')} className={item + blockedCls}>
              <Globe size={13} className="text-ink-faint" />
              {t('browserControl')}
            </button>
          </Tip>
          <Tip content={blockedHint} disabled={!blockedHint}>
            <button onClick={() => openControl('computer')} className={item + blockedCls}>
              <Monitor size={13} className="text-ink-faint" />
              {t('computerControl')}
            </button>
          </Tip>

          {/* 当有任意模式开关从底栏收起时，在此呈现分割线并逐项渲染收起的项 */}
          {hasAnyCollapsed && (
            <>
              <div className="my-1 border-t border-line" />

              {/* Plan 进菜单 */}
              {planVisible && (
                <Tip content={!planSupported ? t('planUnsupportedDsh') : undefined} disabled={planSupported}>
                  <button
                    onClick={() => {
                      setOpen(false);
                      onTogglePlan?.();
                    }}
                    disabled={!planSupported}
                    className={`${item} justify-between ${!planSupported ? 'opacity-45 cursor-not-allowed' : ''}`}
                  >
                    <span className="flex items-center gap-2">
                      <ClipboardList size={13} className={isPlan ? 'text-accent' : 'text-ink-faint'} />
                      <span>{t('modePlan')}</span>
                    </span>
                    {isPlan && (
                      <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                        ON
                      </span>
                    )}
                  </button>
                </Tip>
              )}

              {/* Permission 进菜单 */}
              {hidePermission && (
                <button
                  onClick={cyclePermission}
                  className={`${item} justify-between`}
                >
                  <span className="flex items-center gap-2">
                    <CurrentPermIcon size={13} className={PERM_ICON_TINTS[currentPerm]} />
                    <span>{t('permission')}</span>
                  </span>
                  <span className="text-[11px] font-medium text-ink-soft">
                    {t(PERM_LABEL_KEYS[currentPerm])}
                  </span>
                </button>
              )}

              {/* Swarm 进菜单（仅 kimi KAP 原生面） */}
              {hideSwarm && swarmCapable && (
                <button
                  onClick={() => {
                    setOpen(false);
                    toggleSwarm();
                  }}
                  className={`${item} justify-between`}
                >
                  <span className="flex items-center gap-2">
                    <Zap size={13} className={swarmOn ? 'text-accent' : 'text-ink-faint'} fill={swarmOn ? 'currentColor' : 'none'} />
                    <span>Swarm</span>
                  </span>
                  {swarmOn && (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      ON
                    </span>
                  )}
                </button>
              )}

              {/* Race 进菜单 */}
              {hideRace && (
                <button
                  onClick={() => {
                    setOpen(false);
                    handleRace();
                  }}
                  className={`${item} justify-between`}
                >
                  <span className="flex items-center gap-2">
                    <RaceHorse size={14} className={raceRunning ? 'text-accent' : 'text-ink-faint'} />
                    <span>{t('composerRaceMenu')}</span>
                  </span>
                  {raceRunning ? (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      {t('statusRunning')}
                    </span>
                  ) : unfinishedRaces.length > 0 ? (
                    <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                      {t('interrupted')}
                    </span>
                  ) : null}
                </button>
              )}

              {/* Goal 进菜单（引擎不支持原生 Goal 时整体隐藏，与底栏同闸口） */}
              {hideGoal && goalCapable && (
                <button
                  onClick={() => {
                    setOpen(false);
                    onToggleGoal?.();
                  }}
                  className={`${item} justify-between`}
                >
                  <span className="flex items-center gap-2">
                    <Target size={13} className={goalOn ? 'text-accent' : 'text-ink-faint'} />
                    <span>{t('goalSet')}</span>
                  </span>
                  {goalOn && (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      ON
                    </span>
                  )}
                </button>
              )}

            </>
          )}
        </Dropdown>
      )}
    </div>
  );
}

// ----------------------------------------------------------- expand modal

function ExpandDialog({
  value,
  caret = null,
  images,
  onChange,
  onSend,
  onClose,
  onOpenImage,
  onRemoveImage,
  onPasteImages,
  onDropFiles,
}: {
  value: string;
  /** 打开瞬间原输入框的光标偏移（排除胶囊文本的纯文本坐标系；null = 无落点）。 */
  caret?: number | null;
  /** 图片草稿（与主输入框同一份 state；就地呈现在编辑区卡片内部顶端）。 */
  images: Attachment[];
  onChange: (v: string) => void;
  onSend: () => void;
  onClose: () => void;
  /** 点缩略图 → 灯箱（索引即本行序号，多图可左右切换）。 */
  onOpenImage: (index: number) => void;
  /** 移除单张草稿（撤销预览 URL 与出列由调用方统一处理）。 */
  onRemoveImage: (path: string) => void;
  /** 剪贴板图片（Ctrl+V）：返回 true = 已处理，调用方阻止默认粘贴。 */
  onPasteImages: (items: DataTransferItem[]) => boolean;
  /** 拖入 / 选中的文件（图片进附件，其余插行内胶囊）。 */
  onDropFiles: (files: File[]) => void;
}): JSX.Element {
  const t = useT();
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // 挂载时把光标落到原输入框的落点（缺省/越界 → 末尾）：layout 阶段执行，
  // 先于绘制、与 autoFocus 同一提交，改掉 textarea 挂载「光标恒在开头」的
  // 默认行为；只跑一次，之后用户打字不再被重置。
  const caretAtMount = useRef(caret);
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    // autoFocus 已在同一提交内聚焦（子节点先于本 layout effect）；这里再 focus
    // 一次是幂等兜底：万一聚焦排在后面，先拿到焦点也能保证落点不被覆盖回开头。
    ta.focus();
    const len = ta.value.length;
    const c = caretAtMount.current;
    const pos = c == null || c < 0 || c > len ? len : c;
    ta.setSelectionRange(pos, pos);
  }, []);
  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失大输入框里填了一半的内容） */
    <ColumnOverlay z="z-40" className="flex items-center justify-center bg-transparent">
      <div
        onClick={(e) => e.stopPropagation()}
        onDrop={(e) => {
          e.preventDefault();
          const files = Array.from(e.dataTransfer.files);
          if (files.length) onDropFiles(files);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }}
        className="flex h-[70vh] w-[760px] max-w-full flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl modal-scale-in"
      >
        <div className="mb-3 flex items-center justify-between">
          <span className="text-sm font-semibold">{t('longInputTitle')}</span>
          <button onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink">
            <X size={16} />
          </button>
        </div>
        {/* 编辑区卡片：图片草稿行钉在卡片内部顶端（与主输入卡同构：缩略图 56px、
            自适应换行），textarea 铺满卡片剩余高度，附件栏不随长文滚动滚走。 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-bg-input transition focus-within:border-accent">
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pb-0.5 pt-3">
              {images.map((a, i) => (
                <ImageThumb
                  key={a.path}
                  att={a}
                  onOpen={() => onOpenImage(i)}
                  onRemove={() => onRemoveImage(a.path)}
                />
              ))}
            </div>
          )}
          <textarea
            ref={taRef}
            autoFocus
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onPaste={(e) => {
              if (onPasteImages(Array.from(e.clipboardData?.items ?? []))) e.preventDefault();
            }}
            className={`no-scrollbar min-h-0 flex-1 resize-none bg-transparent px-4 pb-3 text-body leading-6 outline-none ${images.length > 0 ? 'pt-1.5' : 'pt-3'}`}
          />
        </div>
        <div className="mt-3 flex items-center justify-between gap-2">
          {/* 图片入口：弹窗遮住主输入卡的拖拽区后，仍需可发现的加图通道
              （拖拽与 Ctrl+V 之外）。非图片文件不入此口——行内胶囊在主输入卡里，
              弹窗期间插进去用户看不见。 */}
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              if (list.length) onDropFiles(list);
              e.target.value = '';
            }}
          />
          <Tip content={t('addImage')}>
            <button
              onClick={() => fileRef.current?.click()}
              aria-label={t('addImage')}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <ImageIcon size={15} />
            </button>
          </Tip>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
              {t('close')}
            </button>
            <button
              onClick={onSend}
              disabled={!value.trim() && images.length === 0}
              className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
            >
              {t('send')}
            </button>
          </div>
        </div>
      </div>
    </ColumnOverlay>
  );
}

// ------------------------------------------------------------- primitives

function IconBtn({
  title,
  onClick,
  children,
  disabled = false,
}: {
  title: string;
  onClick: () => void;
  children: React.ReactNode;
  /** 在途禁用（GoalBar 的暂停/继续在途闩用）。 */
  disabled?: boolean;
}): JSX.Element {
  return (
    <Tip content={title}>
      <button
        onClick={onClick}
        disabled={disabled}
        aria-label={title}
        className="flex items-center justify-center self-center rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-ink-faint"
      >
        {children}
      </button>
    </Tip>
  );
}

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
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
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

function DropdownItem({
  children,
  active,
  onClick,
  onMouseEnter,
  onMouseLeave,
}: {
  children: React.ReactNode;
  active: boolean;
  onClick: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}): JSX.Element {
  return (
    <button
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={`block w-full px-3 py-1.5 text-left text-ui transition hover:bg-bg-hover ${active ? 'font-semibold text-accent' : 'text-ink'}`}
    >
      {children}
    </button>
  );
}
