import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, ChevronUp, Image, Lightbulb, Play, Copy, Check, Target, Terminal } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins, markdownUrlTransform } from './mdPlugins';
import { MobileMdLink } from './MobileMdLink';

import type { RemoteMessage, RemoteRaceResult } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';
import { Lightbox } from './Lightbox';
import { PromptActionMenu } from './PromptActionMenu';
import { RowIconSlot, ThinkingBlock } from './TurnParts';
import { useLongPress } from '../hooks/useLongPress';
import { useT } from '../i18n';
import { MdFenceScope, MdStreamingContext } from './mdFence';
import MdPre from './MdCodeBlock';
import { haptics } from '../services/haptics';
import { sanitizeGoalSystemMessage } from '@shared/goal';
import { fileChipMarker, fileChipName, looksLikeFilePath, splitTextByMarkers } from '@shared/fileChips';
import FileIcon from './workspace/fileIcons';
import { MdInPreContext } from './mdFence';
import type { RemoteSelectionRef } from '../rpc/protocol';

const STATUS_LABEL: Record<string, string> = {
  pending: '排队',
  in_progress: '执行中',
  completed: '完成',
  failed: '失败',
  canceled: '已取消',
  proposed: '提议',
};

/** MessageBubble — RemoteMessage 全类型渲染（规格 §5.4）：
 *  tool_call 只渲染标题+状态+耗时（不渲染 content/diff/patch）；
 *  历史 permission/ask_user 锁卡；markdown 走 react-markdown（默认转义 HTML）；
 *  user 消息可带本机预览图（乐观气泡）或等高骨架占位（历史投影只回传张数，回包后原位替换）；
 *  图片（附件预览 / 正文 markdown 图）点击全屏放大查看。 */
