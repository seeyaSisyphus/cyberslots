/**
 * ActivityWindow — 进行中的工具活动窗（状态行 + 扫描线 + 3 行历史视窗）。
 *
 * 从 `MessageList.tsx` 逐字搬出（契约 202/452）：主对话与桌面子代理转录共用同一份
 * 活动窗实现，交互完全同构 —— 视窗**固定**取最后 3 行，展开思考只解除定高让正文
 * 落地，**不回挂更早的行**；思考行默认单行预览（`@shared/thinkingPreview`）。
 *
 * 宿主差异只经 props 注入：
 * - `renderImages`：带图工具缩略图（主对话注入 `ToolImages`；转录不传即不渲染）；
 * - `groupSummary`：引擎摘要（仅主对话传）。
 *
 * 依赖方向：stream 内核 → shared-ui / shared；不 import 任何宿主壳。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { WINDOW_TOP_FADE_MASK } from '@shared/fadeMasks';
import { fmtDurationShort, fmtElapsed } from '@shared/format';
import { thinkingPreview } from '@shared/thinkingPreview';
import { hasToolCallFallbackSettled, isToolCallActive } from '@shared/toolCallActivity';
import {
  formatActivityWindowMeta,
  hasToolImages,
  resolveActivityWindowHeader,
  toolPresentationOf,
  type ActivityCounts,
  type ActivityEntryView,
} from '@shared/toolPresentation';
import { toolLabel, type CollapsedRow, type StreamMsg, type ToolCallView } from '@shared/turnFold';

import { RowIconSlot } from '../RowIconSlot';
import { BrandSpinner } from '../brand';
import { useT } from '../../i18n';
import { ThinkingRevealWindow } from '../ThinkingRevealWindow';
import { useFoldDefaults } from './StreamFoldContext';

/** 活动窗工具行用到的主对话扩展字段（UnifiedMessage 工具卡上可选存在）。 */
type WindowTool = ToolCallView & {
  kind: 'tool_call';
  id: string;
  status?: 'in_progress' | 'pending' | 'completed' | 'failed' | 'canceled';
  content?: { text?: string; matches?: number; elapsedMs?: number; images?: string[] };
};
type ThinkLike = { kind: 'thinking'; id: string; text?: string; streaming?: boolean; durationMs?: number };
type EntryLike = WindowTool | ThinkLike;

/** 活动窗内的单行紧凑态（20px）：3px 状态刻度 + 动词 + 对象 + 辅助数。
 *  工具行纯知情不可展；思考行是真推理内容，带箭头可点击展开（正文手
 *  风琴式内联在该行正下方）。`repeat`：同签名快照折叠后的次数，>1 时行尾 `×N`。 */
