/** 子代理与赛马共用消息渲染与阅读区，仅在此转换转录数据。
 *
 *  转录懒渲染窗口（渲染层，不动数据）：默认只挂载最后 N 条，顶部按钮每次再展开
 *  N 条，可反复展开回到最早一条 —— 条目环上限已提到 2000（@shared/messageFold 与
 *  subagentStream 同值），单条正文又无尺寸上限，一次性挂载全部条目（每条背后是
 *  markdown / 工具卡子树）在卡内联视图与全屏抽屉都会卡。窗口化绝不丢数据，只决定
 *  「现在挂载哪些」；展开进度是本地 state，收展不重置。步长与封装见 ./TailWindow
 *  （内层折叠段 WorkedForRow / ToolSummary 复用同一份，勿在此另立魔数）。 */
import { useMemo, type CSSProperties } from 'react';
import { Square } from 'lucide-react';
import {
  SUBAGENT_PROMPT_ID,
  buildTranscriptMessages,
  resolveSubagentResultSummary,
  shouldRenderSubagentResult,
  type TranscriptMessage,
} from '@shared/subagentTranscript';
import type { RemoteMessage, RemoteTranscriptEntry } from '../rpc/protocol';
import { useT } from '../i18n';
import { Md } from './MdBody';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { Sheet } from './Sheet';
import { Ic } from './activityLeaves';
import { SubagentResultSectionView } from './SubagentResultSection';
import { BrandSpinner } from './BrandSpinner';
import { buildRenderItems, type StreamRenderContext } from './streamContext';
import { StreamPane } from './StreamPane';
import { ACTIVITY_RAIL_AXIS_CLASS } from './RowIconSlot';
import { ShowEarlierButton, useTailWindow } from './TailWindow';
import { copyText } from '../services/clipboard';

function toRemote(m: TranscriptMessage): RemoteMessage {
  if (m.kind === 'user') {
    return { kind: 'user', id: m.id, turnId: m.turnId, text: m.text ?? '', createdAt: m.createdAt };
  }
  if (m.kind === 'turn_end') {
    return {
      kind: 'turn_end',
      id: m.id,
      turnId: m.turnId,
      stopReason: 'end_turn',
      createdAt: m.createdAt,
    } as RemoteMessage;
  }
  if (m.kind === 'text') {
    return { kind: 'text', id: m.id, turnId: m.turnId, text: m.text ?? '', streaming: false, createdAt: m.createdAt };
  }
  if (m.kind === 'thinking') {
    return { kind: 'thinking', id: m.id, turnId: m.turnId, text: m.text ?? '', streaming: false, createdAt: m.createdAt };
  }
  if (m.kind === 'notice') {
    // 子代理系统行（压缩/告警）：走既有 system 消息通道，不伪装成模型正文。
    return { kind: 'system', id: m.id, turnId: m.turnId, text: m.text ?? '', createdAt: m.createdAt };
  }
  return {
    kind: 'tool_call',
    id: m.id,
    turnId: m.turnId,
    title: m.title ?? m.toolName ?? 'tool',
    toolKind: m.toolKind ?? 'other',
    toolName: m.toolName,
    status: (m.status ?? 'completed') as Extract<RemoteMessage, { kind: 'tool_call' }>['status'],
    detail: m.content?.text,
    ...(m.locations?.length ? { locations: m.locations } : {}),
    ...(m.content?.diff !== undefined ? { diff: m.content.diff } : {}),
    ...(m.content?.patch !== undefined ? { patch: m.content.patch } : {}),
    ...(m.content?.changeKind !== undefined ? { changeKind: m.content.changeKind } : {}),
    ...(m.content?.additions !== undefined ? { additions: m.content.additions } : {}),
    ...(m.content?.deletions !== undefined ? { deletions: m.content.deletions } : {}),
    createdAt: m.createdAt,
  };
}

export function buildMobileTranscriptItems(entries: readonly RemoteTranscriptEntry[], closed: boolean, taskPrompt?: string) {
  const messages = buildTranscriptMessages(entries, { closed }).map(toRemote);
  if (taskPrompt?.trim()) messages.unshift({ kind: 'user', id: SUBAGENT_PROMPT_ID, turnId: 0, text: taskPrompt, createdAt: entries[0]?.ts ?? 0 });
  return buildRenderItems(messages, { hideTurnStats: true, turnActive: !closed, allowTaskRunFold: false });
}

