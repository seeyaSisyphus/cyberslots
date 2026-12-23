/**
 * SubagentTranscript — 子代理「自己的对话」视图（展开即像主对话一样读）。
 *
 * 数据链路：适配层把子代理的过程流按条目下发（SubagentTranscriptEntry）→
 * chatStore 按 seq 合并成完整转录 → 本组件用 `@shared/subagentTranscript`
 * 还原成消息流 → 走与主对话同一条 `@shared/turnFold` 分组/折叠规则
 * （buildStream 的连续活动分组、collapseSnapshotRuns 的同签名快照 `×N`、
 * foldFinishedTurns 的 `Worked for`）。
 *
 * 视觉刻意与主对话同构：思考块开合、按类别计数的活动组摘要（同源
 * `@shared/toolPresentation`）、工具行展开看输出、正文 markdown —— 直接复用
 * `./stream/leaves/*` 的宿主叶子（与主对话同一实现），不新造第二套风格。
 *
 * 两种承载：
 *  - `SubagentTranscript`：卡内就地展开（限高内滚，进行中贴底跟随）；
 *  - `SubagentTranscriptModal`：⤢ 全屏模态（Esc / 点遮罩 / ✕ 关闭，复刻 RaceView.LaneZoom
 *    的遮罩壳）。**内容只读**；后台子代理运行中时 header 提供「停止」生命周期动作
 *    （与内容编辑无关，见契约 343 的措辞）。
 *
 * 过程流本体（条目分派 / 尾部窗口 / 贴底）已搬至桌面流内核 `./stream/TranscriptItem`
 * 与 `./stream/TranscriptPane`；本文件保留公开 API 名、卡内分段块（任务书/结果摘要）
 * 与大窗壳，并在调用点把宿主叶子注入内核（内核不得 import MessageItem，设计 §3.5）。
 */
import { useMemo, type ReactNode } from 'react';
import { Square, X } from 'lucide-react';

import type { SubagentTranscriptEntry, WorkflowAgentState } from '@shared/types';
import {
  resolveSubagentResultSummary,
  shouldRenderSubagentResult,
  SUBAGENT_TRANSCRIPT_WINDOW,
} from '@shared/subagentTranscript';
import { STANDARD_FOLD_DEFAULTS_DESKTOP } from '@shared/transcriptFold';
import { BrandSpinner } from './brand';
import type { LayerScope } from '../layers/layerStore';
import { useResolvedLayerScope } from '../layers/LayerScope';
import OverlaySurface, { type OverlaySurfaceMode } from './OverlaySurface';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { SubagentStats } from './SubagentStats';
import { SubagentResultSectionView } from './SubagentResultSection';
import { AgentStateBadge } from './stream/AgentStateBadge';
import { Collapsible } from './stream/leaves/Collapsible';
import { EditCard } from './stream/leaves/EditCard';
import { MdCode } from './stream/leaves/MdCode';
import { ShellCard } from './stream/leaves/ShellCard';
import { SnapshotRun } from './stream/leaves/SnapshotRun';
import { StreamFoldContext } from './stream/StreamFoldContext';
import { ThinkingBlock } from './stream/leaves/ThinkingBlock';
import { ToolLine } from './stream/leaves/ToolLine';
import { UserBubble } from './stream/leaves/UserBubble';
import { type TranscriptLeaves } from './stream/TranscriptItem';
import { TranscriptPane, type TranscriptPaneProps } from './stream/TranscriptPane';
import { ACTIVITY_RAIL_AXIS_CLASS } from './RowIconSlot';
import { useT } from '../i18n';
import { useLayerTransition } from '../layers/useLayerTransition';
import { MOTION_MODAL } from '../lib/motionTokens';

/**
 * 条目层尾部窗口宽度 —— **显示层**刀口：不改数据、不删内容，只决定哪些条目
 * 「此刻」进 DOM（往上点几次后与全量渲染逐条等同）。
 *
 * 值本身已**下沉到 `@shared/subagentTranscript`**（`SUBAGENT_TRANSCRIPT_WINDOW`，
 * 双端唯一真源；依据见那边的注释）。这里保留同名别名只为不破坏既有导入面
 * （本文件单测直接从本模块 import）—— **不要再把数字写回来**，`engineParity` 的
 * `deny.local-transcript-window` 规则会拦下。
 */
export const TRANSCRIPT_ITEM_WINDOW = SUBAGENT_TRANSCRIPT_WINDOW;

/** 转录 → 渲染项（分组 + 已结束段折叠）。本体随过程流搬至 `./stream/TranscriptPane`；
 *  旧位置保留 re-export 维持公开 API（设计 §4.5）。 */
export { buildTranscriptItems } from './stream/TranscriptPane';

