/**
 * ToolLine — 无框工具明细行叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * 20px 紧凑态：左侧 3px 状态刻度 + 动词 + 对象 + 命中数；进行中用 BrandSpinner +
 * `activity-text` 双层流光动词（单独渲染时无组级 spinner，这里自带），点击展开输出。
 * 既是摘要展开区的明细，也是 mcp/其它工具的兜底行。
 *
 * `repeat`：同一签名快照被折成一行时的次数（由 `collapseSnapshotRuns` 派生），
 * 仅在 >1 时于行尾渲染 `×N`；默认不传 → 与既有单条工具行逐字同形。
 *
 * **图片随行折叠**（2026-11-03 用户裁决）：`read_image` / `generate_image` / MCP
 * 截图等带图工具已在活动组内（`joinsActivityGroup` 不再否决带图工具），缩略图
 * 必须挂在本行的折叠区里 —— 默认收起时只有一行工具名，绝不再以正文兄弟块常驻
 * 露出。有图但无文本明细时本行同样可展开（否则图无入口）。
 */
import { useMemo, useState } from 'react';

import { ChevronDown, ChevronRight, Image as ImageIcon } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import { agentMessageDetail, toolLabel } from '@shared/turnFold';
import { isToolCallActive } from '@shared/toolCallActivity';
import type { UnifiedMessage } from '@shared/types';

import { BrandSpinner } from '../../brand';
import { useT } from '../../../i18n';
import { ACTIVITY_RAIL_AXIS_CLASS, RowIconSlot } from '../../RowIconSlot';
import { Collapsible } from './Collapsible';
import { ToolImages } from './ToolImages';

const EMPTY_OBJECT_INPUT_RE = /^\{\s*\}$/;

function hasToolInputPreview(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return !!trimmed && !EMPTY_OBJECT_INPUT_RE.test(trimmed);
}

function formatToolInputPreview(raw: string | undefined): string | undefined {
  if (!hasToolInputPreview(raw)) return undefined;
  const trimmed = raw!.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') return JSON.stringify(parsed, null, 2);
  } catch {
    /* keep raw */
  }
  return trimmed;
}

export function ToolLine({ msg, repeat }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; repeat?: number }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const active = isToolCallActive(msg);
  const failed = msg.status === 'failed';
  const { verb, object } = toolLabel(msg);
  const hasObject = !!object && object !== verb;
  const rawInput = msg.content?.input;
  const rawText = msg.content?.text;
  // 未回结果（或返回空串）前转录暂将 input 存入 content.text 供旧消费端预览：
  // 此时不得把入参 JSON 误喂给 agentMessageDetail 当作结果明细，也不重复渲染两遍。
  const textIsInputEcho = Boolean(rawInput && rawText && rawText.trim() === rawInput.trim());
  const detail = textIsInputEcho ? undefined : (agentMessageDetail(msg) ?? rawText);
  const hasInputPreview = hasToolInputPreview(rawInput);
  // 首次展开时才做 JSON 解析与缩进格式化，收起离场动画期间保留缓存避免高度跳变。
  const inputPreview = useMemo(() => (everOpened ? formatToolInputPreview(rawInput) : undefined), [everOpened, rawInput]);
  const matches = msg.content?.matches;
  // 展开入口 = 文本明细 / 序列化入参 / 工具输出图片（带图或带入参行即使无文本也必须能点开）。
  const imageCount = msg.content?.images?.length ?? 0;
  const expandable = !!detail || hasInputPreview || imageCount > 0 || msg.content?.bgFallbackSettled === true;
  return (
    <div className="text-ui">
      <button
        onClick={() => {
          if (!expandable) return;
          if (!open && !everOpened) setEverOpened(true);
          setOpen(!open);
        }}
        aria-expanded={expandable ? open : undefined}
        className={`group flex w-full items-baseline gap-2 text-left ${expandable ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} className="shrink-0 text-accent" />
          ) : (
            <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
          )}
        </RowIconSlot>
        <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : failed ? 'text-err' : 'text-ink-soft'}`} data-text={verb}>
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
        )}
        {matches != null && !active && (
          <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">· {matches}</span>
        )}
        {/* 进行中已耗时（同 ShellCard 口径：只在进行中、≥2s）。 */}
        {active && msg.content?.elapsedMs != null && msg.content.elapsedMs >= 2000 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {fmtDurationShort(msg.content.elapsedMs)}
          </span>
        )}
        {msg.content?.bgFallbackSettled && (
          <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">{t('subagentMemberUnknown')}</span>
        )}
        {failed && <span className="shrink-0 text-[10.5px] leading-[20px] text-err">failed</span>}
        {msg.status === 'canceled' && <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">canceled</span>}
        {repeat != null && repeat > 1 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-tool-repeat>
            ×{repeat}
          </span>
        )}
        {/* 常驻图片标识（折叠态也有）：图片折进行级折叠后，只靠 hover 才现的 chevron
            等于「图不见了」。图标常显、张数 >1 才带数字（2026-11-03 红队 F2）。 */}
        {imageCount > 0 && (
          <span
            data-tool-images={imageCount}
            className="flex shrink-0 items-center gap-0.5 self-center font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80"
          >
            <ImageIcon size={11} strokeWidth={2} aria-hidden />
            {imageCount > 1 ? imageCount : null}
            <span className="sr-only">{`${imageCount} ${imageCount === 1 ? 'image' : 'images'}`}</span>
          </span>
        )}
        {expandable &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
      <Collapsible open={open && expandable}>
        {msg.content?.bgFallbackSettled && (
          <p className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 border-line text-[11px] leading-5 text-ink-faint`}>
            {t('subagentFallbackSettled')}
          </p>
        )}
        {inputPreview && (
          <pre className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 max-h-40 overflow-auto whitespace-pre-wrap border-line font-mono text-[11px] leading-5 text-ink-faint/80`}>
            {inputPreview}
          </pre>
        )}
        {detail && (
          <pre className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 max-h-56 overflow-auto whitespace-pre-wrap border-line font-mono text-[11.5px] leading-5 text-ink-faint`}>
            {detail}
          </pre>
        )}
        <ToolImages images={msg.content?.images} />
      </Collapsible>
    </div>
  );
}