export function MessageBubble({
  msg,
  previews,
  onCopyUserPrompt,
  onRequestUndo,
  canUndo = true,
  onBusyUndoClick,
  onImplementPlan,
  onOpenFileRef,
  onOpenSelection,
  busy = false,
}: {
  msg: RemoteMessage;
  previews?: string[];
  onCopyUserPrompt?: (text: string) => void;
  onRequestUndo?: (msgId: string, text: string) => void;
  canUndo?: boolean;
  onBusyUndoClick?: () => void;
  onImplementPlan?: (msgId: string) => void;
  /** 文件引用点击打开预览（用户气泡魔法贴 + AI 正文行内 FileChip 共用通道）。 */
  onOpenFileRef?: (path: string) => void;
  /** 选区/批注魔法贴点击打开快照查看。 */
  onOpenSelection?: (messageId: string, ref: RemoteSelectionRef) => void;
  busy?: boolean;
}): JSX.Element | null {
  // 图片灯箱：本气泡内任意图（附件预览/markdown 图）共用一个全屏查看器。
  const [zoom, setZoom] = useState<string | null>(null);
  switch (msg.kind) {
    case 'user':
      if (msg.raceResult || isRaceResultText(msg.text)) {
        return <RaceResultCard result={msg.raceResult} rawText={msg.text} onImage={setZoom} />;
      }
      return (
        <UserMessageBubble
          msg={msg}
          previews={previews}
          onCopy={onCopyUserPrompt}
          onUndo={onRequestUndo}
          canUndo={canUndo}
          onBusyClick={onBusyUndoClick}
          onOpenFileRef={onOpenFileRef}
          onOpenSelection={onOpenSelection}
        />
      );
    case 'text':
      if (msg.planDoc) {
        return (
          <>
            <PlanDocCard msg={msg} onImage={setZoom} onImplement={onImplementPlan} busy={busy} />
            <Lightbox srcs={zoom ? [zoom] : []} index={zoom ? 0 : null} onIndexChange={() => {}} onClose={() => setZoom(null)} />
          </>
        );
      }
      return (
        <>
          <Md text={msg.text} onImage={setZoom} streaming={msg.streaming} onOpenFileRef={onOpenFileRef} />
          <Lightbox srcs={zoom ? [zoom] : []} index={zoom ? 0 : null} onIndexChange={() => {}} onClose={() => setZoom(null)} />
        </>
      );
    case 'thinking':
      return <ThinkingBlock msg={msg} />;
    case 'tool_call': {
      const color =
        msg.status === 'completed' ? 'var(--ok)' : msg.status === 'failed' || msg.status === 'canceled' ? 'var(--err)' : 'var(--warn)';
      return (
        <div className="flex items-baseline gap-2 rounded-xl border px-2.5 py-1.5 text-[11.5px]" style={{ borderColor: 'color-mix(in srgb, var(--line) 70%, transparent)' }}>
          <span style={{ color }}>●</span>
          <span className="min-w-0 flex-1 truncate">{msg.title || msg.toolName || msg.toolKind}</span>
          <span style={{ color: 'var(--ink-faint)' }}>{STATUS_LABEL[msg.status] ?? msg.status}</span>
          {msg.durationMs != null && (
            <span style={{ color: 'var(--ink-faint)' }}>{msg.durationMs >= 1000 ? `${(msg.durationMs / 1000).toFixed(1)}s` : `${msg.durationMs}ms`}</span>
          )}
        </div>
      );
    }
    case 'plan':
      return <TodoCard entries={msg.entries} />;
    case 'error':
      return (
        <div
          className="flex items-start gap-1.5 min-w-0 max-w-full rounded-xl px-3 py-2 text-[12px] leading-relaxed"
          style={{
            background: 'color-mix(in srgb, var(--err) 10%, transparent)',
            color: 'var(--err)',
            overflowWrap: 'anywhere',
            wordBreak: 'break-word',
          }}
        >
          <span className="shrink-0 select-none leading-relaxed">✗</span>
          <div
            className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] break-words leading-relaxed"
            style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
          >
            {msg.message}
          </div>
        </div>
      );
    case 'system':
      return (
        <div
          className="text-center text-[11px] min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] break-words px-2"
          style={{ color: 'var(--ink-faint)', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
        >
          — {sanitizeGoalSystemMessage(msg.text)} —
        </div>
      );
    default:
      // turn_end 由 TurnStats 渲染（SessionPage 管线分流），不经过本组件。
      return null;
  }
}

/** 计划卡片 — 桌面 PlanDocCard 移动端同构：包含 💡 头部、复制、Markdown 正文及底部「按此计划实施」执行入口。 */
function PlanDocCard({
  msg,
  onImage,
  onImplement,
  busy = false,
}: {
  msg: Extract<RemoteMessage, { kind: 'text' }>;
  onImage: (src: string) => void;
  onImplement?: (msgId: string) => void;
  busy?: boolean;
}): JSX.Element {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const copy = (): void => {
    void navigator.clipboard.writeText(msg.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="overflow-hidden rounded-[22px] border border-line/70 bg-bg-panel shadow-sm">
      {/* 头部：💡 Plan + 复制按钮 */}
      <div className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          {msg.streaming ? (
            <BrandSpinner size={13} color="var(--accent)" />
          ) : (
            <Lightbulb size={14} className="text-accent" />
          )}
          <span className="text-[12.5px] font-semibold tracking-wide text-ink-soft">
            {msg.streaming ? 'Plan (正在规划…)' : 'Plan'}
          </span>
        </div>
        {!msg.streaming && (
          <button
            type="button"
            onClick={copy}
            className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
            <span>{copied ? t('copied') : t('planCopy')}</span>
          </button>
        )}
      </div>

      {/* 正文 Markdown */}
      <div className="p-3.5">
          <Md text={msg.text} onImage={onImage} streaming={msg.streaming} />
      </div>

      {/* 卡片底部操作：按此计划实施 */}
      {!msg.streaming && onImplement && (
        <div className="border-t border-line bg-bg/50 px-3.5 py-2.5">
          <div className="flex justify-end">
            <button
              disabled={busy || msg.planImplemented}
              onClick={() => onImplement(msg.id)}
              className={`inline-flex items-center gap-1.5 rounded-full border border-line bg-bg px-3.5 py-1.5 text-[12px] font-medium shadow-xs transition ${
                msg.planImplemented
                  ? 'cursor-not-allowed opacity-50 text-ink-faint'
                  : busy
                    ? 'cursor-not-allowed opacity-40 text-ink-soft'
                    : 'text-ink-soft hover:border-accent hover:text-ink active:scale-[0.98]'
              }`}
            >
              {msg.planImplemented ? (
                <Check size={12} className="text-ok" />
              ) : (
                <Play size={12} fill="currentColor" className="text-accent" />
              )}
              <span>{msg.planImplemented ? t('planImplementedState') : t('planImplement')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 解析消息文本是否为赛马结果汇报（兼容离线/未带 raceResult 字段的历史消息）。 */
function isRaceResultText(text: string): boolean {
  return (
    text.includes('【最终方案') &&
    (text.startsWith('以下是刚完成的方案赛马结果') || text.includes('【任务】') || text.includes('【执行结果】'))
  );
}

function parseRaceResultText(text: string): {
  prompt: string;
  finalPlan: string;
  version: number;
  auditPassed: boolean;
  overridden: boolean;
  raceId?: string;
} {
  const vMatch = text.match(/【最终方案\s*v?(\d+)】/i);
  const version = vMatch ? parseInt(vMatch[1] ?? '1', 10) : 1;

  let prompt = '';
  const taskMatch = text.match(/【任务】\s*([\s\S]*?)(?=【最终方案|$)/);
  if (taskMatch && taskMatch[1]) {
    prompt = taskMatch[1].trim();
  }

  let finalPlan = '';
  const planMatch = text.match(/【最终方案\s*v?\d*】\s*([\s\S]*?)(?=【执行结果】|$)/);
  if (planMatch && planMatch[1]) {
    finalPlan = planMatch[1].trim();
  } else {
    finalPlan = text;
  }

  const auditPassed = text.includes('审计通过');
  const overridden = text.includes('人工放行') || text.includes('审计未通过');

  return { prompt, finalPlan, version, auditPassed, overridden };
}

/** 赛马结果卡片 — 移动端与桌面端同构（可折叠查看最终方案正文，底部可直达赛马全程）。 */
function RaceResultCard({
  result,
  rawText,
  onImage,
}: {
  result?: RemoteRaceResult;
  rawText: string;
  onImage: (src: string) => void;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => (!result ? parseRaceResultText(rawText) : null), [result, rawText]);

  const version = result?.version ?? parsed?.version ?? 1;
  const finalPlan = result?.finalPlan ?? parsed?.finalPlan ?? rawText;
  const auditPassed = result ? result.auditPassed : (parsed?.auditPassed ?? true);
  const overridden = result ? (!!result.overridden || (result.delivered && !result.auditPassed)) : (parsed?.overridden ?? false);
  const delivered = result ? result.delivered : true;
  const effectiveRaceId = result?.raceId ?? parsed?.raceId;
  const repairRound = result?.repairRound ?? 0;

  return (
    <div className="my-1.5 overflow-hidden rounded-[22px] border border-line/70 bg-bg-panel shadow-sm">
      {/* 标题行：点击折叠/展开 */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left transition active:bg-bg-hover"
      >
        <span className="text-[14px] leading-none select-none">🏇</span>
        <span className="text-[13px] font-semibold text-ink">{t('raceResultTitle')}</span>
        <span className="rounded-md border border-line/60 px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
          v{version}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
              auditPassed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'
            }`}
          >
            {auditPassed ? t('raceResultAuditPassed') : t('raceResultAuditFailed')}
          </span>
          <span
            className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
              overridden
                ? 'bg-warn/10 text-warn'
                : delivered
                  ? 'bg-ok/10 text-ok'
                  : 'bg-err/10 text-err'
            }`}
          >
            {overridden
              ? t('raceResultDeliveredOverride')
              : delivered
                ? t('raceResultDelivered')
                : t('raceResultNotDelivered')}
          </span>
          {repairRound > 0 && (
            <span className="rounded-md bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-faint">
              {t('raceResultRepairRound', { n: repairRound })}
            </span>
          )}
        </div>
        <span className="ml-auto shrink-0 text-ink-faint">
          <ChevronDown size={14} className={`transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>

      {overridden && (
        <div className="border-t border-warn/20 bg-warn/5 px-3.5 py-1.5 text-[11px] text-warn">
          {t('raceResultOverrideNotice')}
        </div>
      )}

      {/* 展开后的最终方案正文 */}
      {open && (
        <div className="max-h-[60vh] overflow-y-auto border-t border-line/60 p-3.5">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
            {t('raceResultFinalPlan')}
          </div>
          {finalPlan.trim().length < 100 && (
            <div className="mb-2 rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
              {t('raceResultPlanShortWarning')}
            </div>
          )}
          <Md text={finalPlan} onImage={onImage} />
        </div>
      )}

      {/* 底部操作行 */}
      <div className="flex items-center justify-between border-t border-line/60 bg-bg/40 px-3.5 py-2">
        {effectiveRaceId ? (
          <button
            type="button"
            onClick={() => {
              location.hash = `#race/${effectiveRaceId}`;
            }}
            className="flex items-center gap-1 rounded-lg border border-line bg-bg px-2.5 py-1 text-[11px] font-medium text-ink-soft shadow-xs transition active:scale-95"
          >
            <ArrowUpRight size={12} />
            <span>{t('raceResultViewFull')}</span>
          </button>
        ) : <span />}
        <span className="text-[10.5px] text-ink-faint">{t('raceResultAskHint')}</span>
      </div>
    </div>
  );
}

/** 用户气泡折叠阈值：text-[13.5px] 约 10 行。 */
const USER_TEXT_CLAMP_PX = 220;

/** 文件引用胶囊（用户气泡魔法贴 + AI 正文行内代码 FileChip 共用）：视觉对齐
 *  桌面 FileChip（border-line 细边框 + mono 0.9em 全路径 + align-baseline，
 *  1px 光学下移由 .file-chip 承载）；onOpen 缺省时退化为纯展示（无按钮语义）。 */
function FileRefChip({ path, onOpen }: { path: string; onOpen?: (path: string) => void }): JSX.Element {
  const base = path.split(/[\\/]/).pop() ?? path;
  const inner = (
    <>
      {/* 图标 -translate-y-px 光学校正与桌面 FileChip 同手法（items-center 几何居中
          后图标墨迹偏底部，上移 1px 与 mono 文字质量中心重合）。 */}
      <span className="inline-flex shrink-0 -translate-y-px self-center">
        <FileIcon name={base} size={12} />
      </span>
      <span className="truncate">{path}</span>
    </>
  );
  const cls = 'file-chip inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-px align-baseline font-mono text-[0.9em] text-ink-soft';
  if (!onOpen) return <span className={cls}>{inner}</span>;
  return (
    <button type="button" onClick={() => onOpen(path)} className={`${cls} transition active:bg-bg-hover active:text-ink`}>
      {inner}
    </button>
  );
}

/** AI 正文行内代码分流（桌面 MdCode 同契约）：非围栏块内且内容像文件路径
 *  （共享 looksLikeFilePath 单实现）→ 可点击 FileChip；onOpenFileRef 缺省
 *  （赛马泳道/分支对话等无文件预览通道场景）退化为普通行内代码。 */
function MdCodeChip({ className, children, onOpenFileRef }: { className?: string; children?: ReactNode; onOpenFileRef?: (path: string) => void }): JSX.Element {
  const inPre = useContext(MdInPreContext);
  const raw = typeof children === 'string' ? children : null;
  if (!inPre && raw && onOpenFileRef && looksLikeFilePath(raw)) {
    return <FileRefChip path={raw.trim()} onOpen={onOpenFileRef} />;
  }
  return <code className={className}>{children}</code>;
}

/** 选区/批注魔法贴胶囊（用户气泡）：代码选区 = 文件图标 + 名 + #L 行号副标签；
 *  终端选区 = Terminal 图标 + 名 + N 行副标签；批注 = 🔖 + 批注文案。
 *  点击经 onOpen 打开快照查看抽屉（onOpen 缺省 = 纯展示）。 */
function SelRefChip({ selRef, onOpen }: { selRef: RemoteSelectionRef; onOpen?: (ref: RemoteSelectionRef) => void }): JSX.Element {
  const icon =
    selRef.kind === 'terminal' ? (
      <Terminal size={11} className="shrink-0" />
    ) : selRef.kind === 'annotation' ? (
      <span className="shrink-0 text-[10px] leading-none">🔖</span>
    ) : (
      <FileIcon name={selRef.name} size={12} className="shrink-0" />
    );
  const inner = (
    <>
      <span className="inline-flex shrink-0 -translate-y-px self-center">{icon}</span>
      <span className="truncate">{selRef.name}</span>
      {selRef.rangeLabel && (
        <span className="shrink-0 font-mono text-[0.85em]" style={{ color: 'var(--ink-faint)' }}>
          {selRef.rangeLabel.trim()}
        </span>
      )}
    </>
  );
  const cls = 'file-chip inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-px align-baseline text-[0.9em] text-ink-soft';
  if (!onOpen) return <span className={cls}>{inner}</span>;
  return (
    <button type="button" onClick={() => onOpen(selRef)} className={`${cls} transition active:bg-bg-hover active:text-ink`}>
      {inner}
    </button>
  );
}

function UserMessageBubble({
  msg,
  previews,
  onCopy,
  onUndo,
  canUndo = true,
  onBusyClick,
  onOpenFileRef,
  onOpenSelection,
}: {
  msg: Extract<RemoteMessage, { kind: 'user' }>;
  previews?: string[];
  onCopy?: (text: string) => void;
  onUndo?: (msgId: string, text: string) => void;
  canUndo?: boolean;
  onBusyClick?: () => void;
  /** 文件魔法贴点击打开预览（缺省 = 无文件预览通道，胶囊纯展示）。 */
  onOpenFileRef?: (path: string) => void;
  /** 选区/批注魔法贴点击打开快照查看（缺省 = 胶囊纯展示）。 */
  onOpenSelection?: (messageId: string, ref: RemoteSelectionRef) => void;
}): JSX.Element {
  const t = useT();
  const [zoomIndex, setZoomIndex] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [targetRect, setTargetRect] = useState<DOMRect | null>(null);
  // 魔法贴切分：文件附件（fileAttachments）与选区/批注（selections，marker 由桌面
  // 主进程预计算）合成候选标记，把正文里的标记原位切回胶囊（共享 fileChips 单实现，
  // 与桌面气泡同口径；无命中 → null 原样纯文本渲染）。
  const chipSegs = useMemo(() => {
    type Seg = { type: 'file'; name: string; path: string } | { type: 'sel'; ref: RemoteSelectionRef };
    const markers: { marker: string; seg: Seg }[] = [];
    for (const p of msg.fileAttachments ?? []) {
      markers.push({ marker: fileChipMarker(p), seg: { type: 'file', name: fileChipName(p), path: p } });
    }
    for (const s of msg.selections ?? []) {
      markers.push({ marker: s.marker, seg: { type: 'sel', ref: s } });
    }
    return splitTextByMarkers(msg.text, markers);
  }, [msg.text, msg.fileAttachments, msg.selections]);
  // 超长提问折叠（桌面端同款）：默认限高约 10 行，确实溢出才显展开/收起。
  const [textExpanded, setTextExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = textRef.current;
    if (el) setOverflowing(el.scrollHeight > USER_TEXT_CLAMP_PX + 2);
  }, [msg.text]);

  const longPress = useLongPress({
    threshold: 350,
    moveThreshold: 8,
    onLongPress: (_el, rect) => {
      setTargetRect(rect);
      setMenuOpen(true);
    },
  });

  return (
    <div className="flex justify-end pt-3 pb-1">
      <div className="max-w-[85%]">
        <div
          {...longPress}
          className="min-w-0 select-none rounded-[22px] px-4 py-2.5 text-[13.5px] leading-relaxed shadow-sm"
          style={{
            background: 'var(--bg-hover)',
            border: '1px solid color-mix(in srgb, var(--line) 75%, transparent)',
            boxShadow: '0 1px 2px rgba(0, 0, 0, 0.03)',
            color: 'var(--ink)',
            touchAction: 'pan-y',
            WebkitTouchCallout: 'none',
            WebkitUserSelect: 'none',
            userSelect: 'none',
          }}
        >
          {msg.steer && <div className="mb-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>steer</div>}
        {previews && previews.length > 0 && (
          <div className="mb-1 flex flex-wrap gap-1">
            {previews.map((u, i) => (
              <img
                key={u}
                src={u}
                alt=""
                onClick={(e) => {
                  e.stopPropagation();
                  setZoomIndex(i);
                }}
                className="h-16 w-16 cursor-zoom-in rounded-xl object-cover active:opacity-70"
              />
            ))}
          </div>
        )}
        {!previews?.length && !!msg.imageCount && (
          // 等高骨架格：与缩略图网格同容器（mb-1/flex-wrap/gap-1）同格尺寸（h-16 w-16），
          // 图片回包后原位替换，列表高度不变、滚动零位移；桌面读不到图时定格为静态占位。
          <div className="mb-1 flex flex-wrap gap-1">
            {Array.from({ length: msg.imageCount }, (_, i) => (
              <div key={i} className="img-ph h-16 w-16 rounded-xl">
                <Image size={18} strokeWidth={1.5} />
              </div>
            ))}
          </div>
        )}
        <div className="relative">
          <div
            ref={textRef}
            className="whitespace-pre-wrap overflow-hidden [overflow-wrap:anywhere] break-words"
            style={{
              maxHeight: textExpanded || !overflowing ? undefined : USER_TEXT_CLAMP_PX,
              overflowWrap: 'anywhere',
              wordBreak: 'break-word',
            }}
          >
            {chipSegs
              ? chipSegs.map((seg, i) =>
                  seg.type === 'text' ? (
                    <span key={i}>{seg.text}</span>
                  ) : seg.type === 'file' ? (
                    <FileRefChip key={`${seg.path}#${i}`} path={seg.path} onOpen={onOpenFileRef} />
                  ) : (
                    <SelRefChip key={`${seg.ref.id}#${i}`} selRef={seg.ref} onOpen={onOpenSelection ? (r) => onOpenSelection(msg.id, r) : undefined} />
                  ),
                )
              : msg.text}
          </div>
          {overflowing && !textExpanded && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-12 rounded-b-[22px]"
              style={{ background: 'linear-gradient(to top, var(--bg-hover), transparent)' }}
            />
          )}
        </div>
        {overflowing && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setTextExpanded((v) => !v);
            }}
            className="mt-1 flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] transition active:opacity-70"
            style={{ color: 'var(--ink-faint)' }}
          >
            {textExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {textExpanded ? t('collapse') : t('expand')}
          </button>
        )}
        </div>
        {msg.sentAsGoal && (
          <div className="mt-1 flex items-center justify-end gap-1 pr-1 text-[11px] text-ink-faint">
            <Target size={10} />
            {t('sentAsGoal')}
          </div>
        )}
      </div>
      <Lightbox
        srcs={previews ?? []}
        index={zoomIndex}
        onIndexChange={setZoomIndex}
        onClose={() => setZoomIndex(null)}
      />
      <PromptActionMenu
        open={menuOpen}
        targetRect={targetRect}
        onClose={() => setMenuOpen(false)}
        onCopy={() => onCopy?.(msg.text)}
        onUndo={() => onUndo?.(msg.id, msg.text)}
        canUndo={canUndo}
        onBusyClick={onBusyClick}
      />
    </div>
  );
}

