/**
 * ActivityGroup — 工具活动组（进行中活动窗 / 流尾驻留 / 完成摘要）。
 *
 * 自 `TurnParts.tsx` 原样抽出的叶子模块（契约 452：先净降宿主体量，再叠加
 * 流尾驻留改动）。TurnParts 保留同名 re-export 维持公开面（契约 202）。
 *
 * 展开条件 = 组内存在真实在途条目 **或** 该组仍驻留在流尾（`holdOpen`）：
 * 工具间隙保持展开，连续工具直接续写同一组；正文 / 产物卡 / turn_end 等永久
 * 后继到达时只收拢一次，之后不再自动重开。收拢用 220ms grid-rows 过渡
 * （`.collapsible`，与既有折叠容器同一 house curve），不做滚动补偿。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  collapseSnapshotRuns,
  toolGroupSummary,
  type CollapsedRow,
  type GroupEntryOf,
  type ToolGroupItemOf,
} from '@shared/turnFold';
import {
  activityCategoryOf,
  activityLeadKind,
  formatActivitySummary,
  formatActivityWindowMeta,
  resolveActivityWindowHeader,
  summarizeActivity,
  toolPresentationOf,
  type ActivityWindowHeaderState,
} from '@shared/toolPresentation';
import { WINDOW_TOP_FADE_MASK } from '@shared/fadeMasks';
import { isToolCallActive } from '@shared/toolCallActivity';
import { fmtElapsed } from '@shared/format';
import type { RemoteMessage } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { RowIconSlot } from './RowIconSlot';
import { ThinkingRevealWindow } from './ThinkingRevealWindow';
import { ActivitySummaryDetails } from './ActivitySummaryDetails';
import { ShowEarlierButton, useTailWindow } from './TailWindow';
import { Collapsible, Ic, ShellCard, ThinkRow, ThinkingBlock, ToolLine, ToolRow } from './activityLeaves';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;
type ToolGroupItem = ToolGroupItemOf<RemoteMessage>;
type GroupEntry = GroupEntryOf<RemoteMessage>;

/** 同签名终态快照的折叠行（ListAgents ×N）：行 = 代表条目的 toolLabel + ×N + chevron；
 *  展开后**逐条**渲染 ToolLine（每条各自持有展开态、各自按需取回正文）。
 *  `repeat === 1` 时直接渲染普通 ToolLine，不引入额外层级。 */
function SnapshotRun({ row }: { row: CollapsedRow<GroupEntry> }): JSX.Element {
  const tools = row.entries.filter((e): e is ToolCallMsg => e.kind === 'tool_call');
  const head = tools[0]!;
  // 调用点只在 repeat > 1 时渲染本组件（repeat === 1 由调用方直接出 ToolLine），
  // 故这里不再保留 `repeat === 1` 的死分支（桌面同件亦无）。
  return (
    <ToolLine msg={head} repeat={row.repeat}>
      <div className="ml-[6px] mt-1 flex flex-col gap-1.5 border-l-2 pl-3.5" style={{ borderColor: 'var(--line)' }}>
        {tools.map((m, i) => (
          <div key={m.id} className="flex items-start gap-2">
            <span className="w-4 shrink-0 pt-[3px] text-right font-mono text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
              {i + 1}.
            </span>
            <div className="min-w-0 flex-1">
              <ToolLine msg={m} />
            </div>
          </div>
        ))}
      </div>
    </ToolLine>
  );
}

