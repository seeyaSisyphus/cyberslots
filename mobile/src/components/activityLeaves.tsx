/**
 * activityLeaves — 活动组消费的纯呈现叶子（图标 / 折叠壳 / 工具行 / 思考行 /
 * 工具卡 / shell 卡）。
 *
 * 自 `TurnParts.tsx` 原样抽出（契约 452）。动机：`ActivityGroup` 是独立叶子模块，
 * 若它反向 import TurnParts，会与既有 `TurnParts ↔ SubagentTranscript ↔ StreamPane
 * ↔ StreamItems ↔ MessageBubble` 存量环再成一个 6 文件环（check-deps D7）。
 * 本文件只依赖独立叶子模块与 shared，**不得** import TurnParts / StreamItems。
 *
 * TurnParts 保留同名 re-export 维持公开面（契约 202）。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { agentMessageDetail, toolLabel } from '@shared/turnFold';
import { fmtDurationShort } from '@shared/format';
import { parseShellBackgroundReceipt, resolveShellBackgroundState } from '@shared/shellBackground';
import { isToolCallActive } from '@shared/toolCallActivity';
import { thinkingPreview } from '@shared/thinkingPreview';
import type { RemoteMessage } from '../rpc/protocol';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { AgentOrbitRing } from './AgentOrbitRing';
import { BrandSpinner } from './BrandSpinner';
import { ACTIVITY_RAIL_AXIS_CLASS, RowIconSlot } from './RowIconSlot';
import { ThinkingRevealWindow } from './ThinkingRevealWindow';
import { hasBody, useMessageBody } from './useToolBody';
import { useDeferredBodyAutoFetch } from './deferredBodyAutoFetch';
import { useFoldDefaults } from './streamContext';

export type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

/** 单色线性图标（currentColor 描边，替代 lucide 的最小内联集）。 */
export function Ic({ name, size = 13, className }: { name: 'clock' | 'hourglass' | 'search' | 'telescope' | 'terminal' | 'terminalSquare' | 'messageCircleQuestion' | 'brain' | 'chevD' | 'chevR' | 'chevL' | 'copy' | 'clipCheck' | 'check' | 'x' | 'info' | 'send' | 'stop' | 'grip' | 'folder' | 'folderOpen' | 'layers' | 'list' | 'sort' | 'filter' | 'bot' | 'maximize'; size?: number; className?: string }): JSX.Element {
  const paths: Record<string, JSX.Element> = {
    chevL: <path d="m15 18-6-6 6-6" />,
    // lucide Maximize2 同路径（子代理过程流放大入口）
    maximize: (
      <>
        <path d="M15 3h6v6" />
        <path d="M9 21H3v-6" />
        <path d="M21 3l-7 7" />
        <path d="M3 21l7-7" />
      </>
    ),
    bot: (
      <>
        <path d="M12 8V4H8" />
        <rect width="16" height="12" x="4" y="8" rx="2" />
        <path d="M2 14h2" />
        <path d="M20 14h2" />
        <path d="M15 13v2" />
        <path d="M9 13v2" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    // lucide Hourglass 同路径（后台任务等待卡：这张卡是「等」不是子代理）
    hourglass: (
      <>
        <path d="M5 22h14" />
        <path d="M5 2h14" />
        <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
        <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </>
    ),
    // lucide Telescope 同路径（探索/搜索工具组图标）
    telescope: (
      <>
        <path d="m10.065 12.493-6.18 1.318a.934.934 0 0 1-1.108-.702l-.537-2.15a1.07 1.07 0 0 1 .691-1.265l13.504-4.44" />
        <path d="m13.56 11.747 4.332-.924" />
        <path d="m16 21-3.105-6.21" />
        <path d="M16.485 5.94a2 2 0 0 1 1.455-2.425l1.09-.272a1 1 0 0 1 1.212.727l1.515 6.06a1 1 0 0 1-.727 1.213l-1.09.272a2 2 0 0 1-2.425-1.455z" />
        <path d="m6.158 8.633 1.114 4.456" />
        <path d="m8 21 3.105-6.21" />
        <circle cx="12" cy="13" r="2" />
      </>
    ),
    // lucide TerminalSquare (SquareTerminal) 同路径
    terminalSquare: (
      <>
        <path d="m7 11 2-2-2-2" />
        <path d="M11 13h4" />
        <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      </>
    ),
    // lucide MessageCircleQuestion 同路径
    messageCircleQuestion: (
      <>
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
        <path d="M12 17h.01" />
      </>
    ),
    terminal: <path d="m4 17 6-5-6-5M12 19h8" />,
    // lucide Brain 同路径
    brain: (
      <>
        <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
        <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
        <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
        <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
        <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
        <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
        <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
        <path d="M6 18a4 4 0 0 1-1.967-.516" />
        <path d="M19.967 17.484A4 4 0 0 1 18 18" />
      </>
    ),
    chevD: <path d="m6 9 6 6 6-6" />,
    chevR: <path d="m9 6 6 6-6 6" />,
    // lucide Folder 同路径
    folder: (
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    ),
    // lucide FolderOpen 同路径（展开态项目文件夹）
    folderOpen: (
      <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
    ),
    // lucide List / ArrowUpDown 同路径
    list: <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />,
    sort: <path d="m3 16 4 4 4-4M7 20V4M21 8l-4-4-4 4M17 4v16" />,
    // lucide Filter 同路径（漏斗）
    filter: <path d="M22 3H2l8 9.46V19l4 2v-8.54Z" />,
    // lucide Layers 同路径（命名多目录工作区：与新建抽屉 Workspace 卡同款图形，
    // 与项目组的 folder 一眼可分）
    layers: (
      <>
        <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
        <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
        <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
      </>
    ),

    // lucide Copy / ClipboardCheck / Check / Info / ArrowUp / Square 同路径
    //（手机字体缺字形，禁用 Unicode 字符当图标）
    copy: (
      <>
        <rect width="14" height="14" x="8" y="8" rx="2" />
        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
      </>
    ),
    clipCheck: (
      <>
        <rect width="8" height="4" x="8" y="2" rx="1" />
        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
        <path d="m9 14 2 2 4-4" />
      </>
    ),
    check: <path d="M20 6 9 17l-5-5" />,
    x: <path d="M18 6 6 18M6 6l12 12" />,
    info: (
      <>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4M12 8h.01" />
      </>
    ),
    send: <path d="M12 19V5M5 12l7-7 7 7" />,
    stop: <rect x="3" y="3" width="18" height="18" rx="2" fill="currentColor" stroke="none" />,
    grip: (
      <>
        {[3, 8.5, 14].map((cy) =>
          [9, 15].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.6" fill="currentColor" stroke="none" />),
        )}
      </>
    ),
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className ?? ''}`.trim()} data-ic={name}>
      {paths[name]}
    </svg>
  );
}

/** 桌面 Collapsible 同款：grid-rows 0fr↔1fr 过渡，关闭动画后卸载。 */
export function Collapsible({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const id = setTimeout(() => setMounted(false), 240);
    return () => clearTimeout(id);
  }, [open]);
  if (!open && !mounted) return null;
  return (
    <div className={`collapsible ${open && mounted ? 'open' : ''}`}>
      <div>{mounted ? children : null}</div>
    </div>
  );
}

/** 思考块 — 默认单行锁高（含流式中）：思考流不经实时通道（thinking.delta 只
 *  触发节流 invalidate 由 refetch 分段拉取），自动展开只能看到「一大段→停顿→
 *  又一大段」的跳动，且思考链长、流式阅读价值低 —— 折叠态 = 状态行（Thinking
 *  流光 + 秒表 + **同行单行实时预览**：段落首行步进 / 在写短句兜底，右缘 48px
 *  渐隐），用户点击才展开查看（opt-in，展开后流式自动贴底）；结束后同行换成
 *  "Thought for Ns" + 首行微摘要，**高度不变（ΔH = 0）**。与组内 ThinkRow、桌面
 *  ThinkingBlock、deepseek-harness ReasoningRow 的点击展开行为全端一致。
 *  用户点击覆盖默认态，展开后不随流式结束自动合拢（不打断阅读现场）。 */
export function ThinkingBlock({
  msg,
  expanded,
  onExpandedChange,
}: {
  msg: Extract<RemoteMessage, { kind: 'thinking' }>;
  /** 受控展开态（ToolSummary 用）：由父级跨 active 边界持有，避免子树卸载丢用户选择。 */
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
}): JSX.Element {
  const { text, streaming, createdAt, durationMs } = msg;
  const fold = useFoldDefaults();
  const controlled = expanded !== undefined;
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  // 标准档默认折叠（含流式中）；详细过程档默认展开。用户点击即听用户的，
  // 展开后不随流式结束复位。
  const open = controlled ? expanded : userOpen ?? fold.thinkingOpen;
  // 同行单行预览（双端单源）：折叠态才显示；展开后正文取代预览。
  const preview = useMemo(() => (open ? '' : thinkingPreview(text ?? '', streaming === true)), [open, text, streaming]);

  // 流式中每秒走表；结束后用定格的 durationMs
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [streaming]);
  const elapsed = streaming ? nowTick - createdAt : durationMs;

  return (
    <div className="min-w-0">
      <button
        onClick={() => {
          haptics.impact('light');
          if (controlled) onExpandedChange?.(!open);
          else setUserOpen(!open);
        }}
        className="flex w-full min-w-0 items-center gap-2 py-0.5 text-left text-[13px]"
      >
        <RowIconSlot style={{ color: streaming ? 'var(--accent)' : 'var(--ink-soft)' }}>
          <Ic name="brain" size={13} />
        </RowIconSlot>
        {streaming ? (
          <span className="activity-text shrink-0 whitespace-nowrap font-medium" data-text="Thinking">
            Thinking
          </span>
        ) : (
          <span className="shrink-0 whitespace-nowrap" style={{ color: 'var(--ink-soft)' }}>Thought{elapsed != null && elapsed > 0 ? ` for ${fmtDurationShort(elapsed)}` : ''}</span>
        )}
        {preview && (
          <span
            data-thinking-preview
            className="min-w-0 flex-1 truncate"
            style={{ color: 'var(--ink-faint)' }}
          >
            {preview}
          </span>
        )}
        {!!text && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            <Ic name={open ? 'chevD' : 'chevR'} size={12} />
          </span>
        )}
      </button>
      <Collapsible open={open && !!text}>
        {/* 外层缩进/实色左边线、正文限高与顶部渐隐遮罩统一由共享件持有（跨端唯一实现）。 */}
        <ThinkingRevealWindow
          text={text}
          streaming={streaming}
          textClassName="text-[13px]"
          maxLines={fold.thinkingMaxLines}
        />
      </Collapsible>
    </div>
  );
}

/** 活动窗/明细内的工具紧凑行（20px）：3px 刻度（self-center 对齐）
 *  + 动词（进行中 activity-text 流光）+ mono 对象 + failed/canceled 尾注。
 *
 *  **纯知情、不可展**（含 ListAgents）：活动窗是 3 行定高视窗，内联展开会把高度打穿；
 *  花名册的展开入口在组终态后的摘要展开（`ToolSummary` → `ToolLine`），或该 line 工具
 *  单独成行时（`CollapsedRow`）。 */
export function ToolRow({ msg, inWindow, repeat }: { msg: ToolCallMsg; inWindow?: boolean; repeat?: number }): JSX.Element {
  const t = useT();
  const active = isToolCallActive(msg);
  const failed = msg.status === 'failed';
  const { verb, object } = toolLabel(msg);
  const hasObject = !!object && object !== verb;
  return (
    <div className={`flex items-baseline gap-2 text-left ${inWindow ? '' : 'py-0.5'}`} style={{ minHeight: 20 }}>
      <RowIconSlot>
        <span
          className={`h-[12px] w-[3px] rounded-full ${active ? 'tool-tick-run' : ''}`}
          style={{ background: failed ? 'var(--err)' : active ? 'var(--accent)' : 'var(--ink-faint)', opacity: active || failed ? 1 : 0.5 }}
        />
      </RowIconSlot>
      <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : ''}`} data-text={verb} style={{ color: failed ? 'var(--err)' : active ? undefined : 'var(--ink-soft)' }}>
        {verb}
      </span>
      {hasObject && (
        <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
          {object}
        </span>
      )}
      {msg.matches != null && !active && (
        <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
          · {msg.matches}
        </span>
      )}
      {/* 进行中已耗时（引擎自报；活动窗是最需要它的地方 —— 长工具在这里只有一个动词）。 */}
      {active && msg.elapsedMs != null && msg.elapsedMs >= 2000 && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
          {fmtDurationShort(msg.elapsedMs)}
        </span>
      )}
      {msg.bgFallbackSettled && (
        <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
          {t('subagentMemberUnknown')}
        </span>
      )}
      {failed && (
        <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--err)' }}>
          failed
        </span>
      )}
      {msg.status === 'canceled' && (
        <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
          canceled
        </span>
      )}
      {/* 同签名快照折叠计数（活动窗紧凑行；完整展开在原位 ToolSummary）。 */}
      {repeat != null && repeat > 1 && (
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          ×{repeat}
        </span>
      )}
    </div>
  );
}