/** 宿主叶子注入：内核按设计 §3.5 不得 import `MessageItem`，由本壳在调用点绑定。
 *  模块级常量，引用稳定（不触发内核重渲染）。 */
const TRANSCRIPT_LEAVES: TranscriptLeaves = { Collapsible, EditCard, ShellCard, SnapshotRun, ThinkingBlock, ToolLine, UserBubble };

/** 过程流本体（供卡内与模态共用的内层，自身不设外框）。
 *  公开名与 props 逐字保留；本体在 `./stream/TranscriptPane`，这里只把宿主叶子
 *  绑定后传入（设计 R-06：跨层依赖一律 props 注入，不把 MessageItem 带回内核）。 */
export function SubagentTranscriptBody(props: TranscriptPaneProps): JSX.Element | null {
  // 子代理转录固定标准折叠档：卡内与大窗都挂在 MessageList 之下，必须显式重置，
  // 否则会继承主对话的「详细过程」默认值（契约 670：转录侧不跟随主对话策略）。
  return (
    <StreamFoldContext.Provider value={STANDARD_FOLD_DEFAULTS_DESKTOP}>
      <TranscriptPane {...props} leaves={TRANSCRIPT_LEAVES} />
    </StreamFoldContext.Provider>
  );
}

/** 子代理卡的分段块（任务书 / 结果摘要共用）：标签 + markdown 正文 + 左缘强调条 ——
 *  「结论 ≠ 过程」的视觉分层；限高滚动由用户自己翻。与手机端 SubagentResultSummary 同口径。
 *
 *  外壳（标签 / 段级 chrome）已下沉 `@shared-ui/components/SubagentResultSectionView`
 *  （经本目录 `./SubagentResultSection` 薄包装器引用）；本函数保留公开名与 `bare` 档，
 *  只做端内注入：`MdRender`（markdown 唯一壳，带桌面正文容器的 `.md-body.max-h-60` 与
 *  左缘强调条）。正文直接全文渲染，不再按字符阈值默认收起。 */
export function SubagentSection({
  label,
  text,
  sessionId,
  bare,
}: {
  label: string;
  text: string;
  sessionId: string;
  /** 去掉外层面板 chrome（`border-t`/`bg-bg-panel`/padding）：供**已自带同类容器**的旧卡
   *  摘要复用本件（避免双层 padding/border）。只为「不留第二份手写 markdown 块」而存在。
   *  左缘口径：`bare` 时内容左缘恒等于**父容器内容左缘**（父级已给过 padding，段不能再
   *  自带 `px-3`，否则比同卡过程流缩进一格）；非 `bare` 时自带卡级 chrome（`px-3` 与卡
   *  头按钮同列）。用户 2026-09-26 截图裁决的正是前者。 */
  bare?: boolean;
}): JSX.Element {
  return (
    <SubagentResultSectionView
      label={label}
      text={text}
      chromeClassName={bare ? undefined : 'border-t border-line bg-bg-panel px-3 py-2'}
      labelClassName="text-[10px]"
      /* 左缘强调条与上方 14px 行图标插槽中心同轴（`ml-[6px]`：2px 边框中心 = 7px，
         正文再 `pl-3.5` 与行文本左缘贯通，与主对话/手机端手风琴同款口径）。
         容器类名（含 `.md-body`）必须留在端内：既有锚点按 `.md-body.max-h-60` 定位，
         且移动端正文容器不带 `md-body`（由注入的 `Md` 自带），两端不统一。 */
      renderMarkdown={(body) => (
        <MdRender
          text={body}
          className={`md-body max-h-60 overflow-auto ${ACTIVITY_RAIL_AXIS_CLASS} border-accent/40`}
          sessionId={sessionId}
          code={(props) => <MdCode {...props} sessionId={sessionId} />}
          a={(props) => <MdLink {...props} sessionId={sessionId} />}
        />
      )}
    />
  );
}

export { SubagentStats };

