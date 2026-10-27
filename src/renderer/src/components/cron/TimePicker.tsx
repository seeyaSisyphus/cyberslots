/**
 * TimePicker — 定时任务「时间点」选择器（替代原生 <input type="time">，
 * 原生弹层是 OS 绘制、与 CyberSlots 主题不搭）。主题化下拉面板：时/分双列
 * 滚动选择 + 实时预览 + 确定。仅服务于 CronBuilder 的「添加时间点」流程。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Clock } from 'lucide-react';

import { two } from '@shared/dates';
import { useT } from '../../i18n';
import { useLayerEscape } from '../../layers/useLayerEscape';
import { useLayerParentScope } from '../../layers/LayerScope';

function Column({ current, count, onSet }: { current: number; count: number; onSet: (n: number) => void }): JSX.Element {
  const values = Array.from({ length: count }, (_, i) => i);
  const listRef = useRef<HTMLDivElement>(null);
  const selRef = useRef<HTMLButtonElement>(null);
  // 打开时把选中项滚进面板中部。
  useLayoutEffect(() => {
    selRef.current?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <div ref={listRef} className="no-scrollbar h-36 w-12 overflow-y-auto rounded-lg border border-line bg-bg-panel">
      {values.map((n) => {
        const on = n === current;
        return (
          <button
            key={n}
            ref={on ? selRef : undefined}
            onClick={() => onSet(n)}
            className={`flex h-6 w-full items-center justify-center font-mono text-[12px] transition ${
              on?'bg-accent font-semibold text-white':'text-ink-soft hover:bg-bg-hover hover:text-ink'
            }`}
          >
            {two(n)}
          </button>
        );
      })}
    </div>
  );
}

/** 时/分面板（固定定位遮罩 + 绝对定位面板，样式与 Composer Dropdown 族同源）。
 *
 *  `panelClassName` 覆盖面板的定位类：默认向上展开（`bottom-10`，CronBuilder 的
 *  行内触发钮在表单中部，向上弹不越界）；调用方触发钮位于容器顶部时（如用量页
 *  日期范围弹窗的左列）向上弹会越出容器，需传向下展开的定位类。 */
export function TimePanel({
  initial,
  onConfirm,
  onClose,
  panelClassName = 'absolute bottom-10 left-0 z-20',
}: {
  initial: string;
  onConfirm: (time: string) => void;
  onClose: () => void;
  panelClassName?: string;
}): JSX.Element {
  const t = useT();
  const [h, setH] = useState<number>(() => {
    const m = /^(\d{1,2}):/.exec(initial);
    const n = m ? Number(m[1]) : 9;
    return n >= 0 && n <= 23 ? n : 9;
  });
  const [m, setM] = useState<number>(() => {
    const m = /:(\d{2})$/.exec(initial);
    const n = m ? Number(m[1]) : 0;
    return n >= 0 && n <= 59 ? n : 0;
  });
  const okRef = useRef<HTMLButtonElement>(null);
  const parentScope = useLayerParentScope();

  // Esc 走 layer 栈（65 优先级），只关时间面板，不退出外层 ScheduledView/设置页。
  useLayerEscape(true, onClose, { scope: parentScope ?? 'window', priority: 65 });

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Enter') okRef.current?.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <div data-airspace-safe="scheduled-view-overlay" className="fixed inset-0 z-10" onClick={onClose} />
      <div className={`${panelClassName} rounded-xl border border-line bg-bg-panel shadow-lg`}>
        <div className="flex items-center gap-1 p-2">
          <Column current={h} count={24} onSet={setH} />
          <span className="self-center px-0.5 pb-9 font-mono text-[13px] text-ink-soft">:</span>
          <Column current={m} count={60} onSet={setM} />
        </div>
        <div className="flex items-center justify-between border-t border-line px-2.5 py-1.5">
          <span className="font-mono text-[12px] tabular-nums text-ink">{two(h)}:{two(m)}</span>
          <button
            ref={okRef}
            onClick={() => onConfirm(`${two(h)}:${two(m)}`)}
            className="flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90"
          >
            <Check size={11} className="translate-y-[0.5px] self-center" />
            {t('save')}
          </button>
        </div>
      </div>
    </>
  );
}

/** 时间选择触发按钮（含小时钟图标，与表单其他控件同一主题包）。 */
export function TimeTrigger({ time, onClick }: { time: string; onClick: () => void }): JSX.Element {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] text-ink transition hover:border-accent hover:text-ink"
    >
      <Clock size={11} className="text-ink-faint" />
      {time}
    </button>
  );
}
