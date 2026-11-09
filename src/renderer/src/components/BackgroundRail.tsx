/**
 * BackgroundRail — 输入框上方「后台任务」状态横条（TopRails 同款）。
 *
 * 覆盖没有专属 rail 的长驻后台工作：引擎主动上报的跨引擎台账任务（omp RPC 等，
 * `background.tasks` 快照），以及从消息流派生的旧式后台卡（Monitor、后台 Bash、
 * 异步子代理）。Workflow / Tower 各由专属 rail 承载，两条数据源都刻意排除，避免双份横条。
 *
 * 交互心智（对齐 WorkflowRail）：只看不跳、零视口破坏。默认折叠为一行态势；
 * 展开列出当前所有任务，点击有正文锚点的定位到对应工具卡，无锚点的就地展开
 * 详情（progressText / lastEvent / exitCode）。右侧 EyeOff 手动隐藏，隐藏记忆
 * 按任务结构签名比对 —— 任务集合/状态真变化即自动重现。
 */
import { useEffect, useMemo, useState } from 'react';
import { Activity, Bot, ChevronDown, ChevronRight, Radar, TerminalSquare } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import {
  backgroundTaskSignature,
  isTerminalBackgroundTaskStatus,
  visibleBackgroundTasks,
  type BackgroundTaskKind,
  type BackgroundTaskView,
} from '@shared/backgroundTask';
import { deriveBackgroundTasks, isGenericBackgroundTask } from '@shared/backgroundRailState';
import type { UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { AgentOrbitRing } from './AgentOrbitRing';
import { CollapsibleGroup } from './CollapsibleGroup';
import { RailDismissButton } from './RailDismissButton';
import { RAIL_HEADER_BTN, RAIL_HEADER_ROW, RAIL_HINT_AFTER_ICON } from './railLayout';
import { Tip } from './Tip';

const NO_MESSAGES: UnifiedMessage[] = [];
const EMPTY_TASKS: BackgroundTaskView[] = [];

export interface BackgroundRailData {
  tasks: BackgroundTaskView[];
  signature: string;
  source: 'native' | 'derived' | 'counts';
  /** 计数兜底的在途数（alive 存活 + pending 待接续）：引擎只上报计数、无任务级
   *  明细时，rail 仍须可见 —— 输入框 placeholder 已按同一计数提示「后台任务运行中」。 */
  counts?: { alive: number; pending: number };
}

/** 在途任务每秒重算耗时；无任务时不挂定时器。激活瞬间先对一次表（长时间隐藏
 *  后 `now` 可能陈旧，不能拿旧时钟算首帧耗时）。 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * 会话级后台任务数据（rail 可见性 + 渲染的唯一真源）。
 *
 * 优先级：原生台账快照的可见任务（活跃 + 终态保留窗口）→ 消息流派生任务。
 * 每拍只推进一次 `now`、只做一次筛选/派生（旧实现每秒把 messages 全量扫两遍）。
 * 返回 null = 不渲染（无任务，或用户已按当前结构签名隐藏）。
 */
export function useBackgroundRailData(sessionId: string): BackgroundRailData | null {
  const messages = useChatStore((s) => s.ui[sessionId]?.messages ?? NO_MESSAGES);
  const snapshot = useChatStore((s) => s.ui[sessionId]?.backgroundTasks);
  const bgPending = useChatStore((s) => s.ui[sessionId]?.bgPending);
  const dismissed = useChatStore((s) => s.ui[sessionId]?.backgroundRailDismissed);
  // 派生任务只为填 BackgroundTaskView 的结构字段，rail 不展示引擎。
  const engine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine ?? 'claude');
  // 是否挂每秒时钟：隐藏/无任务期间必须停表，否则 Composer 会空转重渲染。
  const [ticking, setTicking] = useState(false);
  const now = useNow(ticking);

  const data = useMemo<BackgroundRailData | null>(() => {
    // `now` 只作「每秒重算」的触发器；取时一律用渲染时的墙钟 —— 起表首帧的
    // `now` 还是上次激活时的旧值（可能早于任务 createdAt），直接用会闪一帧负耗时。
    const at = Date.now();
    const nativeAll = (snapshot?.tasks ?? EMPTY_TASKS).filter(isGenericBackgroundTask);
    const native = visibleBackgroundTasks(nativeAll, at);
    if (native.length > 0) {
      return { tasks: native, signature: backgroundTaskSignature(nativeAll), source: 'native' };
    }
    // 计数兜底（契约 502）：**没有任务级台账**的引擎（claude / codex / opencode）
    // 只发 `background.status` 的 alive/pending 计数；后台命令也不一定产出
    // `content.background` 工具卡。旧实现只认任务级明细，于是输入框说「后台任务运行中」、
    // rail 却整条消失（2026-10-31 kimi 跑后台全量测试的实证）。计数与 placeholder 同源，
    // 必须同样可见 —— 但**只在台账缺席时**（台账存在时计数已由台账解释，见下）。
    const countsOnly = (): BackgroundRailData | null => {
      const alive = bgPending?.alive ?? 0;
      const pending = bgPending?.pending ?? 0;
      if (alive + pending <= 0) return null;
      return {
        tasks: [],
        // 计数进签名：手动隐藏后任务数再变（新增/结算）即重现，与任务级签名同语义。
        signature: `bgPending:${alive}:${pending}`,
        source: 'counts',
        counts: { alive, pending },
      };
    };
    // 注册表确实上报过任务（structuralRevision > 0）→ 以原生为准：可见列表为空就是
    // 「没有通用后台任务」，**绝不回落消息派生**（否则已 lost / 已终态的任务会被正文里
    // 那张 `content.background:true` 的卡重新派生为 running），也**不再出 counts-only
    // 行条** —— 台账里的任务可能全被专属 rail（workflow / 塔）去重过滤，此时再出一行
    // 不可展开的「运行中」就是与专属 rail 重复的死行（2026-11-04 dsh workflow 实证）。
    // 未上报过（claude/codex/opencode 等）才用消息派生 + 计数兜底。
    if (snapshot && snapshot.structuralRevision > 0) return null;
    const derived = deriveBackgroundTasks(messages, at, engine);
    if (derived.length === 0) return countsOnly();
    return { tasks: derived, signature: backgroundTaskSignature(derived), source: 'derived' };
  }, [snapshot, messages, bgPending, now, engine]);

  const visible = data !== null && dismissed !== data.signature;
  useEffect(() => {
    setTicking(visible);
  }, [visible]);

  if (!visible) return null;
  return data;
}