export function ActivityGroup({
  group,
  holdOpen = false,
  tailOnly = false,
  awaiting = false,
  bgActive = false,
}: {
  group: ToolGroupItem;
  holdOpen?: boolean;
  /** 仅允许流尾驻留组（`holdOpen`）展成活动窗（子代理转录专用，对齐桌面 TranscriptPane）。 */
  tailOnly?: boolean;
  awaiting?: boolean;
  bgActive?: boolean;
}): JSX.Element {
  const tools = group.entries.filter((e): e is ToolCallMsg => e.kind === 'tool_call');
  const active = group.entries.some((e) =>
    e.kind === 'tool_call' ? isToolCallActive(e) : e.streaming,
  );
  const windowOpen = tailOnly ? holdOpen : active || holdOpen;

  // 活动窗 ↔ 完成摘要按 windowOpen 条件渲染会卸载/重挂载子树：用户手动展开的
  // 思考正文会在迟到的 thinking 流式开始→结束的往返切换中丢失。把两个视图
  // 的展开状态提升到 ActivityGroup 级，边界切换不再吞掉用户选择。
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({});
  const setThinkOverride = (id: string, open: boolean): void => {
    setThinkOverrides((prev) => (prev[id] === open ? prev : { ...prev, [id]: open }));
  };
  // 运行期 true→false 的单次阻尼收拢：顶栏立即换成可交互摘要，旧预览窗
  // 220ms 收起后卸载。冷启动 / 历史首屏（prev=false）不播动画。
  const [collapsing, setCollapsing] = useState(false);

  // 组从展开收拢为摘要的那一刻，若用户正展开着某条已结束的思考，
  // 直接落定到打开摘要，让正在阅读的正文连续可见（不播放自动收拢）。
  const prevWindowOpen = useRef(windowOpen);
  useLayoutEffect(() => {
    const wasOpen = prevWindowOpen.current;
    prevWindowOpen.current = windowOpen;
    if (!wasOpen || windowOpen) return;
    // 手动阅读现场（摘要已展开 / 组内当前存在已展开思考）：直接落定，不播自动收拢。
    // 只检组内现存条目（避免临时合成思考 id 替换后残留键把摘要误展开）。
    if (summaryOpen || group.entries.some((e) => e.kind === 'thinking' && thinkOverrides[e.id] === true)) {
      setSummaryOpen(true);
      return;
    }
    setCollapsing(true);
  }, [windowOpen]); // 只在开合翻转时判定；手动状态取翻转当帧快照
  useEffect(() => {
    if (!collapsing) return;
    const id = setTimeout(() => setCollapsing(false), 220);
    return () => clearTimeout(id);
  }, [collapsing]);

  // 引擎对这批工具调用的一行摘要（claude tool_use_summary）：折叠/进行中都显示，
  // 取组内最后一个非空 groupSummary（按 id 归组，不受到达顺序影响）。
  const groupSummary = toolGroupSummary(group.entries);

  // **先折叠、后开窗**：签名解析（含 parseAgentRoster）只随 entries 引用变化算一次；
  // 活动窗每秒走针的重渲染直接消费 rows，不重算签名（契约 315）。
  const rows = useMemo(() => collapseSnapshotRuns(group.entries), [group.entries]);
  const counts = summarizeActivity(group.entries);
  const lead = activityLeadKind(counts);
  const header = resolveActivityWindowHeader(group.entries, { awaiting, bgActive });

  if (windowOpen) {
    return (
      <ActivityWindow
        group={group}
        rows={rows}
        header={header}
        groupSummary={groupSummary}
        thinkOverrides={thinkOverrides}
        onThinkOverride={setThinkOverride}
      />
    );
  }

  // 收拢过渡：摘要行已是交互态，旧预览窗阻尼收起后卸载。
  if (collapsing) {
    return (
      <>
        <ToolSummary
          lead={lead}
          summary={formatActivitySummary(counts)}
          breakdown={formatActivitySummary(counts, 'expanded')}
          groupSummary={groupSummary}
          failed={counts.failed}
          rows={rows}
          open={summaryOpen}
          onOpenChange={setSummaryOpen}
          thinkOverrides={thinkOverrides}
          onThinkOverride={setThinkOverride}
        />
        <DampedCollapse>
          <ActivityPreview rows={rows} scanning={false} thinkOverrides={thinkOverrides} onThinkOverride={setThinkOverride} />
        </DampedCollapse>
      </>
    );
  }

  // 已完成分支优先级（「单行组」的关键是工具侧只剩一行，thinking 行不算）：
  const toolRows = rows.filter((row) => row.entries[0]?.kind === 'tool_call');
  const onlyToolRow = toolRows.length === 1 ? toolRows[0] : undefined;

  // ① 纯快照单行组：工具侧恰好一行且 repeat > 1（可同时含 thinking 行）→ 不渲染组摘要，
  //    组行直接是 `Listed … ×N`，不再套一层 `N agent queries`。
  if (onlyToolRow && onlyToolRow.repeat > 1) {
    return (
      <div className="text-[13px]">
        {rows.map((row) => {
          const first = row.entries[0]!;
          if (first.kind === 'thinking') {
            return (
              <div key={first.id}>
                <ThinkRow
                  msg={first}
                  expanded={thinkOverrides[first.id] === true}
                  onToggle={() => setThinkOverride(first.id, thinkOverrides[first.id] !== true)}
                />
              </div>
            );
          }
          return <SnapshotRun key={first.id} row={row} />;
        })}
      </div>
    );
  }

  // ② 单条 line 工具（agent / other）：紧邻思考之后也不被「1 agent query」摘要吞掉。
  if (tools.length === 1) {
    const only = tools[0]!;
    const category = activityCategoryOf(only);
    if (toolPresentationOf(only) === 'line' && (category === 'agent' || category === 'other')) {
      return (
        <div className="text-[13px]">
          {group.entries.map((e) =>
            e.kind === 'thinking' ? (
              <ThinkingBlock
                key={e.id}
                msg={e}
                expanded={thinkOverrides[e.id] === true}
                onExpandedChange={(next) => setThinkOverride(e.id, next)}
              />
            ) : (
              <ToolLine key={e.id} msg={e} />
            ),
          )}
        </div>
      );
    }
  }

  // ③ 其余 → 摘要行（单类别具体短语 / 多类别调用数）；展开首行是共享分类明细。
  return (
    <ToolSummary
      lead={lead}
      summary={formatActivitySummary(counts)}
      breakdown={formatActivitySummary(counts, 'expanded')}
      groupSummary={groupSummary}
      failed={counts.failed}
      rows={rows}
      open={summaryOpen}
      onOpenChange={setSummaryOpen}
      thinkOverrides={thinkOverrides}
      onThinkOverride={setThinkOverride}
    />
  );
}