/** 待办卡片 — 桌面 TodoCard / PlanWidget 像素移植：折叠箭头 + 待办标题 + 进度计数 Header。 */
function TodoCard({ entries }: { entries: Extract<RemoteMessage, { kind: 'plan' }>['entries'] }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(true);
  if (!entries || entries.length === 0) return null;
  const done = entries.filter((e) => e.status === 'completed').length;
  const total = entries.length;

  return (
    <div className="overflow-hidden rounded-xl border text-[13px] transition" style={{ borderColor: 'color-mix(in srgb, var(--line) 70%, transparent)', background: 'var(--bg-panel)' }}>
      <button
        onClick={() => {
          haptics.impact('light');
          setOpen(!open);
        }}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <ChevronRight
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          style={{ color: 'var(--ink-faint)' }}
        />
        <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
          {t('todoLabel')}
        </span>
        <span className="flex-1" />
        <span className="shrink-0 font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          {done}/{total}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 border-t px-3 py-2.5" style={{ borderColor: 'var(--line)' }}>
          {entries.map((e, i) => (
            <div key={i} className="flex items-baseline gap-2 text-[13px]">
              <RowIconSlot>
                {e.status === 'completed' ? (
                  <CircleCheckIcon size={13} style={{ color: 'var(--ink-faint)' }} />
                ) : e.status === 'in_progress' ? (
                  <BrandSpinner size={13} color="var(--accent)" />
                ) : (
                  <CircleIcon size={13} style={{ color: 'var(--ink-faint)' }} />
                )}
              </RowIconSlot>
              <span
                className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]"
                style={{
                  color: e.status === 'completed' ? 'var(--ink-soft)' : e.status === 'in_progress' ? 'var(--ink)' : 'var(--ink)',
                  fontWeight: e.status === 'in_progress' ? 500 : undefined,
                  overflowWrap: 'anywhere',
                  wordBreak: 'break-word',
                }}
              >
                {e.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 待办圆圈 — 桌面 lucide Circle 同路径。 */
function CircleIcon({ size, style }: { size: number; style?: React.CSSProperties }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 self-center"
      style={style}
    >
      <circle cx="12" cy="12" r="10" />
    </svg>
  );
}

/** 完成圆圈勾 — 桌面 lucide CircleCheck 同路径。 */
function CircleCheckIcon({ size, style }: { size: number; style?: React.CSSProperties }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0 self-center"
      style={style}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** 稳定的 pre 渲染器：流式更新/渐进前插导致父级重渲染时，ReactMarkdown 的
 *  inline components 若每次都是新函数，会被 React 当作不同类型而卸载重建 code
 *  节点，横向滚动位置随之归零。模块级常量保证同一代码块实例在重渲染中存活。 */
function StableMdPre({ children }: { children?: ReactNode }): JSX.Element {
  return <MdPre>{children}</MdPre>;
}


function Md({ text, onImage, streaming = false, onOpenFileRef }: { text: string; onImage: (src: string) => void; streaming?: boolean; onOpenFileRef?: (path: string) => void }): JSX.Element {
  return (
    <MdStreamingContext.Provider value={streaming}>
      <MdFenceScope text={text}>
        <div className="md-body">
          <ReactMarkdown
            remarkPlugins={defaultRemarkPlugins}
            urlTransform={markdownUrlTransform}
            rehypePlugins={defaultRehypePlugins}
            components={{
              pre: StableMdPre,
              // 行内代码像文件路径 → 可点击 FileChip（桌面 MessageItem MdCode 同契约）；
              // 围栏块内由 MdInPreContext 排除，路径代码块保持源码渲染。
              code: (props) => <MdCodeChip {...props} onOpenFileRef={onOpenFileRef} />,
              // 本地文件链接 → 调用方打开文件预览面板（手机端无浏览器入口）；
              // http(s) 与不认识的 href 保持默认锚点行为。
              a: (props) => <MobileMdLink {...props} onOpenFile={onOpenFileRef} />,
              img: (props) => (
                <img
                  {...props}
                  onClick={() => typeof props.src === 'string' && onImage(props.src)}
                  className="max-w-full cursor-zoom-in rounded-xl"
                  style={{ maxHeight: 320, objectFit: 'contain' }}
                />
              ),
            }}
          >
            {text}
          </ReactMarkdown>
        </div>
      </MdFenceScope>
    </MdStreamingContext.Provider>
  );
}
