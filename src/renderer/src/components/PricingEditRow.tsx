/**
 * PricingEditRow — 费率行编辑器（编辑既有 / 新增共用）：三档高峰值 + 可选错峰档。
 *
 * 从 `SettingsView` 抽出：那个文件已顶满架构体量基线（零字节余量，见
 * `scripts/arch-budget-baseline.json`），费率编辑器是其中最大的一块自洽子树
 * （只依赖 useT / Select / Tip 与窗口换算工具），抽出来给费率面板腾出余量，
 * 也让「编辑一行费率」的 UI 有独立落点。DOM 结构与抽出前逐字一致（既有 UI
 * 用例的选择器不受影响）。
 */

import { Plus, X } from 'lucide-react';

import type { OffpeakTimezone, PricingCurrency } from '@shared/types';
import { windowToDisplay, windowToUtc } from '@shared/offpeakWindow';
import { useT } from '../i18n';
import { Select } from './Select';
import { Tip } from './Tip';

export interface PricingEditDraft {
  model: string;
  /** 本条费率的原币（与错峰档一致）。 */
  currency: PricingCurrency;
  input: string;
  output: string;
  cacheRead: string;
  /** 按上下文长度分档（max 为空 = 无上限；多档按 max 升序）。 */
  contextTiers: Array<{ max: string; input: string; output: string; cacheRead: string }>;
  offpeak: boolean;
  opInput: string;
  opOutput: string;
  opCacheRead: string;
  /** 错峰窗口草稿的编辑/展示时区（保存时统一换算回 UTC 存储）。 */
  windowsTimezone: OffpeakTimezone;
  /** 错峰时段窗口草稿（按 windowsTimezone 显示的小时字符串对）。 */
  windows: Array<{ start: string; end: string }>;
  /** 非工作日全天谷价（法定工作日口径：周末 + 法定节假日；调休补班日按工作日）。 */
  workdaysOnly: boolean;
}
/** 错峰预填默认（DeepSeek 官方窗口 UTC；仅编辑草稿初始值，用户可改）。 */
export const OFFPEAK_WINDOWS_PRESET = [
  { start: '10', end: '1' },
  { start: '4', end: '6' },
];