type TranscriptProps = {
  entries: readonly RemoteTranscriptEntry[];
  closed: boolean;
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  /** 收卡摘要（结果摘要段）：卡片与放大弹窗共用同一呈现。 */
  summary?: string;
  /** 派发回执卡标记：回执文案不是结论，不得被等价去重抑制（与卡内 `!receipt` 同款）。 */
  receipt?: boolean;
  /** 卡上是否已有结构化用量统计（控制 `<usage>` 尾注去重剥离）。 */
  statsPresent?: boolean;
  taskId?: string;
  /** 降级/不可得说明（如 workflow 转录缺失/被清理/超限只给尾部）：流首如实告知（契约 225）。 */
  notice?: string;
  /** 无显式 summary 时是否回落提取最后一次成功的 `structured_output`。
   *  内嵌卡默认 false（父级 TurnParts 另行渲染兄弟结果段，避免双份）；大抽屉默认 true。 */
  allowStructuredOutputFallback?: boolean;
};

/** 结果摘要段（卡片 / 放大弹窗共用）：标签 + markdown 正文 + 左缘强调条 ——
 *  「结论 ≠ 过程」的视觉分层；限高滚动由用户自己翻。
 *
 *  外壳（标签 / 段级 chrome）已下沉 `@shared-ui/components/SubagentResultSectionView`
 *  （经本目录 `./SubagentResultSection` 薄包装器引用）；本函数保留公开名与 `bare` 档
 *  （在已自带 padding 的容器如 `StreamPane` / 旧面板内不重复加 `px-3`/底色/顶线，与桌面
 *  `SubagentSection` 同口径），只做端内注入：正文块（`max-h-60` 限高 + 左缘强调条
 *  `ml-[6px] border-l-2 border-accent/40 pl-3.5` + `Md`）。正文直接全文渲染，不再按字符
 *  阈值默认收起。 */
export function SubagentResultSummary({
  text,
  label,
  bare,
}: {
  text: string;
  label: string;
  /** 去掉外层面板 chrome（`border-t`/`bg-bg-canvas/40`/`px-3`）：供已自带同类容器
   *  与横向内边距的宿主（`StreamPane` / 旧卡面板）复用，避免双层缩进与嵌套底盒。 */
  bare?: boolean;
}): JSX.Element {
  return (
    <SubagentResultSectionView
      label={label}
      text={text}
      chromeClassName={bare ? undefined : 'border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5'}
      labelClassName="text-[9.5px]"
      renderMarkdown={(body) => (
        <div className={`max-h-60 overflow-auto scroll-quiet ${ACTIVITY_RAIL_AXIS_CLASS} border-accent/40`}>
          <Md text={body} />
        </div>
      )}
    />
  );
}

export function SubagentTranscriptBody({ entries, closed, taskPrompt, taskPromptTruncated, summary, receipt, statsPresent, taskId = 'subagent', className, style, showMissing = false, showBackToBottom = true, notice, allowStructuredOutputFallback = false }:
  TranscriptProps & { className?: string; style?: CSSProperties; showMissing?: boolean; showBackToBottom?: boolean; notice?: string }): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const items = useMemo(() => buildMobileTranscriptItems(entries, closed, taskPrompt), [entries, closed, taskPrompt]);
  // 懒渲染窗口：只挂载「窗口起点之后」的条目（卡内联视图与全屏抽屉共用本组件，
  // 两处同时生效）。起点语义与「子代理还在跑时窗口不右移」的取法见 ./TailWindow。
  //
  // 任务书**不参与窗口**（恒定置顶）：它是 items[0]，条目超过一窗时若跟着窗口一起
  // 被切掉，首屏就只剩「最后 120 条过程」—— 抽屉 initialPosition='top' 的本意
  // 「落在任务书首屏」当场落空，用户要连点「显示更早」才看得到派发任务书；而任务书
  // 完整置顶、绝不被吞噬是既有承诺（AGENTS.md 同条），桌面端也是把它放在窗口之外的
  // before 段。故窗口只覆盖它之后的转录项，头部恒定渲染。
  const headItem = items[0];
  const promptHead = headItem?.type === 'msg' && headItem.msg.id === SUBAGENT_PROMPT_ID ? 1 : 0;
  const { start, showEarlier } = useTailWindow(items.length - promptHead);
  // 无隐藏条目时沿用原数组引用（避免每次渲染都换引用、白白触发 StreamPane 的贴底 effect）。
  const visibleItems = start > 0 ? items.slice(0, promptHead).concat(items.slice(promptHead + start)) : items;
  // 结果摘要段：与任务书同文本时不重复（KAP 的卡 text 就是派发任务书）；
  // 已被转录正文覆盖时同样不重复（双端同源判据）—— 回执卡除外（回执文案不是结论）。
  // 回执行本身：卡上已有任务书时不再呈现（卡内 / 大窗 / 宿主三处同一判据）。
  const effectiveSummary = useMemo(
    () => (allowStructuredOutputFallback ? resolveSubagentResultSummary(summary, entries) : summary),
    [allowStructuredOutputFallback, summary, entries],
  );
  const showSummary = shouldRenderSubagentResult({ summary: effectiveSummary, taskPrompt, entries, receipt, statsPresent });
  const beforeNotice = taskPromptTruncated || (showMissing && !taskPrompt)
    ? <div className="mb-2 text-[11px] text-ink-faint">{t(taskPromptTruncated ? 'subagentPromptTruncated' : 'subagentPromptMissing')}</div>
    : null;
  // 身份必须稳定：每次渲染新建 ctx 会让 RenderItemNode 的 memo 全部失效（契约 315）。
  const streamCtx = useMemo<StreamRenderContext>(
    () => ({
      hideUndo: true,
      busy: !closed,
      activityWindowTailOnly: true,
      onCopyUserPrompt: (text) => {
        // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined）。
        void copyText(text).then((ok) => showToast(t(ok ? 'copied' : 'copyFailed')));
      },
    }),
    [closed, showToast, t],
  );
  return <StreamPane items={visibleItems} scrollKey={taskId} initialPosition={taskPrompt ? 'top' : 'bottom'} className={className} style={style}
    showBackToBottom={showBackToBottom}
    ctx={streamCtx}
    before={
      <>
        <ShowEarlierButton start={start} onClick={showEarlier} testId="subagent-show-earlier" />
        {notice ? <div className="mb-2 text-[11px] text-ink-faint">{notice}</div> : null}
        {beforeNotice}
      </>
    }
    after={
      showSummary ? (
        <div className="mt-2 border-t border-line/60 pt-2.5">
          <SubagentResultSummary bare text={effectiveSummary!} label={t('subagentResult')} />
        </div>
      ) : undefined
    }
    empty={<div className="flex items-center justify-center gap-2 py-8 text-[12px] text-ink-faint">{!closed && <BrandSpinner size={13} />}{t(closed ? 'raceNoOutput' : 'raceWaitingOutput')}</div>}
  />;
}