function CompactRow({
  entry,
  repeat,
  expanded,
  onToggle,
}: {
  entry: EntryLike;
  repeat?: number;
  expanded?: boolean;
  onToggle?: () => void;
}): JSX.Element {
  const t = useT();
  const e = entry;
  // 思考行同行预览（单源 @shared/thinkingPreview）；非思考行恒为空串、不渲染预览槽位。
  const thinkPreview = useMemo(
    () => (e.kind === 'thinking' ? thinkingPreview(e.text ?? '', e.streaming === true) : ''),
    [e],
  );
  if (e.kind === 'thinking') {
    const running = e.streaming;
    const hasText = !!e.text;
    // 流式中 = "Thinking"（`activity-text` 双层流光）；落幕 = "Thought for Xs"（对齐 codex
    // 桌面版）。折叠态堆叠多条 thinking 时，已结束条目用静态文字 + 时长区分，
    // 避免「最下面在思考，上一条也长『Thinking』」的错觉。无 durationMs
    // 的历史数据退回单 "Thought"。
    const verb = running ? 'Thinking' : `Thought${e.durationMs != null && e.durationMs > 0 ? ` for ${fmtElapsed(e.durationMs)}` : ''}`;
    return (
      <button
        onClick={() => hasText && onToggle?.()}
        className={`group flex w-full min-w-0 items-baseline gap-2 text-left ${hasText ? '' : 'cursor-default'}`}
        style={{ height: 20 }}
      >
        <RowIconSlot>
          <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${running ? 'bg-accent tool-tick-run' : 'bg-ink-faint/50'}`} />
        </RowIconSlot>
        <span className={`shrink-0 text-[12px] leading-[20px] ${running ? 'activity-text font-medium' : 'text-ink-soft'}`} data-text={verb}>{verb}</span>
        {/* 同行单行预览：流式 = 段落首行步进 / 在写短句；终态 = 首行微摘要；统一单行 truncate 省略。
            行高恒 20px，流式结束只换文案不换高度（ΔH = 0）。 */}
        {!expanded && hasText && thinkPreview && (
          <span
            data-thinking-preview
            className="min-w-0 flex-1 truncate text-[12px] leading-[20px] text-ink-faint"
          >
            {thinkPreview}
          </span>
        )}
        {hasText &&
          (expanded ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
    );
  }
  // 活动窗内的工具行是**纯知情、不可展**（含 ListAgents）：窗口是 3 行定高视窗，
  // 内联展开会打穿高度；花名册在原地展开的入口有两个 —— 组终态后的摘要展开
  // （`ToolSummary` → `ToolLine`），或组内只有这一条 line 工具时的单行渲染。
  const tool = e as WindowTool;
  const running = isToolCallActive(tool);
  const fallbackSettled = hasToolCallFallbackSettled(tool);
  const failed = tool.status === 'failed';
  // 呈现分类走共享真源（不再本地手写 toolKind === 'execute'）。
  const isShell = toolPresentationOf(tool) === 'shell';
  const label = toolLabel(tool);
  const verb = isShell ? (running ? 'Running' : 'Ran') : label.verb;
  const object = label.object;
  const hasObject = !!object && object !== verb;
  const matches = tool.content?.matches;
  return (
    <div className="flex items-baseline gap-2" style={{ height: 20 }}>
      <RowIconSlot>
        <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${running ? 'bg-accent tool-tick-run' : failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
      </RowIconSlot>
      <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${running ? 'activity-text font-medium' : failed ? 'text-err' : 'text-ink-soft'}`} data-text={verb}>{verb}</span>
      {hasObject && (
        <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
      )}
      {matches != null && !running && (
        <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">· {matches}</span>
      )}
      {/* 进行中已耗时（引擎自报；活动窗是最需要它的地方 —— 长工具在这里只有一个动词）。 */}
      {running && tool.content?.elapsedMs != null && tool.content.elapsedMs >= 2000 && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
          {/* 工具耗时统一用 fmtDurationShort（整秒）：与 ShellCard/ToolLine/手机端同一口径，
              不混入 fmtElapsed 的一位小数（引擎上报本就是整秒）。 */}
          {fmtDurationShort(tool.content.elapsedMs)}
        </span>
      )}
      {fallbackSettled && <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">{t('subagentMemberUnknown')}</span>}
      {failed && <span className="shrink-0 text-[10.5px] leading-[20px] text-err">failed</span>}
      {/* 同签名快照折叠后的次数（先折叠后开窗，窗口行也带计数）。 */}
      {repeat != null && repeat > 1 && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-tool-repeat>
          ×{repeat}
        </span>
      )}
    </div>
  );
}

/** 活动窗预览主体：扫描线 + 三行历史视窗 + 窗口外已展开思考 + 带图工具缩略图。
 *
 *  视窗**固定**取最后 3 行，不因「有思考展开」回挂更早的行 —— 流式思考每次开始
 *  都把已滚出的旧行重新挂回，会造成活动窗高度抽动（2026-11 真机观感）。
 *  最新思考仍在当前 3 行窗口内展开（手风琴）；已滚出窗口的思考正文由 revealed
 *  槽位渲染，行本身不再复挂。 */