function kindIcon(kind: BackgroundTaskKind): JSX.Element {
  switch (kind) {
    case 'monitor':
      return <Radar size={13} strokeWidth={2} />;
    case 'subagent':
      return <Bot size={13} strokeWidth={2} />;
    case 'shell':
    case 'terminal':
      return <TerminalSquare size={13} strokeWidth={2} />;
    default:
      return <Activity size={13} strokeWidth={2} />;
  }
}

/** 进行中耗时：引擎上报值可能停在最后一帧（阻塞工具期可零帧 12s+），桌面与主进程
 *  同一台机器、同一时钟，直接用 `now - startedAt` 外推；终态任务用最终值。 */
function elapsedOf(task: BackgroundTaskView, now: number): number | undefined {
  if (task.startedAt !== undefined && !isTerminalBackgroundTaskStatus(task.status)) {
    return Math.max(task.elapsedMs ?? 0, Math.max(0, now - task.startedAt));
  }
  return task.elapsedMs;
}

function kindLabel(kind: BackgroundTaskKind, t: ReturnType<typeof useT>): string {
  switch (kind) {
    case 'monitor':
      return t('bgRailMonitor');
    case 'subagent':
      return t('bgRailSubagent');
    case 'shell':
    case 'terminal':
      return t('bgRailCommand');
    default:
      return t('bgRailOther');
  }
}