/** 进行中活动窗：状态行 + 扫描线 + 渐隐历史视窗（1~3 行渐进、3 行封顶、
 *  底部对齐；折叠态只 render 最后 N 行 → 底部行严格 = 最新条目）。
 *  行来自 `collapseSnapshotRuns` 的结果，窗口边界绝不把同一个 run 切成两行。 */
function ActivityWindow({
  group,
  rows,
  header,
  groupSummary,
  thinkOverrides,
  onThinkOverride,
}: {
  group: ToolGroupItem;
  rows: Array<CollapsedRow<GroupEntry>>;
  header: ActivityWindowHeaderState;
  groupSummary?: string;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  const [fallbackStart] = useState(() => Date.now());
  const start = group.entries[0]?.createdAt || fallbackStart;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!header.tickElapsed) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [header.tickElapsed]);
  // 步数按**工具条目**计（不是折叠行数）：`Listed ×N` 仍代表 N 次调用。
  const steps = rows.reduce((n, row) => n + row.entries.filter((e) => e.kind === 'tool_call').length, 0);
  const meta = formatActivityWindowMeta(steps, fmtElapsed(now - start));

  return (
    <div className="text-[13px]">
      <div className="flex items-center gap-2" style={{ height: 22 }} data-activity-mode={header.mode}>
        <RowIconSlot>
          {header.spinning ? (
            <BrandSpinner size={13} color="var(--accent)" />
          ) : (
            <span
              className="h-2 w-2 rounded-full"
              style={{ background: 'var(--warn)' }}
              aria-hidden="true"
              data-activity-awaiting-dot
            />
          )}
        </RowIconSlot>
        {header.shimmer ? (
          <span className="activity-text text-[12.5px] font-medium leading-[22px]" data-text={header.label}>
            {header.label}
          </span>
        ) : (
          <span className="text-[12.5px] font-medium leading-[22px]" style={{ color: 'var(--ink-soft)' }}>
            {header.label}
          </span>
        )}
        {meta && (
          <span className="ml-auto shrink-0 font-mono text-[11px] leading-none tabular-nums" style={{ color: 'var(--ink-faint)' }}>
            {meta}
          </span>
        )}
      </div>
      {/* 引擎摘要（第二行，与标题左缘同轴）：一行、可截断；不参与点击。 */}
      {groupSummary && (
        <div className="truncate pl-[22px] text-[11.5px] leading-[16px]" style={{ color: 'color-mix(in srgb, var(--ink-soft) 90%, transparent)' }} data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      <ActivityPreview rows={rows} scanning={header.scanning} thinkOverrides={thinkOverrides} onThinkOverride={onThinkOverride} />
    </div>
  );
}

/** 活动窗预览主体：扫描线 + 历史视窗 + 窗口外已展开思考。
 *  进行中窗与 220ms 收拢过渡共用这一块 DOM，不新造第二套行渲染。 */
function ActivityPreview({
  rows,
  scanning = true,
  thinkOverrides,
  onThinkOverride,
}: {
  rows: Array<CollapsedRow<GroupEntry>>;
  scanning?: boolean;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  // 手机端默认全部折叠；用户点击才展开。选择由 ActivityGroup 持有，
  // 避免窗口开合卸载本组件时丢失。
  const isThinkOpen = (id: string): boolean => thinkOverrides[id] === true;
  const toggleThink = (id: string): void => onThinkOverride(id, !isThinkOpen(id));
  // 与桌面 ActivityPreview 同构：视窗**固定**取最后 3 行，不因展开思考回挂更早的行。
  // 手机端旧实现展开时回挂到 8 行，长工具链一展开就从 3 条变 6 条可见。
  const windowRows = Math.min(rows.length, 3);
  const visibleTail = rows.slice(-windowRows);
  const visibleIds = new Set(visibleTail.flatMap((row) => row.entries).map((e) => e.id));
  const expandedInWindow = visibleTail.some((row) => {
    const head = row.entries[0]!;
    return head.kind === 'thinking' && isThinkOpen(head.id);
  });
  // 被展开的思考行已滚出当前视窗时，正文仍渲染到视窗下方（行本身不再复挂）。
  const revealed = rows
    .flatMap((row) => row.entries)
    .filter(
      (e): e is Extract<GroupEntry, { kind: 'thinking' }> => e.kind === 'thinking' && isThinkOpen(e.id) && !visibleIds.has(e.id),
    );

  return (
    <>
      {scanning ? (
        <div className="tool-scan my-[3px]" />
      ) : (
        <div className="my-[3px] h-px" style={{ background: 'var(--line)' }} data-tool-divider />
      )}
      <div
        className="overflow-hidden transition-[height] duration-150 ease-out"
        style={{
          height: expandedInWindow ? undefined : visibleTail.length * 20,
          WebkitMaskImage: !expandedInWindow && rows.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
          maskImage: !expandedInWindow && rows.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
        }}
      >
        <div className={`flex flex-col ${expandedInWindow ? '' : 'min-h-full justify-end'}`}>
          {visibleTail.map((row) => {
            const first = row.entries[0]!;
            return first.kind === 'thinking' ? (
              <div key={first.id}>
                <ThinkRow msg={first} expanded={isThinkOpen(first.id)} onToggle={() => toggleThink(first.id)} />
              </div>
            ) : (
              <ToolRow key={first.id} msg={first} inWindow repeat={row.repeat} />
            );
          })}
        </div>
      </div>
      {/* 兜底：被展开的思考行滚出尾部视窗时，正文渲染到视窗下方 */}
      {revealed.map((r) => (
        <ThinkingRevealWindow key={r.id} text={r.text} streaming={r.streaming} tone="ink-faint" textClassName="text-[12.5px]" />
      ))}
    </>
  );
}

/** 封口时的单次阻尼收拢：先以 open 挂载，下一帧切 0fr，220ms house curve。
 *  只收 DOM 高度，不做底部垫高 / scrollTop 补偿 —— 贴底仍由既有滚动管线承接。 */
function DampedCollapse({ children }: { children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setOpen(false));
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className={`collapsible ${open ? 'open' : ''}`}>
      <div>{children}</div>
    </div>
  );
}

/** 完成态摘要行 + 完整明细瀑布流（桌面 ToolSummary 像素移植）：
 *  Thought 行用 ThinkingBlock、shell 用 ShellCard（输出查看）、其余用
 *  ToolLine（可展开输出）；同签名快照行用 SnapshotRun（×N 可逐条展开）。
 *  注意：摘要文本与折叠箭头紧挨排布，禁止给 summary span 加 flex-1 或 button 加 w-full，避免折叠箭头被推至屏幕右边缘。 */
function ToolSummary({
  lead,
  summary,
  breakdown,
  groupSummary,
  failed,
  rows,
  open,
  onOpenChange,
  thinkOverrides,
  onThinkOverride,
}: {
  lead: 'shell' | 'explore';
  summary: string;
  /** 展开态分类明细（共享 `formatActivitySummary(..., 'expanded')`）。 */
  breakdown: string;
  groupSummary?: string;
  failed: number;
  rows: Array<CollapsedRow<GroupEntry>>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
}): JSX.Element {
  // 组内条目同样可能上百上千（去截断后一组连续 read/search 会全并进一组）——
  // 展开组摘要时按**折叠行**窗口化（同一个 run 不可被窗口切成两行）。
  const { start, showEarlier } = useTailWindow(rows.length);
  return (
    <div className="text-[13px]">
      <button
        onClick={() => {
          haptics.impact('light');
          onOpenChange(!open);
        }}
        className="flex items-center gap-2 py-0.5 text-left"
        style={{ color: 'var(--ink-faint)' }}
      >
        <RowIconSlot>
          <Ic name={lead === 'shell' ? 'terminalSquare' : 'telescope'} size={13} />
        </RowIconSlot>
        <span className="truncate">{summary}</span>
        {failed > 0 && (
          <span className="shrink-0" style={{ color: 'var(--err)' }}>
            {failed} failed
          </span>
        )}
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name={open ? 'chevD' : 'chevR'} size={12} />
        </span>
      </button>
      <ActivitySummaryDetails open={open} breakdown={breakdown} groupSummary={groupSummary} collapsible={(body) => <Collapsible open={open}>{body}</Collapsible>}>
        <div className="ml-[6px] mt-1.5 flex flex-col gap-1.5 border-l-2 pl-3.5" style={{ borderColor: 'var(--line)' }}>
          <ShowEarlierButton start={start} onClick={showEarlier} testId="subagent-show-earlier-tools" />
          {rows.slice(start).map((row) => {
            const first = row.entries[0]!;
            if (first.kind === 'thinking') {
              return (
                <ThinkingBlock
                  key={first.id}
                  msg={first}
                  expanded={thinkOverrides[first.id] === true}
                  onExpandedChange={(next) => onThinkOverride(first.id, next)}
                />
              );
            }
            if (row.repeat > 1) return <SnapshotRun key={first.id} row={row} />;
            return toolPresentationOf(first) === 'shell' ? (
              <ShellCard key={first.id} msg={first} />
            ) : (
              <ToolLine key={first.id} msg={first} />
            );
          })}
        </div>
      </ActivitySummaryDetails>
    </div>
  );
}