/** 无框工具明细行（桌面 ToolLine 像素移植，摘要展开区/独立工具共用）：
 *  进行中 BrandSpinner / 完成态 3px 刻度 + 动词 + mono 对象 + 命中数 +
 *  failed/canceled 尾注；有输出正文时点击展开 `<pre>` 明细手风琴。
 *  `repeat` = 同签名快照折叠计数（默认不渲染）；`children` = 自定义展开体
 *  （`SnapshotRun` 用它把被折叠的每条快照逐条渲染成 ToolLine）。 */
export function ToolLine({ msg, repeat, children }: { msg: ToolCallMsg; repeat?: number; children?: ReactNode }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 正文取回失败（detailDeferred 且 ensure() 返回 false）：行尾占位，点按重试。
  const [bodyError, setBodyError] = useState(false);
  const active = isToolCallActive(msg);
  const failed = msg.status === 'failed';
  const hasCustomBody = children != null;
  // 大正文未随帧时（detailDeferred）先按「有正文」渲染 chevron，点按取回后再展开。
  const { body, loading, ensure } = useMessageBody(msg);
  // 代理间消息类（SendMessage / ListAgents）：结果是一行 JSON，展开区给人话化的
  // 「做了什么 + 对谁做」（同源见 @shared/turnFold；手机端结果正文在 `detail` 里）；
  // 解析不出时返回 undefined → 回退原文。
  // 代理间消息类的正文可能未随帧（detailDeferred）：**先取回再解析**，否则
  // agentMessageDetail 只看 msg.detail（defer 后恒 undefined）会落到原始 JSON 回退，
  // 展开区从「做了什么 + 对谁做」退化成人话化前的 JSON 原文。
  // 标签也必须用「已取回的正文」重算 —— 否则 deferred 时 ListAgents 的计数永远出不来。
  // 末位 `?? raw` 保留既有「解析不出时原文照常进展开区（不吞原文）」语义。
  const rawDetail = msg.detail ?? body?.detail;
  // 正文已到位（内联，或别的卡取回了同一 messageBody）时清掉失败占位，避免过期报错常驻。
  useEffect(() => {
    if (rawDetail) setBodyError(false);
  }, [rawDetail]);
  const { verb, object } = toolLabel({ ...msg, detail: rawDetail });
  const hasObject = !!object && object !== verb;
  const effDetail = agentMessageDetail({ ...msg, detail: rawDetail }) ?? rawDetail;
  const canExpand = hasCustomBody || hasBody(effDetail, msg.detailDeferred) || msg.bgFallbackSettled === true;
  const matches = msg.matches;
  return (
    <div className="text-[13px]">
      <button
        onClick={() => {
          if (!canExpand) return;
          haptics.impact('light');
          if (hasCustomBody) {
            setOpen(!open);
            return;
          }
          // 已内联（或已取回）→ 直接开合；未取回 → 先取数、到位再开（避免展开区二次长高）。
          if (open || effDetail || (msg.bgFallbackSettled && !msg.detailDeferred)) {
            setOpen(!open);
            return;
          }
          setBodyError(false);
          void ensure().then((ok) => {
            if (ok || msg.bgFallbackSettled) setOpen(true);
            if (!ok) setBodyError(true);
          });
        }}
        className={`flex w-full items-baseline gap-2 text-left ${canExpand ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} color="var(--accent)" />
          ) : (
            <span
              className="h-[12px] w-[3px] rounded-full"
              style={{ background: failed ? 'var(--err)' : 'var(--ink-faint)', opacity: failed ? 1 : 0.5 }}
            />
          )}
        </RowIconSlot>
        <span
          className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : ''}`}
          data-text={verb}
          style={{ color: failed ? 'var(--err)' : active ? undefined : 'var(--ink-soft)' }}
        >
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
            {object}
          </span>
        )}
        {matches != null && !active && (
          <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
            · {matches}
          </span>
        )}
        {/* 进行中已耗时（引擎自报；与桌面同口径：只在进行中、≥2s）。 */}
        {active && msg.elapsedMs != null && msg.elapsedMs >= 2000 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'color-mix(in srgb, var(--ink-faint) 80%, transparent)' }}>
            {fmtDurationShort(msg.elapsedMs)}
          </span>
        )}
        {msg.bgFallbackSettled && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
            {t('subagentMemberUnknown')}
          </span>
        )}
        {failed && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--err)' }}>
            failed
          </span>
        )}
        {msg.status === 'canceled' && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
            canceled
          </span>
        )}
        {/* 同签名快照折叠计数：行尾等宽数字，默认不渲染（ToolLine 也被普通工具行直接使用）。 */}
        {repeat != null && repeat > 1 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
            ×{repeat}
          </span>
        )}
        {/* 正文按需取回失败：行尾占位（不静默 no-op），再次点按行即重试。 */}
        {bodyError && !loading && (
          <span className="shrink-0 text-[10.5px] leading-[20px]" style={{ color: 'var(--err)' }}>
            {t('toolBodyUnavailable')}
          </span>
        )}
        {canExpand && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            {/* loading 只替换既有 12px chevron 槽位的内容：DOM 结构与几何零变化。 */}
            {loading ? <BrandSpinner size={12} color="var(--accent)" /> : <Ic name={open ? 'chevD' : 'chevR'} size={12} />}
          </span>
        )}
      </button>
      <Collapsible open={open && (hasCustomBody || !!effDetail || msg.bgFallbackSettled === true)}>
        {msg.bgFallbackSettled && (
          <p
            className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 text-[11px] leading-5`}
            style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
          >
            {t('subagentFallbackSettled')}
          </p>
        )}
        {hasCustomBody ? (
          children
        ) : (
          <pre
            className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 max-h-56 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5`}
            style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)', overflowWrap: 'anywhere' }}
          >
            {effDetail}
          </pre>
        )}
      </Collapsible>
    </div>
  );
}

