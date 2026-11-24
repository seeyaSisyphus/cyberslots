import { useLongBodyFold } from '@shared-ui/hooks/useLongBodyFold';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { Md } from './MdBody';
import { RowIconSlot } from './RowIconSlot';
import { Collapsible, Ic } from './activityLeaves';

/** 长正文 markdown：超阈值默认收起（一行「展开长正文（N 字）」），点开才把 markdown
 *  挂进 DOM —— 展开是逐字全文，**不是截断**；阈值以内的正文与既有渲染逐字一致。
 *  过程流正文 / 任务书 / 结果摘要三处共用本组件（勿各自再写一份折叠）；折叠状态机
 *  在 `@shared-ui/hooks/useLongBodyFold`（与桌面同一份）。 */
export function LongBodyMd({ text, streaming, onImage, onOpenFileRef, bodyClassName }: {
  text: string;
  streaming?: boolean;
  onImage?: (src: string) => void;
  onOpenFileRef?: (path: string) => void;
  /** 仅包裹 markdown 正文本体（不包折叠开关行），确保收起态折叠钮与同流图标轴对齐。 */
  bodyClassName?: string;
}): JSX.Element {
  const t = useT();
  const { long, expanded, toggle } = useLongBodyFold(text);
  const body = <Md text={text} streaming={streaming} onImage={onImage} onOpenFileRef={onOpenFileRef} />;
  if (!long) return bodyClassName ? <div className={bodyClassName}>{body}</div> : body;
  return (
    <div>
      <button
        type="button"
        onClick={() => {
          haptics.impact('light');
          toggle();
        }}
        className="flex items-center gap-2 py-0.5 text-left text-[13px]"
        style={{ color: 'var(--ink-faint)' }}
      >
        <RowIconSlot>
          <Ic name={expanded ? 'chevD' : 'chevR'} size={12} />
        </RowIconSlot>
        <span>{expanded ? t('subagentLongBodyCollapse') : t('subagentLongBody', { n: text.length })}</span>
      </button>
      <Collapsible open={expanded}>
        <div className={bodyClassName ? `mt-1.5 ${bodyClassName}` : 'mt-1.5'}>{body}</div>
      </Collapsible>
    </div>
  );
}