export function BackgroundRail({
  sessionId,
  data,
}: {
  sessionId: string;
  data: BackgroundRailData;
}): JSX.Element | null {
  const t = useT();
  const dismissBackgroundRail = useChatStore((s) => s.dismissBackgroundRail);
  const [open, setOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);

  const activeTasks = data.tasks.filter((task) => !isTerminalBackgroundTaskStatus(task.status));
  const current = activeTasks[activeTasks.length - 1] ?? data.tasks[data.tasks.length - 1];

  // 计数兜底（source='counts'）：只有 alive/pending，没有可列的任务明细 ——
  // 行条仍要出现（与输入框 placeholder 同源），但不可展开（没有内容可展开）。
  const countsTotal = data.counts ? data.counts.alive + data.counts.pending : 0;
  const countsOnly = data.tasks.length === 0 && countsTotal > 0;
  if (!current && !countsOnly) return null;

  const runningCount = countsOnly ? countsTotal : activeTasks.length;
  const at = Date.now();
  const currentElapsed = current ? elapsedOf(current, at) : undefined;

  const locate = (messageId: string): void => {
    // 工具组只把首条 entry 的 id 挂在 data-msg-id；后台 Bash 常不是组首条，
    // 因此同时查 data-message-ids（MessageList 已补全整组 id）。
    const el = document.querySelector(
      `[data-msg-id="${messageId}"], [data-message-ids~="${messageId}"]`,
    );
    if (el instanceof HTMLElement) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const rowBody = (
    <>
      {/* 类别图标恒在；进行态只在外侧叠星芒环绕（契约 49：loading 不得覆盖类别图标）。 */}
      <span className="relative flex h-4 w-4 shrink-0 items-center justify-center text-accent">
        <Activity size={13} strokeWidth={2} />
        {runningCount > 0 && (
          <AgentOrbitRing size={24} radius={10} starSizes={[1.9, 1.5, 1.2]} strokeWidth={0.55} dashArray="1 2" />
        )}
      </span>
      <span data-rail-first-text className="shrink-0 text-[12px] font-medium leading-[19px] text-ink">{t('bgRailTitle')}</span>
      {runningCount > 1 && (
        <span className="shrink-0 text-[11px] leading-[19px] tabular-nums text-ink-faint">
          ({runningCount})
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-[12px] leading-[19px] text-ink-faint">
        {countsOnly ? t('bgRailRunning') : current?.title}
      </span>
      {!countsOnly && current?.eventCount != null && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[19px] tabular-nums text-ink-faint/80">
          {t('bgRailEvents', { n: current.eventCount })}
        </span>
      )}
      {!countsOnly && currentElapsed != null && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[19px] tabular-nums text-ink-faint/80">
          {fmtDurationShort(currentElapsed)}
        </span>
      )}
      {!countsOnly && (
        <ChevronDown
          size={12}
          className={`shrink-0 self-center text-ink-faint transition-transform ${open ? 'rotate-180' : ''}`}
        />
      )}
    </>
  );

  return (
    <div className="group border-b border-line bg-bg-panel/60">
      {/* pr-8 (32px) 为右侧 EyeOff 关闭按钮预留绝对定位槽位（与 PlanWidget / ChangesBar 等
          各类行条右侧对齐贯通，勿改）。 */}
      <div className={`${RAIL_HEADER_ROW} text-[12px]`}>
        {countsOnly ? (
          <div className={RAIL_HEADER_BTN}>{rowBody}</div>
        ) : (
          <button
            onClick={() => setOpen((v) => !v)}
            className={RAIL_HEADER_BTN}
            aria-label={open ? t('bgRailCollapse') : t('bgRailExpand')}
          >
            {rowBody}
          </button>
        )}
        <Tip content={t('bgRailDismissHint')}>
          <RailDismissButton
            label={t('bgRailDismissHint')}
            onClick={(e) => {
              e.stopPropagation();
              dismissBackgroundRail(sessionId, data.signature);
            }}
            className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          />
        </Tip>
      </div>

      <CollapsibleGroup expanded={open}>
        <div className="pb-1.5">
          {data.tasks.map((task) => {
            const messageId = task.link?.messageId;
            const detailOpen = detailId === task.id;
            const hasDetail =
              task.progressText != null || task.lastEvent != null || task.exitCode != null;
            return (
              <div key={task.id}>
                <button
                  onClick={() => {
                    if (messageId) {
                      locate(messageId);
                      return;
                    }
                    setDetailId((prev) => (prev === task.id ? null : task.id));
                  }}
                  className="flex w-full items-center gap-2 py-0.5 pl-3 pr-8 text-left transition hover:bg-bg-hover/50"
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center text-accent/80">
                    {kindIcon(task.kind)}
                  </span>
                  <span className="shrink-0 rounded-full bg-bg-active px-1.5 text-[10px] leading-[15px] text-ink-faint">
                    {kindLabel(task.kind, t)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] leading-[18px] text-ink">{task.title}</span>
                  {task.eventCount != null && (
                    <span className="shrink-0 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-faint/80">
                      {t('bgRailEvents', { n: task.eventCount })}
                    </span>
                  )}
                  {elapsedOf(task, at) != null && (
                    <span className="shrink-0 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-faint/80">
                      {fmtDurationShort(elapsedOf(task, at)!)}
                    </span>
                  )}
                  <ChevronRight
                    size={12}
                    className={`shrink-0 text-ink-faint transition-transform ${
                      !messageId && hasDetail && detailOpen ? 'rotate-90' : ''
                    }`}
                  />
                </button>
                {!messageId && detailOpen && hasDetail && (
                  <div data-rail-hint className={`space-y-0.5 pb-1 ${RAIL_HINT_AFTER_ICON} pr-8 text-[11px] leading-[16px] text-ink-faint`}>
                    {task.progressText != null && <div className="break-words">{task.progressText}</div>}
                    {task.lastEvent != null && (
                      <div className="break-words font-mono text-[10.5px]">{task.lastEvent}</div>
                    )}
                    {task.exitCode != null && <div>{t('bgMonitorExitCode', { code: task.exitCode })}</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </CollapsibleGroup>
    </div>
  );
}

export default BackgroundRail;