/** shell 命令卡（桌面 ShellCard 同构）：
 *  - 普通命令：单行紧凑框（终端图标 + mono 命令 + 状态 + chevron）；
 *  - 后台命令卡（`background` 运行中或 `receipt` 派发回执）：向 TaskCard 家族对齐，
 *    采用 24px 圆槽图标 + 双行卡头（标题独占首行，次行承载「后台/已派发」微标、短任务号与耗时）；
 *  - 展开区去内嵌边框（去 Box-in-Box），自动剥除引擎后台回执样板并提取日志路径，复制按钮仅图标。
 *  契约 51：严禁叠加 card-sweep 导致底边重影变粗。 */
export function ShellCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const { isCopied, copy } = useCopyFeedback();
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开（内部 max-h 内滚不变）。
  const fold = useFoldDefaults();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? fold.cardOpen;
  const fallbackSettled = msg.bgFallbackSettled === true;
  const statusActive = msg.status === 'in_progress' || msg.status === 'pending';
  const active = isToolCallActive(msg);
  // 大正文未随帧时（detailDeferred / commandDeferred）先按「有内容」渲染 chevron，
  // 点按取回全文后再展开（fetch-then-open，避免展开区二次长高）。
  const { body, loading, ensure } = useMessageBody(msg);
  const out = msg.detail ?? body?.detail;
  const exit = msg.exitCode;
  const rawCmd = msg.command ?? body?.command;
  const bgState = resolveShellBackgroundState({
    active: statusActive,
    background: msg.background,
    receipt: msg.receipt,
    fallbackSettled,
  });
  const bgReceipt = useMemo(() => parseShellBackgroundReceipt(out), [out]);
  // 原始命令行（标题是清洗后的展示标签）：展开区先给命令原文、再给输出；缺省时回落回执里的描述命令。
  const cmd = rawCmd ?? bgReceipt.descriptionCommand;
  const realOut = bgReceipt.isReceipt ? bgReceipt.outputText : out;
  const showBgNotice = (bgState.isBgCard || bgReceipt.isReceipt) && (bgReceipt.isReceipt || !realOut || !!bgReceipt.logPath);
  const expandable =
    hasBody(cmd, msg.commandDeferred) ||
    hasBody(realOut, msg.detailDeferred) ||
    showBgNotice ||
    fallbackSettled;
  // 未随帧的字段是否仍未到手（取回成功后缓存命中，判据自然转假；注意按原始 cmd 判定防回落绕过按需拉取）。
  const deferredMissing = (!!msg.commandDeferred && rawCmd === undefined) || (!!msg.detailDeferred && out === undefined);
  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (open && active && el) el.scrollTop = el.scrollHeight;
  }, [realOut, open, active]);
  // 详细过程档把「展开」变成了默认态：大正文按需下发（defer）时，卡一展开就必须
  // 自己把正文取回来，否则用户看到的是一个空的 Output，而要它出现还得先点一下
  // （那一下在当前语义里是「收起」）。经节流闸：进入可视区才排队 + 全局并发上限，
  // 长历史不打请求尖峰；取回开始即锁存，不重复请求。
  const autoFetchRef = useDeferredBodyAutoFetch(open && deferredMissing, ensure);
  const onToggle = (): void => {
    if (!expandable) return;
    // 只看**未随帧的字段**是否还没到手，不看「卡里有没有内容」——
    // shell 卡的主导形态恰恰是「command 短（内联）+ 输出超阈值（deferred）」：
    // 若以 `cmd || out` 短路，这类卡会直接展开、只显示 Command 段，输出永远取不回。
    if (open || !deferredMissing) {
      setUserOpen(!open);
      return;
    }
    void ensure().then((ok) => {
      if (ok || fallbackSettled) setUserOpen(true);
    });
  };
  const statusNode = fallbackSettled ? (
    <span className="shrink-0 text-[11.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
      {t('subagentMemberUnknown')}
    </span>
  ) : active ? (
    bgState.isBgCard ? (
      msg.elapsedMs != null && msg.elapsedMs >= 2000 ? (
        <span className="shrink-0 font-mono text-[10.5px] leading-none tabular-nums text-ink-faint">
          {fmtDurationShort(msg.elapsedMs)}
        </span>
      ) : null
    ) : (
      /* 契约 356：进行态已有 BrandSpinner 旋转动效与外框微金描边/光晕，
         严禁堆叠同义 Running… 文字；≥2s 时显示耗时数字。 */
      <span className="flex shrink-0 items-center gap-1.5 self-center">
        <BrandSpinner size={12} color="var(--accent)" />
        {msg.elapsedMs != null && msg.elapsedMs >= 2000 && (
          <span className="font-mono text-[10.5px] leading-none tabular-nums text-ink-faint">
            {fmtDurationShort(msg.elapsedMs)}
          </span>
        )}
      </span>
    )
  ) : msg.status === 'failed' ? (
    <span className="shrink-0 text-[11.5px] font-medium leading-none" style={{ color: 'var(--err)' }}>
      Failed
    </span>
  ) : msg.status === 'canceled' ? (
    <span className="shrink-0 text-[11.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
      Canceled
    </span>
  ) : exit != null && exit !== 0 ? (
    <span className="shrink-0 font-mono text-[11.5px] leading-none" style={{ color: 'var(--err)' }}>
      Exit {exit}
    </span>
  ) : (
    <span className="shrink-0 text-[11.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
      Ran
    </span>
  );
  return (
    <div
      ref={autoFetchRef}
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active
          ? 'bg-bg-panel shadow-[0_2px_12px_rgba(212,168,83,0.06)]'
          : bgState.isBgCard
            ? 'bg-bg-panel/60'
            : ''
      }`}
      style={{ borderColor: active ? 'color-mix(in srgb, var(--accent) 35%, transparent)' : 'var(--line)' }}
    >
      {bgState.isBgCard ? (
        <button
          onClick={onToggle}
          className={`flex w-full items-center gap-2.5 px-3 py-2 text-left ${expandable ? '' : 'cursor-default'}`}
        >
          <span
            className={`relative flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full transition-colors ${
              active
                ? 'bg-accent/10 text-accent ring-1 ring-accent/35'
                : msg.status === 'failed'
                  ? 'bg-err/10 text-err'
                  : 'bg-bg-hover text-ink-faint'
            }`}
            aria-hidden
          >
            <Ic name="terminalSquare" size={12} />
            {active && <AgentOrbitRing />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-h-5 items-center gap-2">
              {/* 契约 270：单行 truncate 的纵向裁剪已由全局 .truncate 轴向解耦（U5/U6），不得同元素混用 overflow-* */}
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium leading-[1.2] text-ink">
                {msg.title}
              </span>
              {expandable && (
                <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
                  {/* loading 只替换既有 12px chevron 槽位的内容：几何零变化。 */}
                  {loading ? <BrandSpinner size={12} color="var(--accent)" /> : <Ic name={open ? 'chevD' : 'chevR'} size={12} />}
                </span>
              )}
            </div>
            <div className="mt-1 flex items-center gap-1.5 font-mono text-[9.5px] text-ink-soft">
              {bgState.isBgRunning && (
                <span
                  data-badge="shell-bg"
                  data-badge-kind="bg-running"
                  className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-accent/10 px-1.5 pt-px pb-[3px] font-sans text-accent ring-1 ring-inset ring-accent/25"
                >
                  {t('subagentBackground')}
                </span>
              )}
              {bgState.isDispatched && (
                <span
                  data-badge="shell-receipt"
                  className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-bg-hover px-1.5 pt-px pb-[3px] font-sans text-ink-soft"
                >
                  {t('shellDispatched')}
                </span>
              )}
              {bgReceipt.shortTaskId && (
                <span className="min-w-0 truncate font-mono text-[10.5px] leading-none text-ink-faint">
                  #{bgReceipt.shortTaskId}
                </span>
              )}
              <span className="min-w-0 flex-1" />
              {statusNode}
            </div>
          </div>
        </button>
      ) : (
        <button
          onClick={onToggle}
          className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left ${expandable ? '' : 'cursor-default'}`}
        >
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            <Ic name="terminalSquare" size={13} />
          </span>
          {/* 契约 270：单行 truncate 的纵向裁剪已由全局 .truncate 轴向解耦（overflow-x: clip /
              overflow-y: visible，见 ui-guard U5/U6）物理解除；此处保留紧凑行高且不得同元素混用 overflow-* */}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] leading-[1.2]" style={{ color: 'var(--ink-soft)' }}>
            {msg.title}
          </span>
          {statusNode}
          {expandable && (
            <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
              {/* loading 只替换既有 12px chevron 槽位的内容：几何零变化。 */}
              {loading ? <BrandSpinner size={12} color="var(--accent)" /> : <Ic name={open ? 'chevD' : 'chevR'} size={12} />}
            </span>
          )}
        </button>
      )}
      <Collapsible open={open && expandable}>
        {fallbackSettled && !showBgNotice && (
          <div className="border-t border-line/60 bg-bg-panel/60 px-3 py-2 text-[11.5px] leading-5 text-ink-soft">
            {t('subagentFallbackSettled')}
          </div>
        )}
        {showBgNotice && (
          <div className="border-t border-line/60 bg-bg-panel/60 px-3 py-2">
            {(fallbackSettled || bgReceipt.isReceipt || !realOut) && (
              <div className="text-[11.5px] leading-5 text-ink-soft">
                {fallbackSettled ? t('subagentFallbackSettled') : active ? t('shellBgRunningNote') : t('shellBgReceiptEmpty')}
              </div>
            )}
            {bgReceipt.logPath && (
              <div className={`${fallbackSettled || bgReceipt.isReceipt || !realOut ? 'mt-1 ' : ''}flex items-center gap-2 text-[11px] leading-5`}>
                <span className="shrink-0 text-ink-faint">{t('shellLogLabel')}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-ink-soft">
                  {bgReceipt.logPath}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void copy(bgReceipt.logPath!, 'log');
                  }}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition active:scale-95 active:bg-bg-hover"
                  style={{ color: isCopied('log') ? 'var(--ok)' : 'var(--ink-faint)' }}
                  aria-label={isCopied('log') ? t('copiedShort') : t('shellCopyLog')}
                >
                  <Ic name={isCopied('log') ? 'check' : 'copy'} size={12} />
                </button>
              </div>
            )}
          </div>
        )}
        {cmd && (
          <div className="border-t px-3 py-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            {/* 微标签沿用本卡既有内联英文口径（Ran / Exit N 同族）。 */}
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                Command
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(cmd, 'cmd');
                }}
                className="flex h-6 w-6 items-center justify-center rounded-md transition active:scale-95 active:bg-bg-hover"
                style={{ color: isCopied('cmd') ? 'var(--ok)' : 'var(--ink-faint)' }}
                aria-label={isCopied('cmd') ? t('copiedShort') : t('copyCode')}
              >
                <Ic name={isCopied('cmd') ? 'check' : 'copy'} size={12} />
              </button>
            </div>
            <div className="rounded-lg bg-bg/85 px-2.5 py-2">
              <pre
                className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 scroll-quiet"
                style={{ color: 'var(--ink)', overflowWrap: 'anywhere' }}
              >
                {cmd}
              </pre>
            </div>
          </div>
        )}
        {realOut && (
          <div className="border-t px-3 py-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            <div className="mb-1.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                  Output
                </span>
                {exit != null && exit !== 0 ? (
                  <span
                    className="rounded px-1 py-0.5 font-mono text-[9.5px] font-medium leading-none"
                    style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}
                  >
                    Exit {exit}
                  </span>
                ) : msg.status === 'failed' ? (
                  <span
                    className="rounded px-1 py-0.5 text-[9.5px] font-medium leading-none"
                    style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}
                  >
                    Failed
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copy(realOut, 'out');
                }}
                className="flex h-6 w-6 items-center justify-center rounded-md transition active:scale-95 active:bg-bg-hover"
                style={{ color: isCopied('out') ? 'var(--ok)' : 'var(--ink-faint)' }}
                aria-label={isCopied('out') ? t('copiedShort') : t('copyCode')}
              >
                <Ic name={isCopied('out') ? 'check' : 'copy'} size={12} />
              </button>
            </div>
            <pre
              ref={outRef}
              className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11.5px] leading-5 scroll-quiet"
              style={{ color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}
            >
              {realOut}
            </pre>
          </div>
        )}
      </Collapsible>
    </div>
  );
}

