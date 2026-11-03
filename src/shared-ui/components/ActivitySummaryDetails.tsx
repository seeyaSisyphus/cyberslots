/**
 * ActivitySummaryDetails — 完成态工具活动组摘要的展开细节（双端唯一实现）。
 *
 * 收起态保留引擎摘要的既有第二行位置；展开后顺序严格为分类明细（breakdown）→
 * 引擎摘要 → 导轨 children，groupSummary 两态各出现一次。折叠动画容器由调用点注入
 * （桌面 `Collapsible` / 移动 `Collapsible`），本件不 import 宿主组件、store 或 i18n。
 *
 * 桌面与移动仅保留一行 re-export 包装器（注册于 `scripts/shared-ui-registry.json`）；
 * `groupSummaryClassName` 保留桌面既有注入面（当前双端默认同色），缺省即共享默认类名。
 */
import type { ReactNode } from 'react';

/** 引擎摘要行默认类名（当前双端同色）。 */
const GROUP_SUMMARY_CLASS = 'truncate pl-[22px] text-[11.5px] leading-[16px] text-ink-faint';

/** 展开态分类明细：与摘要文字左缘同轴，窄容器自然换行（不 truncate）。 */
const BREAKDOWN_CLASS = 'whitespace-normal pl-[22px] text-[12px] leading-[18px] text-ink-faint';

export function ActivitySummaryDetails({
  open,
  breakdown,
  groupSummary,
  groupSummaryClassName,
  collapsible,
  children,
}: {
  open: boolean;
  /** 展开态分类明细（共享 `formatActivitySummary(..., 'expanded')`）；空串不渲染。 */
  breakdown: string;
  /** 引擎摘要原文（折叠态第二行；展开后位于分类明细之后）。 */
  groupSummary?: string;
  /** 引擎摘要行类名（兼容桌面既有注入面；缺省用共享默认类名，当前双端默认同色）。 */
  groupSummaryClassName?: string;
  /** 折叠动画容器注入（调用点传 `(body) => <Collapsible open={open}>{body}</Collapsible>`）。 */
  collapsible: (children: ReactNode) => ReactNode;
  /** 导轨明细（ShowEarlierButton + 折叠行）。 */
  children: ReactNode;
}): JSX.Element {
  const summaryClass = groupSummaryClassName ?? GROUP_SUMMARY_CLASS;
  return (
    <>
      {/* 收起态：引擎摘要保持既有第二行位置（模型原文，不翻译、不可点）。 */}
      {!open && groupSummary && (
        <div className={summaryClass} data-tool-group-summary>
          {groupSummary}
        </div>
      )}
      {collapsible(
        <>
          {/* 展开态分类明细：与摘要文字左缘同轴，窄容器自然换行（不 truncate）。 */}
          {breakdown && (
            <div className={BREAKDOWN_CLASS} data-activity-breakdown>
              {breakdown}
            </div>
          )}
          {/* 展开态：同一条引擎摘要移到分类明细之后，两态合计一份。 */}
          {open && groupSummary && (
            <div className={summaryClass} data-tool-group-summary>
              {groupSummary}
            </div>
          )}
          {children}
        </>,
      )}
    </>
  );
}