export function SubagentTranscript({ maxHeight = 260, ...props }: TranscriptProps & { maxHeight?: number }): JSX.Element | null {
  /* `stats` 不在本件 props 里（由 TaskCard 的过程区容器单独渲染），故此处仍按
     「转录或任务书」判定是否成件；只有 stats 的卡由容器的 `stats` 条件放行，
     本件返回 null 不会丢掉用量。 */
  if (!props.entries.length && !props.taskPrompt) return null;
  /* **不自带上边框、也不自带底色**：本件与 stats 同属「过程区」，两者共用过程区
     容器那一层底色（`bg-bg-canvas/30`）才读成一片；入口线同样由该容器唯一承担
     （2026-09-27 分隔线收敛）。此处旧值 `border-t border-line/60 bg-bg-canvas/30`
     会与 stats 顶边叠成两根连排横线。 */
  return <div><SubagentTranscriptBody {...props} showBackToBottom={false} className="min-h-0" style={{ maxHeight }} /></div>;
}

export function SubagentTranscriptSheet({
  open,
  title,
  name,
  onClose,
  canCancel,
  cancelBusy,
  onCancel,
  ...props
}: TranscriptProps & {
  open: boolean;
  title: string;
  /** 引擎侧同级唯一子代理名（dsh catalog v3；旧引擎/历史卡缺省）—— header 身份行。 */
  name?: string;
  onClose: () => void;
  /** 单独停止（仅后台运行态）：能力由数据在场判定（卡上有引擎侧 ids），不按引擎名硬编码。 */
  canCancel?: boolean;
  cancelBusy?: boolean;
  onCancel?: () => void;
}): JSX.Element | null {
  const t = useT();
  useBackIntercept(open, onClose, { modal: 'subagent-transcript' });
  return (
    <Sheet open={open} onClose={onClose} dock portal cardClassName="h-[82vh] p-0" dismissable={false}>
      <div className="shrink-0 border-b border-line/50 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1 truncate text-[10.5px] text-ink-faint">
            {t('subagentTask')} · {t('subagentProcess')}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canCancel && onCancel && (
              <button
                type="button"
                onClick={onCancel}
                disabled={cancelBusy === true}
                aria-label={t(cancelBusy === true ? 'subagentCancelling' : 'subagentCancel')}
                className="flex h-7 shrink-0 items-center gap-1 rounded-full border border-line/60 px-2.5 text-[11px] text-ink-soft transition active:scale-95 active:bg-bg-hover disabled:opacity-60"
              >
                {cancelBusy === true ? <BrandSpinner size={11} /> : <Square size={11} />}
                <span>{t(cancelBusy === true ? 'subagentCancelling' : 'subagentCancel')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={t('close')}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
            >
              <Ic name="x" size={15} />
            </button>
          </div>
        </div>
        {title && (
          <div className="mt-1 text-[14px] font-medium leading-snug text-ink break-words [overflow-wrap:anywhere]">
            {title}
          </div>
        )}
        {name && (
          <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-faint">{name}</div>
        )}
      </div>
      <SubagentTranscriptBody {...props} allowStructuredOutputFallback={props.allowStructuredOutputFallback ?? true} showMissing />
    </Sheet>
  );
}
