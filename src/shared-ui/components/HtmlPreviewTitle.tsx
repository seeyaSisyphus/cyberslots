/**
 * HtmlPreviewTitle — HTML / 代码预览卡片顶栏标题与流式在途状态纯表现组件（跨端共享）。
 *
 * 契约：
 *  - 纯表现组件（R7-P 纯净性）：不直接依赖 i18n / global store / 平台服务；
 *  - 流式在途（streaming=true）：在类型徽标右侧以间隔符隔开，呈现三星 BrandSpinner
 *    品牌脉冲与双层中性墨流光（.activity-text + data-text，Thinking 同款）；
 *  - 终态收尾（streaming=false）：在途指示器平滑卸载，还原干净纯粹的类型徽标；
 *  - 双端同构：桌面端与移动端共用本实现，由端内薄包装器注入 useT() 文案与端内 BrandSpinner。
 */

import type { ReactNode } from 'react';

export interface HtmlPreviewTitleProps {
  /** 内容类型或徽标（如 "HTML 文档" / "HTML 片段"） */
  badge: string;
  /** 是否在流式生成中 */
  streaming?: boolean;
  /** 生成中文案（如 "生成中"） */
  generatingLabel?: string;
  /** 外部资源受阻说明（可选，如 "2 个外部资源已阻断"） */
  blockedExternalLabel?: string | null;
  /** 品牌在途指示器（桌面/移动各自注入端内的 BrandSpinner） */
  spinner?: ReactNode;
  /** 外层附加类名 */
  className?: string;
}

export function HtmlPreviewTitle({
  badge,
  streaming = false,
  generatingLabel,
  blockedExternalLabel,
  spinner,
  className = '',
}: HtmlPreviewTitleProps): JSX.Element {
  return (
    <span
      className={`inline-flex min-w-0 flex-1 items-center gap-1.5 truncate text-[11px] leading-4 text-ink-faint ${className}`.trim()}
    >
      <span className="shrink-0">{badge}</span>
      {streaming && (
        <span className="inline-flex shrink-0 items-center gap-1">
          <span className="text-ink-faint">·</span>
          {spinner}
          {generatingLabel && (
            <span className="activity-text font-medium" data-text={generatingLabel}>
              {generatingLabel}
            </span>
          )}
        </span>
      )}
      {blockedExternalLabel && (
        <span className="min-w-0 truncate text-ink-faint">
          · {blockedExternalLabel}
        </span>
      )}
    </span>
  );
}

export default HtmlPreviewTitle;
