/**
 * ThinkingRevealWindow — 思考/推理正文的「限高 + 顶部渐隐」视窗（跨端唯一实现）。
 *
 * 桌面 `MessageItem.tsx`（ThinkingBlock 正文）、`MessageList.tsx`（活动窗内展开的
 * 推理正文）、移动 `TurnParts.tsx`（ThinkingBlock 正文 / 组内手风琴正文）四处旧实现
 * 逐字同构，现由本文件唯一持有；两端只在旧位置保留薄包装器
 * `export { ThinkingRevealWindow } from '@shared-ui/components/ThinkingRevealWindow'`，
 * 调用点改由包装器 import（契约 202：同批删除旧实现，禁止半迁移）。
 *
 * 逐字保留的行为（任一条被改写即 `ThinkingRevealWindow.test.tsx` 红）：
 *  - 外层 `ml-[6px] mt-1.5 border-l-2 border-line pl-3.5`：左缩进 + 实色左边线，
 *    渐隐遮罩只作用于正文层（不作用于此层，左边线保持实色连续）；
 *  - 正文 `no-scrollbar h-auto whitespace-pre-wrap leading-6 [overflow-wrap:anywhere]`：
 *    最大展开 5 行（5 × 24px = 120px，不足 5 行高度自适应），自动贴底、无滚动条；
 *  - 流式 `max-h-[120px]` / 终态 `max-h-72`；
 *  - 顶部遮罩只在 `scrollTop > 2`（顶部确有被卷入的行）时挂 `BODY_TOP_FADE_MASK`；
 *    遮罩常量必须从 `@shared/fadeMasks` 取，禁止在共享层再写字面量（同源契约）；
 *  - 流式中写入后自动贴底；渲染 `text.trimEnd()`（尾随空白不进入视窗）；
 *  - 渲染前先过 `stripThinkTagResidue`（`@shared/thinkTagResidue`，双端唯一真源）：
 *    只摘「整行只有 `<think>` / `</think>`」的引擎残片行，围栏代码块内与行内引用
 *    原样保留 —— 引擎分流器漏出的标签不该占满思考视窗。
 *
 * 端内差异只经 props 注入（契约 455：共享层不持有端内 i18n / 主题类名决定权）：
 * `tone`（ink-soft 思考块 / ink-faint 推理正文）、`textClassName`（13px / 12.5px）、
 * `className`（外层附加类名）。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';

import { BODY_TOP_FADE_MASK } from '@shared/fadeMasks';
import { stripThinkTagResidue } from '@shared/thinkTagResidue';
import { ACTIVITY_RAIL_AXIS_CLASS } from './RowIconSlot';

/** 正文墨色：思考块正文 `ink-soft`；活动窗/组内展开的推理正文 `ink-faint`。 */
export type ThinkingRevealTone = 'ink-soft' | 'ink-faint';

export interface ThinkingRevealWindowProps {
  /** 正文（渲染前 trimEnd，尾随空白不进入视窗）。 */
  text: string;
  /** 是否流式写入中：流式限高 120px 并自动贴底；终态限高 288px（max-h-72）。 */
  streaming: boolean;
  /** 正文墨色，默认 `ink-soft`。 */
  tone?: ThinkingRevealTone;
  /** 外层附加类名。 */
  className?: string;
  /** 正文附加类名（字号：`text-[13px]` / `text-[12.5px]`）。 */
  textClassName?: string;
  /** 详细过程档的正文限高行数（桌面 20 / 手机 10）。
   *
   *  传了本 prop 时，流式与终态都改用 `calc(N × 1lh)` 限高（`1lh` 由浏览器按
   *  **正文元素自身**的行盒解析 —— 正文自带 `leading-6`，故 N 行 != N × 12.5/13px），
   *  超出在块内滚动、流式照旧自动贴底（契约 64 的 `1lh` 口径）。
   *  不传时保持既有 `max-h-[120px]`（流式）/ `max-h-72`（终态），一个像素都不变。 */
  maxLines?: number;
  /** 视图切换重挂载时恢复阅读位置；仅首次挂载消费，后续流式正文变化仍自动贴底。 */
  restoreScrollTop?: number;
  /** 滚动位置外部快照，供折叠/窗口切换后恢复。 */
  onScrollPositionChange?: (scrollTop: number) => void;
}

export function ThinkingRevealWindow({
  text,
  streaming,
  tone = 'ink-soft',
  className = '',
  textClassName = '',
  maxLines,
  restoreScrollTop,
  onScrollPositionChange,
}: ThinkingRevealWindowProps): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);
  const initialRestore = useRef(restoreScrollTop);
  const restoredSnapshot = useRef<{ body: string; streaming: boolean } | null>(null);
  const positionCallback = useRef(onScrollPositionChange);
  positionCallback.current = onScrollPositionChange;

  // 引擎分流残片（整行只有 `<think>` / `</think>`）先摘掉再渲染；
  // 无残片时 `stripThinkTagResidue` 返回入参引用，memo 命中不重算。
  const body = useMemo(() => stripThinkTagResidue(text).trimEnd(), [text]);

  useLayoutEffect(() => {
    const el = ref.current;
    const saved = initialRestore.current;
    if (!el || saved == null) return;
    restoredSnapshot.current = { body, streaming };
    el.scrollTop = saved;
    setHasScrolledTop(el.scrollTop > 2);
    positionCallback.current?.(el.scrollTop);
  }, []);

  // 流式中新增内容自动贴底（no-scrollbar 隐藏滚动条，仍可正常滚动）；顶部遮罩仅在
  // 顶部确有被卷入的行时启用，避免首行未溢出时被提前淡化。
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const restored = restoredSnapshot.current;
    if (restored && restored.body === body && restored.streaming === streaming) return;
    restoredSnapshot.current = null;
    if (streaming) el.scrollTop = el.scrollHeight;
    setHasScrolledTop(el.scrollTop > 2);
    positionCallback.current?.(el.scrollTop);
  }, [body, streaming]);

  const handleScroll = (e: UIEvent<HTMLDivElement>): void => {
    const scrolled = e.currentTarget.scrollTop > 2;
    if (scrolled !== hasScrolledTop) setHasScrolledTop(scrolled);
    positionCallback.current?.(e.currentTarget.scrollTop);
  };

  return (
    <div data-thinking-body className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1.5 border-line ${className}`.trim()}>
      {/* 滚动视窗：向上卷入顶部时以柔和文字渐隐遮罩柔化，避免半截字硬切
          （低浓度 + 宽羽化带，不产生生硬暗带）；不加块状阴影层。 */}
      <div
        ref={ref}
        onScroll={handleScroll}
        className={`no-scrollbar h-auto whitespace-pre-wrap leading-6 ${
          tone === 'ink-faint' ? 'text-ink-faint' : 'text-ink-soft'
        } [overflow-wrap:anywhere] ${
          maxLines != null
            ? 'overflow-y-auto'
            : streaming
              ? 'max-h-[120px] overflow-y-auto'
              : 'max-h-72 overflow-y-auto'
        } ${textClassName}`.trim()}
        style={{
          // 详细档按行数限高：`1lh` 落在**正文元素自身**（自带 `leading-6`），
          // 与契约 64 的 `calc(N × 1lh + 常量)` 口径同源，不写死 px。
          ...(maxLines != null ? { maxHeight: `calc(${maxLines} * 1lh)` } : {}),
          WebkitMaskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
          maskImage: hasScrolledTop ? BODY_TOP_FADE_MASK : undefined,
        }}
      >
        {body}
      </div>
    </div>
  );
}