/** 卡内就地展开：限高内滚。 */
export function SubagentTranscript({
  entries,
  closed,
  maxHeight = 320,
  taskPrompt,
  taskPromptTruncated,
  summary,
  stats,
  allowStructuredOutputFallback = false,
  sessionId,
}: {
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  maxHeight?: number;
  /** 派发任务书（流首 user 气泡、恒定置顶；与任务书同文本的 summary 不重复出「结果摘要」段）。 */
  taskPrompt?: string;
  /** 任务书被截断（数据层标记）：气泡上方小字如实提示。 */
  taskPromptTruncated?: boolean;
  summary?: string;
  /** 三维性能指标：**有转录时同样呈现**（AGENTS.md 契约 29），与转录同属「过程区」。 */
  stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
  /** 是否在无显式 summary 时回落提取最后一次成功的 `structured_output`。
   *  默认 false：卡内宿主（TaskCard）会在兄弟位置单独渲染结果段，默认回落会造成双「结果」段。 */
  allowStructuredOutputFallback?: boolean;
  /** 行内代码/链接的文件预览通道（与卡内摘要段同口径；必填以免漏传静默退化）。 */
  sessionId: string;
}): JSX.Element | null {
  const t = useT();
  const hasContent = Boolean(entries.length || taskPrompt || stats);
  const effectiveSummary = useMemo(
    () => (hasContent && allowStructuredOutputFallback ? resolveSubagentResultSummary(summary, entries) : summary),
    [hasContent, allowStructuredOutputFallback, summary, entries],
  );
  /* 调用方（MessageItem 的「有转录或仅有任务书」支）保证了转录或任务书至少其一非空；
     `stats` 单独在条件里只是防御性的（本件在无转录/无任务书时也接受只带 stats 的调用，
     不致 null 掉用量）。 */
  if (!hasContent) return null;
  return (
    /* **过程区容器**：本区唯一的入口分隔线在此（`border-t`），stats 与转录同属
       「过程」，区内一律不画线（2026-09-27 分隔线收敛；旧实现 stats 与转录各画一条，
       与结果摘要顶边叠成三根连排横线）。 */
    <div className="border-t border-line bg-bg-panel px-3 py-2">
      {stats && (
        <div className="mb-2">
          <SubagentStats stats={stats} />
        </div>
      )}
      <SubagentTranscriptBody
        entries={entries}
        closed={closed}
        style={{ maxHeight }}
        /* 任务书走 user 气泡（与主对话同款，readOnly），不再走 SubagentSection ——
           气泡自身已与过程流同列。结果摘要段仍走 `bare`：本容器已自带 border-t / bg /
           px-3，段再叠一层 chrome 就是「双分隔线 + 多缩进一格」；结果摘要在流末，它需要
           的分隔线由 wrapper 补（本容器那层不重复用）。 */
        taskPrompt={taskPrompt}
        taskPromptTruncated={taskPromptTruncated}
        sessionId={sessionId}
        after={
          /* 卡内没有回执信息（回执判断在 `TaskCard` 外层）→ 传 `receipt: undefined`，
             逐字保持既有行为；三处同源判据见 `@shared/subagentTranscript`。 */
          shouldRenderSubagentResult({ summary: effectiveSummary, taskPrompt, entries, receipt: undefined, statsPresent: Boolean(stats) }) ? (
            <div className="border-t border-line pt-2">
              <SubagentSection bare label={t('subagentResult')} text={effectiveSummary!} sessionId={sessionId} />
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

// 子代理状态徽标已搬至 `./stream/AgentStateBadge`（桌面流内核，唯一实现）——
// 调用点仍以 `status &&` 守「状态未知不挂徽标」。

/** ⤢ 全屏模态（Esc / 点遮罩 / ✕ 关闭）。**内容只读**；后台子代理运行中时
 *  header 额外提供「停止」生命周期动作（不是内容编辑，见契约 343）。
 *  渲染必须走 `ColumnOverlay`：dock「网页」tab 的原生 WebContentsView 恒在
 *  HTML 之上，裸 `fixed inset-0` 伸进其区域会被盖住（用户报障：展开执行过程
 *  被内置浏览器挡住）；portal 进会话列后浮层与原生 view 物理不重叠。 */
export function SubagentTranscriptModal({
  open,
  title,
  name,
  status,
  fallbackSettled = false,
  entries,
  closed,
  taskPrompt,
  taskPromptTruncated,
  summary,
  allowStructuredOutputFallback = true,
  receipt,
  statsPresent,
  sessionId,
  notice,
  canCancel,
  cancelBusy,
  onCancel,
  fallbackScope,
  modeOverride,
  source = 'subagent.transcript',
  bodyOverride,
  onClose,
}: {
  open: boolean;
  title: string;
  /** 引擎侧同级唯一子代理名（dsh catalog v3；旧引擎/历史卡缺省）—— header 身份徽标。 */
  name?: string;
  /** 被查看子代理的实时状态：header 徽标的数据源（缺省不挂徽标，不猜状态）。 */
  status?: WorkflowAgentState;
  fallbackSettled?: boolean;
  entries: readonly SubagentTranscriptEntry[];
  closed: boolean;
  /** 派发任务书 / 收卡摘要：放大视图里与卡片同款分段（任务在最前、结果摘要在最后）。 */
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  summary?: string;
  /** 无显式 summary 时是否回落提取最后一次成功的 `structured_output`（大窗默认 true；
   *  宿主显式抑制 summary 或处于等待态时必须传 false，避免穿透或绕过等待门禁）。 */
  allowStructuredOutputFallback?: boolean;
  /** 派发回执卡标记：回执文案不是结论，不得被等价去重抑制（与卡内 `!receipt` 同款）。 */
  receipt?: boolean;
  /** 卡上是否已带结构化用量统计（控制 `<usage>` 尾注去重剥离）。 */
  statsPresent?: boolean;
  sessionId: string;
  /** 降级/不可得说明（契约 225）：模态内如实呈现，勿被模态遮罩吞掉。 */
  notice?: string;
  /** 单独停止（仅后台运行态）：能力由数据在场判定（卡上有引擎侧 ids），
   *  不按引擎名硬编码；前台子代理跟回合停，不显示。 */
  canCancel?: boolean;
  cancelBusy?: boolean;
  onCancel?: () => void;
  fallbackScope?: LayerScope;
  /** 从 window 作用域弹层（如 WorkflowRail 全景大窗）内打开时显式提升至 window 宿主，防止被外层遮盖。 */
  modeOverride?: OverlaySurfaceMode;
  source?: string;
  /** 可选自定义主体（替换 SubagentTranscriptBody）：供批量成员选择与无转录旧卡摘要复用同一大窗壳。 */
  bodyOverride?: ReactNode;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  const placement = useResolvedLayerScope('column', fallbackScope);
  const effectiveSummary = useMemo(
    () => (mounted && allowStructuredOutputFallback ? resolveSubagentResultSummary(summary, entries) : summary),
    [mounted, allowStructuredOutputFallback, summary, entries],
  );
  if (!mounted) return null;
  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';
  // column 宿位于 ChatView 标题栏下方，顶缘贴齐内容区上缘（pt-0）防底部横条漏出正文的同心隙；
  // window 宿（如总控台）直达窗顶 y=0，保留 p-4 四周呼吸位避免贴死标题栏。
  const effectiveScope = modeOverride ?? placement.scope;
  const padCls = effectiveScope === 'window' ? 'p-4' : 'px-4 pb-4 pt-0';
  return (
    <OverlaySurface
      mode={modeOverride ?? 'column'}
      z="z-50"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      onEscape={onClose}
      fallbackScope={fallbackScope}
      source={source}
      className={`flex items-center justify-center ${modeOverride === 'window' ? 'modal-backdrop' : 'bg-transparent'} ${padCls} ${backdropCls}`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-full w-full max-w-4xl flex-col rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-2.5">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{title}</span>
          {/* 子代理名（dsh catalog v3）：实例身份；无 name 的旧引擎零变化。 */}
          {name && (
            <span
              className="max-w-[10rem] shrink-0 truncate rounded bg-bg-hover px-1.5 py-0.5 font-mono text-[10.5px] text-ink-faint"
              title={name}
            >
              {name}
            </span>
          )}
          {/* 停止（仅后台运行态）：放在状态徽标左侧、远离 ✕，防误触；内容仍只读。 */}
          {canCancel && onCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={cancelBusy === true}
              aria-label={t(cancelBusy === true ? 'subagentCancelling' : 'subagentCancel')}
              className="flex h-7 shrink-0 items-center gap-1 rounded-full border border-line/60 px-2.5 text-[11px] text-ink-soft transition hover:border-err/40 hover:bg-bg-hover hover:text-err disabled:opacity-60"
            >
              {cancelBusy === true ? <BrandSpinner size={11} /> : <Square size={11} />}
              <span>{t(cancelBusy === true ? 'subagentCancelling' : 'subagentCancel')}</span>
            </button>
          )}
          {/* 状态徽标贴 ✕ 左侧：用户报障「弹窗里看不出还在跑还是已经完了」——
              原先只能靠正文有没有 `Worked for` 反推（且终态折叠后连这点线索都收进了一行）。 */}
          {fallbackSettled ? (
            <span className="shrink-0 text-[11px] text-ink-faint">{t('subagentMemberUnknown')}</span>
          ) : (
            status && <AgentStateBadge state={status} />
          )}
          <button
            aria-label={t('close')}
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-3">
          {bodyOverride ?? (
            <SubagentTranscriptBody
              entries={entries}
              closed={closed}
              className="min-h-0 flex-1"
              /* 任务书走 user 气泡（恒定置顶，截断小字由 Body 挂在气泡上方）；
                 结果摘要段仍走 `bare` —— 本容器已给 `px-4`，段再叠 `px-3` 会多缩进一格。 */
              taskPrompt={taskPrompt}
              taskPromptTruncated={taskPromptTruncated}
              sessionId={sessionId}
              notice={notice}
              after={
                shouldRenderSubagentResult({ summary: effectiveSummary, taskPrompt, entries, receipt, statsPresent }) ? (
                  <div className="border-t border-line pt-2">
                    <SubagentSection bare label={t('subagentResult')} text={effectiveSummary!} sessionId={sessionId} />
                  </div>
                ) : undefined
              }
            />
          )}
        </div>
      </div>
    </OverlaySurface>
  );
}
