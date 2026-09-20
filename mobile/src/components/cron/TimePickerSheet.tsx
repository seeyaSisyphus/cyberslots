/**
 * TimePickerSheet — 移动端统一风格的高质感时间选择抽屉。
 *
 * 彻底消除移动端浏览器原生的白底系统时间弹窗（<input type="time">），
 * 采用 CyberSlots 统一的主题色板、通透底衬、平滑滚动选择与触觉反馈。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Clock, X } from 'lucide-react';

import { useBackIntercept } from '../../hooks/useBackIntercept';
import { useI18nStore, useT } from '../../i18n';
import { haptics } from '../../services/haptics';
import { Sheet } from '../Sheet';

const two = (n: number): string => String(n).padStart(2, '0');

export interface TimePickerSheetProps {
  open: boolean;
  onClose: () => void;
  initial?: string;
  title?: string;
  onConfirm: (time: string) => void;
  portal?: boolean;
}

function Column({
  current,
  count,
  onSet,
  label,
}: {
  current: number;
  count: number;
  onSet: (n: number) => void;
  label: string;
}): JSX.Element {
  const values = useMemo(() => Array.from({ length: count }, (_, i) => i), [count]);
  const selRef = useRef<HTMLButtonElement>(null);

  // 打开或值变更时居中可见
  useLayoutEffect(() => {
    if (typeof selRef.current?.scrollIntoView === 'function') {
      selRef.current.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
  }, []);

  return (
    <div className="flex flex-1 flex-col items-center">
      <span className="mb-1.5 text-[11px] font-medium text-ink-faint">{label}</span>
      <div className="no-scrollbar flex h-48 w-full flex-col overflow-y-auto rounded-xl border border-line bg-bg-panel/70 p-1">
        {values.map((n) => {
          const on = n === current;
          return (
            <button
              key={n}
              ref={on ? selRef : undefined}
              type="button"
              onClick={() => {
                haptics.impact('light');
                onSet(n);
              }}
              className={`flex h-10 w-full shrink-0 items-center justify-center rounded-lg font-mono text-[14px] transition ${
                on
                  ? 'bg-accent font-semibold text-white shadow-xs'
                  : 'text-ink-soft hover:bg-bg-hover hover:text-ink active:scale-95'
              }`}
            >
              {two(n)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function TimePickerSheet({
  open,
  onClose,
  initial = '09:00',
  title,
  onConfirm,
  portal = true,
}: TimePickerSheetProps): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';

  const [h, setH] = useState<number>(() => {
    const m = /^(\d{1,2}):/.exec(initial);
    const n = m ? Number(m[1]) : 9;
    return n >= 0 && n <= 23 ? n : 9;
  });
  const [m, setM] = useState<number>(() => {
    const match = /:(\d{2})$/.exec(initial);
    const n = match ? Number(match[1]) : 0;
    return n >= 0 && n <= 59 ? n : 0;
  });

  // 打开时重置为 initial
  useEffect(() => {
    if (open) {
      const matchH = /^(\d{1,2}):/.exec(initial);
      const valH = matchH ? Number(matchH[1]) : 9;
      setH(valH >= 0 && valH <= 23 ? valH : 9);
      const matchM = /:(\d{2})$/.exec(initial);
      const valM = matchM ? Number(matchM[1]) : 0;
      setM(valM >= 0 && valM <= 59 ? valM : 0);
    }
  }, [open, initial]);

  useBackIntercept(open, onClose, { modal: 'time-picker-sheet' });

  const handleConfirm = (): void => {
    haptics.impact('medium');
    onConfirm(`${two(h)}:${two(m)}`);
    onClose();
  };

  const defaultTitle = isZh ? '选择时间' : 'Select Time';

  return (
    <Sheet open={open} onClose={onClose} dock portal={portal} dismissable cardClassName="p-4">
      {/* 头部导航与标题 */}
      <div className="mb-3 flex items-center justify-between border-b border-line pb-2.5">
        <span className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
          <Clock size={15} className="text-accent" />
          {title || defaultTitle}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('close')}
        >
          <X size={16} />
        </button>
      </div>

      {/* 居中大字实时展示 */}
      <div className="mb-3 flex flex-col items-center justify-center rounded-2xl bg-bg-panel/50 py-2.5">
        <div className="font-mono text-[32px] font-bold tracking-wider text-ink">
          {two(h)} <span className="text-accent">:</span> {two(m)}
        </div>
      </div>

      {/* 快捷整点/预设 chips */}
      <div className="mb-3 flex flex-wrap items-center justify-center gap-1.5">
        {[
          { label: '09:00', h: 9, m: 0 },
          { label: '12:00', h: 12, m: 0 },
          { label: '14:30', h: 14, m: 30 },
          { label: '18:00', h: 18, m: 0 },
          { label: '21:00', h: 21, m: 0 },
        ].map((p) => {
          const active = h === p.h && m === p.m;
          return (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                haptics.impact('light');
                setH(p.h);
                setM(p.m);
              }}
              className={`rounded-lg px-2.5 py-1 font-mono text-[11.5px] transition ${
                active
                  ? 'bg-accent-soft font-semibold text-accent ring-1 ring-accent'
                  : 'bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink active:scale-95'
              }`}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      {/* 双列滚轮选择 */}
      <div className="mb-4 flex items-center gap-3 px-2">
        <Column current={h} count={24} onSet={setH} label={isZh ? '小时 (00-23)' : 'Hour (00-23)'} />
        <span className="self-center pt-5 font-mono text-[20px] font-bold text-ink-soft">:</span>
        <Column current={m} count={60} onSet={setM} label={isZh ? '分钟 (00-59)' : 'Minute (00-59)'} />
      </div>

      {/* 底部确定大按钮 */}
      <button
        type="button"
        onClick={handleConfirm}
        className="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-accent text-[13px] font-semibold text-white shadow-sm transition hover:opacity-95 active:scale-[0.98]"
      >
        <Check size={15} />
        {t('confirm')}
      </button>
    </Sheet>
  );
}