export function ActivityPreview<T extends StreamMsg>({
  rows,
  entries,
  scanning = true,
  thinkOverrides,
  onThinkOverride,
  renderImages,
}: {
  rows: Array<CollapsedRow<T>>;
  entries: T[];
  scanning?: boolean;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
  renderImages?: (entry: WindowTool) => ReactNode;
}): JSX.Element {
  // 被点开的思考正文内联插到该 Thinking 行正下方（手风琴），视窗解除
  // 定高/遮罩让出空间——用户主动展开，允许的高度变化。
  // 双端与 deepseek-harness 同构：思考默认**单行锁高（含流式）**，同行展示实时预览 /
  // 首行微摘要，不再自动展开再自动收起（那是活动窗 ±126px 风箱式抽动的根因）。
  // 只有用户点击才展开（thinkOverrides），且流式结束不自动合拢用户展开的正文；
  // 多条手动展开可同时存在。展开状态由宿主持有，避免窗口开合卸载丢失。
  //
  // 「详细过程（CLI 风格）」只改**默认值**（`userOpen ?? defaults`）：标准档仍 3 行
  // 封顶（契约 560）；详细档 `activityWindowRows = Infinity` → 全量逐行、去遮罩去定高，
  // 顶栏四态 / 扫描线 / 走表照旧。
  const fold = useFoldDefaults();
  const isThinkOpen = (id: string): boolean => thinkOverrides[id] ?? fold.thinkingOpen;
  const toggleThink = (id: string): void => onThinkOverride(id, !isThinkOpen(id));
  // 视窗行数封顶（标准 3 行）；底部行严格 = 最新条目。展开的思考行若在窗口内，
  // 解除定高让正文落地；**标准档窗口本身不回挂更早的行**。
  const fullWindow = !Number.isFinite(fold.activityWindowRows);
  const windowRows = fullWindow ? rows.length : Math.min(rows.length, fold.activityWindowRows);
  const visibleTail = fullWindow ? rows : rows.slice(-windowRows);
  const visibleIds = new Set(visibleTail.flatMap((row) => row.entries.map((e) => e.id)));
  const expandedInWindow = visibleTail.some((row) => {
    const head = row.entries[0] as unknown as EntryLike;
    return head.kind === 'thinking' && isThinkOpen(head.id);
  });
  // 被展开的思考行已滚出当前窗口时，正文仍渲染到视窗下方（行本身不再复挂）。
  const revealed = (entries as unknown as EntryLike[]).filter(
    (e): e is ThinkLike => e.kind === 'thinking' && isThinkOpen(e.id) && !visibleIds.has(e.id),
  );
  /** 带图工具（`read_image` / `generate_image` / MCP 截图）：活动组尚未收口期间，
   *  缩略图仍就地可见；组一收口就随摘要/行级折叠收起。图片挂在 3 行定高活动窗
   *  **下方**，不参与开窗高度。 */
  const imageEntries = renderImages
    ? (entries as unknown as EntryLike[]).filter((e): e is WindowTool => e.kind === 'tool_call' && hasToolImages(e))
    : [];
  return (
    <>
      {scanning ? (
        <div className="tool-scan my-[3px]" />
      ) : (
        <div className="my-[3px] h-px bg-line" data-tool-divider />
      )}
      <div
        className="overflow-hidden transition-[height] duration-150 ease-out"
        style={{
          // 行高 20px × N：1~2 行时视窗随之收窄，消除状态行与明细行之间的空档；
          // N=3 后定高不再增长。窗口内思考展开（手风琴）期间解除定高让正文落地。
          // 顶部渐隐遮罩仅在折叠态 + 有「被裁掉」的更早行时启用，提示用户
          // 上方还有历史（见 ToolSummary 展开入口）。
          // 详细档不封顶：高度自适应、无顶部渐隐（没有「被裁掉」的更早行）。
          height: expandedInWindow || fullWindow ? undefined : visibleTail.length * 20,
          WebkitMaskImage: !expandedInWindow && !fullWindow && rows.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
          maskImage: !expandedInWindow && !fullWindow && rows.length > windowRows ? WINDOW_TOP_FADE_MASK : undefined,
        }}
      >
        <div className={`flex flex-col ${expandedInWindow ? '' : 'min-h-full justify-end'}`}>
          {visibleTail.map((row) => {
            const head = row.entries[0] as unknown as EntryLike;
            const think = head.kind === 'thinking' ? head : undefined;
            return (
              <div
                key={head.id}
                data-msg-id={row.repeat > 1 ? undefined : head.id}
                data-message-ids={row.repeat > 1 ? row.entries.map((e) => e.id).join(' ') : undefined}
              >
                <CompactRow
                  entry={head}
                  repeat={row.repeat}
                  expanded={think ? isThinkOpen(think.id) : undefined}
                  onToggle={think ? () => toggleThink(think.id) : undefined}
                />
                {/* 展开的思考正文（阐述推理——真内容，区别于工具行）内联在该行正下方。 */}
                {think && isThinkOpen(think.id) && (
                  <ThinkingRevealWindow
                    text={think.text ?? ''}
                    streaming={think.streaming === true}
                    tone="ink-faint"
                    textClassName="text-[12.5px]"
                    maxLines={fold.thinkingMaxLines}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
      {/* 兜底：被展开的思考行已滚出当前视窗时，正文仍渲染到视窗下方。 */}
      {revealed.map((r) => (
        <ThinkingRevealWindow
          key={r.id}
          text={r.text ?? ''}
          streaming={r.streaming === true}
          tone="ink-faint"
          textClassName="text-[12.5px]"
          maxLines={fold.thinkingMaxLines}
        />
      ))}
      {/* 带图工具缩略图：组仍在活动态 → 图片就地可见；组收口后由摘要/行级折叠接管。 */}
      {renderImages &&
        imageEntries.map((e) => (
          <div key={`tool-images-${e.id}`} className="mt-1">
            {renderImages(e)}
          </div>
        ))}
    </>
  );
}

/** 进行中的活动窗：状态行（品牌 spinner + `activity-text` 双层流光动词 + 步数·用时）
 *  + 扫描线 + 历史视窗。视窗按可见行数 20/40/60px 渐进——1~2 行时收紧
 *  不留空档；3 行后定高不再增长。内容底部对齐。 */
export function ActivityWindow<T extends StreamMsg>({
  rows,
  counts,
  entries,
  groupSummary,
  awaiting = false,
  bgActive = false,
  thinkOverrides,
  onThinkOverride,
  renderImages,
}: {
  /** 已按同签名快照折叠后的行 —— 开窗按行切，run 不会被窗口边界切成两行。 */
  rows: Array<CollapsedRow<T>>;
  counts: ActivityCounts;
  entries: T[];
  groupSummary?: string;
  awaiting?: boolean;
  bgActive?: boolean;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
  /** 带图工具缩略图渲染（宿主叶子插槽；不传则不渲染图片区）。 */
  renderImages?: (entry: WindowTool) => ReactNode;
}): JSX.Element {
  const header = resolveActivityWindowHeader(entries as unknown as readonly ActivityEntryView[], {
    awaiting,
    bgActive,
  });
  // 转录侧消息 createdAt 可能为 0（无墙钟锚点）：回落到首次挂载时刻，避免出现 2990 万分钟或每帧漂移。
  const [fallbackStart] = useState(() => Date.now());
  const start = entries[0]?.createdAt || fallbackStart;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!header.tickElapsed) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [header.tickElapsed]);
  // steps 按工具条目总数计（不是行数）——折叠后的 ×N 仍是 N 次调用。
  const steps = counts.total;
  const meta = formatActivityWindowMeta(steps, fmtElapsed(now - start));
  return (
    <div className="text-ui">
      <div className="flex items-baseline gap-2" style={{ height: 22 }} data-activity-mode={header.mode}>
        <RowIconSlot className="self-center">
          {header.spinning ? (
            <BrandSpinner size={14} className="shrink-0 text-accent" />
          ) : (
            <span className="h-2 w-2 rounded-full bg-warn" aria-hidden="true" data-activity-awaiting-dot />
          )}
        </RowIconSlot>
        {header.shimmer ? (
          <span className="activity-text text-[12.5px] font-medium leading-[22px]" data-text={header.label}>
            {header.label}
          </span>
        ) : (
          <span className="text-[12.5px] font-medium leading-[22px] text-ink-soft">
            {header.label}
          </span>
        )}
        {meta && (
          <span className="ml-auto shrink-0 font-mono text-[11px] leading-[22px] tabular-nums text-ink-faint">
            {meta}
          </span>
        )}
      </div>
      {/* 引擎摘要（第二行，与标题左缘同轴）：一行、可截断；不参与点击（细节看展开）。 */}
      {groupSummary && (
        <div className="truncate pl-[22px] text-[11.5px] leading-[16px] text-ink-soft/90" data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      <ActivityPreview
        rows={rows}
        entries={entries}
        scanning={header.scanning}
        thinkOverrides={thinkOverrides}
        onThinkOverride={onThinkOverride}
        renderImages={renderImages}
      />
    </div>
  );
}