/** 费率编辑行（编辑既有 / 新增共用）：三档高峰值 + 可选错峰档。 */
export function PricingEditRow({
  draft,
  setDraft,
  err,
  isNew,
  onSave,
  onCancel,
  inputCls,
  calendarDegraded,
}: {
  draft: PricingEditDraft;
  setDraft: (d: PricingEditDraft) => void;
  err: string;
  isNew: boolean;
  onSave: () => void;
  onCancel: () => void;
  inputCls: string;
  /** 日历降级态（查询失败或当年无数据）：勾选「非工作日全天谷价」时就地提示
   *  「当前只按周末判定」。传布尔而非整个状态 —— 判定口径只有一处（PricingPane），
   *  避免「可点性判定与展示判定各写一遍」的分叉。 */
  calendarDegraded: boolean;
}): JSX.Element {
  const t = useT();
  const patch = (p: Partial<PricingEditDraft>): void => setDraft({ ...draft, ...p });
  /** 费率输入只放行数字与一个小数点，非法字符直接滤掉。 */
  const numText = (v: string): string => {
    const s = v.replace(/[^\d.]/g, '');
    const dot = s.indexOf('.');
    return dot === -1 ? s : s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
  };
  /** 切换编辑时区时把窗口数值一并换算，保持同一段绝对时间不漂移。 */
  const changeTimezone = (next: OffpeakTimezone): void => {
    const converted = draft.windows.map((w) => {
      const s = Number(w.start);
      const e = Number(w.end);
      if (!Number.isFinite(s) || !Number.isFinite(e)) return w;
      const utc = windowToUtc({ start: s, end: e }, draft.windowsTimezone);
      const d = windowToDisplay(utc, next);
      return { start: String(d.start), end: String(d.end) };
    });
    patch({ windowsTimezone: next, windows: converted });
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={draft.model}
          placeholder={t('pricingModelPlaceholder')}
          onChange={(e) => patch({ model: e.target.value })}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
        />
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          <span>{t('pricingEntryCurrency')}</span>
          <Select
            value={draft.currency}
            onChange={(v) => patch({ currency: v as PricingCurrency })}
            className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none focus:border-accent"
          >
            <option value="usd">$ USD</option>
            <option value="cny">¥ CNY</option>
          </Select>
        </label>
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('pricingColRateInput')}
          <input value={draft.input} onChange={(e) => patch({ input: numText(e.target.value) })} className={inputCls} />
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('pricingColRateOutput')}
          <input value={draft.output} onChange={(e) => patch({ output: numText(e.target.value) })} className={inputCls} />
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('pricingColRateCache')}
          <input value={draft.cacheRead} onChange={(e) => patch({ cacheRead: numText(e.target.value) })} className={inputCls} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <input
            type="checkbox"
            checked={draft.contextTiers.length > 0}
            onChange={(e) => patch({ contextTiers: e.target.checked ? [{ max: '', input: '', output: '', cacheRead: '' }] : [] })}
            className="accent-accent"
          />
          {t('pricingContextTiers')}
        </label>
        {draft.contextTiers.length > 0 && (
          <button
            onClick={() => patch({ contextTiers: [...draft.contextTiers, { max: '', input: '', output: '', cacheRead: '' }] })}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Plus size={12} /> {t('pricingAddContextTier')}
          </button>
        )}
      </div>
      {draft.contextTiers.length > 0 && (
        <div className="rounded-lg border border-line bg-bg-panel px-2.5 py-2">
          <div className="space-y-1.5">
            {draft.contextTiers.map((tier, i) => (
              <div key={i} className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-ink-faint">≤</span>
                <input
                  value={tier.max}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, max: numText(e.target.value) } : x)),
                    })
                  }
                  placeholder="∞"
                  title={t('pricingContextMax')}
                  className="w-24 rounded-lg border border-line bg-bg-input px-2 py-1 text-right text-ui tabular-nums outline-none placeholder:text-ink-faint focus:border-accent"
                />
                <span className="text-[10px] text-ink-faint">tokens</span>
                <span className="text-[11px] text-ink-faint">{t('pricingColRateInput')}</span>
                <input
                  value={tier.input}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, input: numText(e.target.value) } : x)),
                    })
                  }
                  className={inputCls}
                />
                <span className="text-[11px] text-ink-faint">{t('pricingColRateOutput')}</span>
                <input
                  value={tier.output}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, output: numText(e.target.value) } : x)),
                    })
                  }
                  className={inputCls}
                />
                <span className="text-[11px] text-ink-faint">{t('pricingColRateCache')}</span>
                <input
                  value={tier.cacheRead}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, cacheRead: numText(e.target.value) } : x)),
                    })
                  }
                  className={inputCls}
                />
                <Tip content={t('remove')}>
                <button
                  disabled={draft.contextTiers.length <= 1}
                  onClick={() => patch({ contextTiers: draft.contextTiers.filter((_, j) => j !== i) })}
                  className="cursor-pointer rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                >
                  <X size={12} />
                </button>
                </Tip>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('pricingContextTiersHint')}</p>
        </div>
      )}
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <input type="checkbox" checked={draft.offpeak} onChange={(e) => patch({ offpeak: e.target.checked })} className="accent-accent" />
          {t('pricingEnableOffpeak')}
        </label>
      </div>
      {draft.offpeak && (
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
            {t('pricingColRateInput')}
            <input value={draft.opInput} onChange={(e) => patch({ opInput: numText(e.target.value) })} className={inputCls} />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
            {t('pricingColRateOutput')}
            <input value={draft.opOutput} onChange={(e) => patch({ opOutput: numText(e.target.value) })} className={inputCls} />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
            {t('pricingColRateCache')}
            <input value={draft.opCacheRead} onChange={(e) => patch({ opCacheRead: numText(e.target.value) })} className={inputCls} />
          </label>
        </div>
      )}
      {draft.offpeak && (
        <div className="rounded-lg border border-line bg-bg-panel px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-faint">
            <span className="font-medium text-ink-soft">{t('pricingWindows')}</span>
            <Select
              value={draft.windowsTimezone}
              onChange={(v) => changeTimezone(v as OffpeakTimezone)}
              className="rounded-md border border-line bg-bg-input px-1.5 py-0.5 text-ui outline-none focus:border-accent"
            >
              <option value="utc">{t('pricingTimezoneUtc')}</option>
              <option value="beijing">{t('pricingTimezoneBeijing')}</option>
            </Select>
            <span className="rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-soft">
              {draft.workdaysOnly ? t('pricingWindowsFillWorkday') : t('pricingWindowsFill')}
            </span>
            <button
              onClick={() => patch({ windows: [...draft.windows, { start: '0', end: '1' }] })}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Plus size={12} /> {t('pricingAddWindow')}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {draft.windows.map((w, i) => (
              <div key={i} className="flex items-center gap-1 rounded-md border border-line bg-bg-input px-1.5 py-1">
                <input
                  type="number"
                  min={0}
                  max={24}
                  step={0.5}
                  value={w.start}
                  title={t('pricingWindowStart')}
                  placeholder="0"
                  onChange={(e) =>
                    patch({
                      windows: draft.windows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)),
                    })
                  }
                  className="w-14 rounded border-0 bg-transparent px-1 text-right text-ui tabular-nums outline-none focus:ring-1 focus:ring-accent"
                />
                <span className="text-ink-faint">–</span>
                <input
                  type="number"
                  min={0}
                  max={24}
                  step={0.5}
                  value={w.end}
                  title={t('pricingWindowEnd')}
                  placeholder="24"
                  onChange={(e) =>
                    patch({
                      windows: draft.windows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)),
                    })
                  }
                  className="w-14 rounded border-0 bg-transparent px-1 text-right text-ui tabular-nums outline-none focus:ring-1 focus:ring-accent"
                />
                <Tip content={t('remove')}>
                <button
                  disabled={draft.windows.length <= 1}
                  onClick={() => patch({ windows: draft.windows.filter((_, j) => j !== i) })}
                  className="cursor-pointer rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                >
                  <X size={12} />
                </button>
                </Tip>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-ink-faint">
            {draft.workdaysOnly ? t('pricingWindowsHintWorkday') : t('pricingWindowsHint')}
          </p>
          {/* 非工作日全天谷价：DeepSeek 官方口径的日历条件（周末 + 法定节假日；
              调休补班日按工作日）。勾选后上方时段语义收窄为「工作日内的谷价时段」。 */}
          <label className="mt-2 flex items-center gap-1.5 border-t border-line pt-2 text-[11px] text-ink-soft">
            <input
              type="checkbox"
              checked={draft.workdaysOnly}
              onChange={(e) => patch({ workdaysOnly: e.target.checked })}
              className="accent-accent"
            />
            {t('pricingWorkdaysOnly')}
          </label>
          {draft.workdaysOnly && (
            <p className="mt-1.5 text-[11px] leading-5 text-ink-faint">
              {calendarDegraded
                ? t('pricingWorkdaysOnlyDegraded', { y: new Date().getFullYear() })
                : t('pricingWorkdaysOnlyHint')}
            </p>
          )}
          {/* 上下文分档优先于错峰档（types.ts 已声明该优先级）：两者同开时
              勾选项在命中分档的请求上**完全不生效**，不提示会让用户以为它坏了。
              这是「按上下文长度分档」与「按时间分档」两套维度撞车的必然结果。 */}
          {draft.workdaysOnly && draft.contextTiers.length > 0 && (
            <p className="mt-1.5 text-[11px] leading-5 text-warn">{t('pricingWorkdaysOnlyTierConflict')}</p>
          )}
        </div>
      )}
      <div className="flex items-center justify-end gap-2">
        {err && <span className="mr-auto text-[11px] text-err">{err}</span>}
        <button onClick={onCancel} className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
          {t('cancel')}
        </button>
        <button onClick={onSave} className="rounded-lg bg-accent px-3 py-1 text-ui font-medium text-white transition hover:opacity-90">
          {isNew ? t('pricingAdd') : t('save')}
        </button>
      </div>
    </div>
  );
}