/** 活动窗内的思考紧凑行（20px）：可点击展开推理正文手风琴。 */
export function ThinkRow({
  msg,
  expanded,
  onToggle,
  bodyVisible = true,
  renderBody,
}: {
  msg: Extract<RemoteMessage, { kind: 'thinking' }>;
  expanded: boolean;
  onToggle: () => void;
  bodyVisible?: boolean;
  renderBody?: () => ReactNode;
}): JSX.Element {
  const fold = useFoldDefaults();
  const running = msg.streaming;
  const hasText = !!msg.text;
  const verb = running ? 'Thinking' : `Thought${msg.durationMs != null && msg.durationMs > 0 ? ` for ${fmtDurationShort(msg.durationMs)}` : ''}`;
  // 同行单行预览（双端单源）：行高恒 20px，流式结束只换文案不换高度（ΔH = 0）。
  const preview = useMemo(() => (expanded ? '' : thinkingPreview(msg.text ?? '', msg.streaming === true)), [expanded, msg]);
  return (
    <>
      <button
        onClick={() => {
          if (!hasText) return;
          haptics.impact('light');
          onToggle();
        }}
        className={`flex w-full min-w-0 items-baseline gap-2 text-left ${hasText ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          <span
            className={`h-[12px] w-[3px] rounded-full ${running ? 'tool-tick-run' : ''}`}
            style={{ background: running ? 'var(--accent)' : 'var(--ink-faint)', opacity: running ? 1 : 0.5 }}
          />
        </RowIconSlot>
        <span className={`shrink-0 text-[12px] leading-[20px] ${running ? 'activity-text font-medium' : ''}`} data-text={verb} style={{ color: running ? undefined : 'var(--ink-soft)' }}>
          {verb}
        </span>
        {preview && (
          <span
            data-thinking-preview
            className="min-w-0 flex-1 truncate text-[12px] leading-[20px]"
            style={{ color: 'var(--ink-faint)' }}
          >
            {preview}
          </span>
        )}
        {hasText && (
          <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
            <Ic name={expanded ? 'chevD' : 'chevR'} size={12} />
          </span>
        )}
      </button>
      {expanded && bodyVisible && !!msg.text && (renderBody ? renderBody() : (
        <ThinkingRevealWindow
          text={msg.text}
          streaming={running}
          tone="ink-faint"
          textClassName="text-[12.5px]"
          maxLines={fold.thinkingMaxLines}
        />
      ))}
    </>
  );
}
