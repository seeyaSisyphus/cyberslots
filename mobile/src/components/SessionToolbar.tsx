import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';

import type { PermissionMode, SessionRuntimeView } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { MobileSelect } from './SelectSheet';

/** ContextRing — 上下文占用圆环（桌面 Composer 同款视觉）：环色随占比
 *  ink-faint→warn→err；点按弹信息卡（百分比大字 + 分段进度条 + 已用/剩余/窗口），
 *  卡内提供主动压缩入口（桌面 ContextRing 同款能力）。 */
export function ContextRing({
  sessionId,
  runtime,
  busy = false,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  /** 当前回合/投递在途：与桌面 ContextRing 同口径，busy 时不提供压缩按钮。 */
  busy?: boolean;
}): JSX.Element | null {
  const t = useT();
  const compactSession = useRemoteStore((s) => s.compactSession);
  const [open, setOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const card = useEnterLeave(open, 160);
  const usage = runtime?.usage;
  if (!usage || usage.size <= 0) return null;
  const supportsCompact = runtime?.capabilities?.compact !== false;
  const pct = Math.min(1, usage.used / usage.size);
  const R = 6.5;
  const CIRC = 2 * Math.PI * R;
  const color = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink-faint)';
  const barColor = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--accent)';
  const fmtTokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}K` : String(n));

  const startCompact = (): void => {
    if (compacting) return;
    haptics.impact('light');
    setCompacting(true);
    // 成功后才收卡；失败保留卡面便于用户重试（store 内已 toast 原因）。
    void compactSession(sessionId)
      .then(() => setOpen(false))
      .catch(() => undefined)
      .finally(() => setCompacting(false));
  };

  return (
    <div className="relative shrink-0 self-center">
      <button onClick={() => setOpen(!open)} aria-label={t('contextUsage')} aria-busy={compacting} className="flex h-7 w-7 items-center justify-center">
        <svg width="17" height="17" viewBox="0 0 17 17">
          <circle cx="8.5" cy="8.5" r={R} fill="none" stroke="var(--line)" strokeWidth="2.5" />
          <circle
            cx="8.5"
            cy="8.5"
            r={R}
            fill="none"
            stroke={color}
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={`${pct * CIRC} ${CIRC}`}
            transform="rotate(-90 8.5 8.5)"
          />
        </svg>
      </button>
      {card.mounted && (
        <>
          <div
            className={`fixed inset-0 z-30 ${card.leaving ? 'overlay-out' : 'overlay-in'}`}
            style={card.leaving ? { pointerEvents: 'none' } : undefined}
            onClick={() => setOpen(false)}
          />
          <div
            className={`absolute bottom-9 right-0 z-40 w-64 rounded-2xl border border-line bg-bg p-4 shadow-xl ${card.leaving ? 'pop-out' : 'pop-in'}`}
            style={{ pointerEvents: card.leaving ? 'none' : undefined }}
          >
            <div className="mb-3 flex items-baseline justify-between">
              <span className="text-[13px] font-semibold text-ink">{t('contextUsage')}</span>
              <span className="text-lg font-semibold tabular-nums" style={{ color: pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink)' }}>
                {Math.round(pct * 100)}%
              </span>
            </div>
            <div className="mb-3 h-2 overflow-hidden rounded-full bg-bg-active">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${pct * 100}%`, background: barColor }}
              />
            </div>
            <div className="mb-3 space-y-1.5 text-[11.5px]">
              <div className="flex justify-between">
                <span className="text-ink-faint">{useI18nStore.getState().locale === 'zh' ? '已用' : 'Used'}</span>
                <span className="font-mono tabular-nums text-ink">{fmtTokens(usage.used)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">{useI18nStore.getState().locale === 'zh' ? '剩余' : 'Remaining'}</span>
                <span className="font-mono tabular-nums text-ink">{fmtTokens(Math.max(0, usage.size - usage.used))}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">{useI18nStore.getState().locale === 'zh' ? '窗口' : 'Window'}</span>
                <span className="font-mono tabular-nums text-ink">{fmtTokens(usage.size)}</span>
              </div>
            </div>
            {compacting ? (
              <div className="flex items-center gap-2 rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-ink-soft">
                <BrandSpinner size={14} color="var(--accent)" />
                <span>{t('compacting')}</span>
              </div>
            ) : busy ? (
              <div className="rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5" style={{ color: 'var(--warn)' }}>
                {t('compactBusy')}
              </div>
            ) : !supportsCompact ? (
              <div className="rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-ink-soft">{t('compactUnsupported')}</div>
            ) : (
              <>
                <div className="mb-3 rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-ink-soft">{t('compactConfirm')}</div>
                <button
                  onClick={startCompact}
                  className="w-full rounded-lg bg-accent py-1.5 text-ui font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
                >
                  {t('compactStart')}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** 模型显示名 —— 同桌面 modelDisplayLabel 的精简版 */
export function modelDisplayLabel(engine: string | undefined, id: string): string {
  if (!id) return '';
  if (engine === 'kimi' || engine === 'codex' || engine === 'claude') return id;
  const slash = id.indexOf('/');
  if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
  return id;
}

interface ModelGroup {
  provider: string;
  models: string[];
}

function groupModels(available: string[]): ModelGroup[] {
  const out = new Map<string, string[]>();
  for (const m of available) {
    const slash = m.indexOf('/');
    const provider = slash > 0 ? m.slice(0, slash) : '';
    const list = out.get(provider) ?? [];
    list.push(m);
    out.set(provider, list);
  }
  return [...out.entries()].map(([provider, models]) => ({ provider, models }));
}

/** ModelPicker — 模型选择 */
export function ModelPicker({
  sessionId,
  runtime,
  onToast,
  compact = false,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  onToast: (s: string) => void;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!runtime) return null;
  const current = runtime.models.current;
  const clean = runtime.models.available.filter(Boolean);
  const available = clean.includes(current) || !current ? clean : [current, ...clean];
  const label = (id: string): string => (id ? modelDisplayLabel(undefined, id) : t('langAuto'));
  const buttonClass = compact
    ? 'h-full min-w-0 max-w-[36vw] shrink rounded-md px-1.5 py-1'
    : 'min-w-0 max-w-[48vw] shrink rounded-md px-1.5 py-1';
  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(true)}
        aria-label={`${t('model')}: ${label(current)}`}
        className={`flex items-center gap-1 self-center text-[11.5px] font-medium text-ink-soft transition hover:text-ink active:scale-95 active:bg-bg-hover ${buttonClass}`}
      >
        <span className="fade-text-right font-medium" title={label(current)}>{label(current)}</span>
        {!compact && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-ink-faint">
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>
      <ModelSheet
        open={open}
        current={current}
        groups={groupModels(available)}
        anchorRef={btnRef}
        onPick={(id) => {
          setOpen(false);
          // ack 后才报成功——此前先弹成功、失败再补失败的双 toast 是假成功时序。
          void client
            .call('session.setModel', { sessionId, modelId: id }, 60_000)
            .then(() => onToast(t('success')))
            .catch(() => onToast(t('failed')));
        }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

function ModelSheet({ open, current, groups, anchorRef, onPick, onClose }: { open: boolean; current: string; groups: ModelGroup[]; anchorRef: RefObject<HTMLButtonElement>; onPick: (id: string) => void; onClose: () => void }): JSX.Element | null {
  const t = useT();
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  const { mounted, leaving } = useEnterLeave(open, 160);
  const kbInset = useKeyboardInset();
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      groups
        .map((g) => ({ ...g, models: q ? g.models.filter((m) => m.toLowerCase().includes(q) || modelDisplayLabel(undefined, m).toLowerCase().includes(q)) : g.models }))
        .filter((g) => g.models.length > 0),
    [groups, q],
  );
  if (!mounted) return null;
  const popupStyle = (): CSSProperties => {
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return {};
    const width = Math.min(448, window.innerWidth - 16);
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4 + kbInset,
      left: Math.max(8, (window.innerWidth - width) / 2),
      width,
      maxHeight: Math.max(200, Math.min(420, r.top - kbInset - 16)),
      zIndex: 40,
    };
  };
  return (
    <>
      <div
        className={`fixed inset-0 z-30 ${leaving ? 'overlay-out' : 'overlay-in'}`}
        style={leaving ? { pointerEvents: 'none' } : undefined}
        onClick={onClose}
      />
      <div
        style={{ ...popupStyle(), pointerEvents: leaving ? 'none' : undefined }}
        className={`z-40 flex flex-col overflow-hidden rounded-[24px] border border-line/60 bg-bg shadow-2xl ${leaving ? 'pop-out' : 'pop-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 pb-2 pt-3">
          <div className="flex-1 text-[13px] font-medium text-ink">{t('model')}</div>
          <button onClick={onClose} className="rounded-full px-2.5 py-1 text-[12px] text-ink-faint hover:bg-bg-hover">
            {t('close')}
          </button>
        </div>
        <div className="px-4 pb-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('modelSearchPlaceholder')}
            className="w-full rounded-xl border border-line/70 bg-bg-input px-3 py-1.5 text-[12.5px] text-ink outline-none shadow-sm"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-3">
          {filtered.length === 0 ? (
            <div className="px-4 py-6 text-center text-[12px] text-ink-faint">
              {t('noSessionsFound')}
            </div>
          ) : (
            filtered.map((g) => (
              <div key={g.provider}>
                <div className="px-4 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
                  {g.provider || t('langAuto')}
                </div>
                {g.models.map((m) => (
                  <button
                    key={m}
                    onClick={() => {
                      haptics.impact('light');
                      onPick(m);
                    }}
                    className="flex w-full items-center gap-2 px-4 py-2 text-left text-[13px] transition hover:bg-bg-hover"
                    style={{ background: m === current ? 'var(--accent-soft)' : 'transparent', color: m === current ? 'var(--accent)' : 'var(--ink)' }}
                  >
                    <span className="min-w-0 flex-1 truncate">{modelDisplayLabel(undefined, m)}</span>
                    {m === current && <span className="shrink-0 text-[10px] font-medium">✓</span>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </>
  );
}

const EFFORT_LABELS: Record<string, string> = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  auto: 'Auto',
};

function effortLabel(id: string): string {
  return EFFORT_LABELS[id.toLowerCase()] ?? id;
}

function EffortSlider({ index, count, onSelect }: { index: number; count: number; onSelect: (i: number) => void }): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const maxed = index === count - 1;

  const pick = (clientX: number): void => {
    const el = trackRef.current;
    if (!el || count < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const target = Math.round(ratio * (count - 1));
    if (target !== index) {
      if (target === count - 1 || target === 0) {
        haptics.impact('heavy');
      } else {
        haptics.selection();
      }
      onSelect(target);
    }
  };

  return (
    <div
      ref={trackRef}
      onPointerDown={(e) => {
        dragging.current = true;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        pick(e.clientX);
      }}
      onPointerMove={(e) => {
        if (dragging.current) pick(e.clientX);
      }}
      onPointerUp={() => (dragging.current = false)}
      onPointerCancel={() => (dragging.current = false)}
      className="relative h-6 cursor-pointer touch-none select-none"
    >
      <div className="absolute left-0 right-0 top-1/2 h-3.5 -translate-y-1/2 rounded-full bg-bg-active" />
      <div
        className={`absolute left-0 top-1/2 h-3.5 -translate-y-1/2 rounded-full transition-all duration-150 ${maxed ? 'effort-max-fill' : ''}`}
        style={{
          width: `calc(${(index / (count - 1)) * 100}% + ${index === 0 ? 12 : 0}px)`,
          minWidth: 22,
          ...(maxed ? {} : { background: 'var(--accent)' }),
        }}
      />
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={i}
          className={`effort-dot absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition ${i <= index ? 'effort-dot-on' : 'effort-dot-off'}`}
          style={{ left: `${(i / (count - 1)) * 92 + 4}%` }}
        />
      ))}
      <span
        className={`absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-line bg-white shadow-md transition-all duration-150 ${maxed ? 'effort-max-thumb' : ''}`}
        style={{ left: `${(index / (count - 1)) * 100}%` }}
      />
    </div>
  );
}

export function EffortPicker({
  sessionId,
  runtime,
  engine,
  onToast,
  compact = false,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  engine?: string;
  onToast: (s: string) => void;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const notifiedRef = useRef(false);
  useEffect(() => {
    if (open) notifiedRef.current = false;
  }, [open]);
  const popup = useEnterLeave(open, 160);

  if (!runtime?.thinking) return null;
  const available = runtime.thinking.available.filter(Boolean);
  if (available.length < 2) return null;
  const current = runtime.thinking.current;
  const followDefault = !current || !available.includes(current);
  const index = followDefault ? 0 : available.indexOf(current);
  const label = followDefault ? t('langAuto') : effortLabel(current);
  const buttonClass = compact
    ? 'h-full min-w-0 max-w-[14vw] shrink rounded-md px-1.5 py-1'
    : 'shrink-0 whitespace-nowrap rounded-md px-1.5 py-1';

  const popupStyle = (): CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const width = Math.min(256, window.innerWidth - 16);
    const right = Math.max(8, window.innerWidth - r.right);
    const left = window.innerWidth - right - width;
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4,
      width,
      left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
      zIndex: 40,
    };
  };

  const select = (i: number): void => {
    const value = available[Math.max(0, Math.min(available.length - 1, i))]!;
    if (value === current) return;
    // ack 后才报成功（同 ModelPicker：杜绝「成功→失败」双 toast 的假成功时序）。
    void client
      .call('session.setEffort', { sessionId, effort: value }, 60_000)
      .then(() => {
        if (!notifiedRef.current) {
          notifiedRef.current = true;
          onToast(t('success'));
        }
        return client.call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000);
      })
      .then((v) => setRuntime(sessionId, v))
      .catch(() => onToast(t('failed')));
  };

  const allLabels = engine === 'kimi' || engine === 'omp' || engine === 'claude';

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        aria-label={`${t('thinking')}: ${label}`}
        className={`flex items-center gap-1 self-center text-[11.5px] font-medium text-ink-soft transition hover:text-ink active:scale-95 active:bg-bg-hover ${buttonClass}`}
      >
        <span className={`min-w-0 truncate ${!followDefault && index === available.length - 1 ? 'effort-max-label' : ''}`}>{label}</span>
        {!compact && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-ink-faint">
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>
      {popup.mounted && (
        <>
          <div
            className={`fixed inset-0 z-30 ${popup.leaving ? 'overlay-out' : 'overlay-in'}`}
            style={popup.leaving ? { pointerEvents: 'none' } : undefined}
            onClick={() => setOpen(false)}
          />
          <div
            style={{ ...popupStyle(), pointerEvents: popup.leaving ? 'none' : undefined }}
            className={`z-40 rounded-[24px] border border-line/60 bg-bg p-4 shadow-2xl ${popup.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center">
              <span className={`text-[12px] font-medium text-ink ${!followDefault && index === available.length - 1 ? 'effort-max-label' : ''}`}>{label}</span>
            </div>
            <EffortSlider index={index} count={available.length} onSelect={select} />
            <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
              {allLabels ? (
                available.map((e, i) => (
                  <span key={`${e}-${i}`}>{effortLabel(e)}</span>
                ))
              ) : (
                <>
                  <span>{effortLabel(available[0]!)}</span>
                  <span>{effortLabel(available[available.length - 1]!)}</span>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

/** ModelEffortPicker — 模型/思考深度共用软胶囊：左侧模型、右侧深度，中间用 / 分隔。 */
export function ModelEffortPicker({
  sessionId,
  runtime,
  engine,
  onToast,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  engine?: string;
  onToast: (s: string) => void;
}): JSX.Element | null {
  if (!runtime) return null;
  const effortAvailable = runtime.thinking?.available.filter(Boolean) ?? [];
  const hasEffort = effortAvailable.length >= 2;

  return (
    <div className={`flex h-7 min-w-0 ${hasEffort ? 'max-w-[54vw]' : 'max-w-[48vw]'} shrink items-center self-center`}>
      <ModelPicker sessionId={sessionId} runtime={runtime} onToast={onToast} compact />
      {hasEffort && (
        <>
          <span aria-hidden="true" className="shrink-0 px-0.5 text-[11px] font-light leading-none text-ink-faint/70">
            /
          </span>
          <EffortPicker sessionId={sessionId} runtime={runtime} engine={engine} onToast={onToast} compact />
        </>
      )}
    </div>
  );
}

/** ModeSwitch — 权限模式 + 计划模式开关 */
export function ModeSwitch({ sessionId, runtime, onToast }: { sessionId: string; runtime: SessionRuntimeView | undefined; onToast: (s: string) => void }): JSX.Element | null {
  const t = useT();
  if (!runtime) return null;
  const refresh = (): void => {
    void client.call('session.getRuntime', { sessionId }, 60_000).catch(() => undefined);
  };
  const modeLabel = (m: PermissionMode): string => {
    if (m === 'default') return t('permAsk');
    if (m === 'auto') return t('permAuto');
    return 'YOLO';
  };
  return (
    <div className="flex items-center gap-1.5">
      <MobileSelect
        title={t('permission')}
        value={runtime.modes.current}
        options={(runtime.modes.available.length ? runtime.modes.available : [runtime.modes.current]).map((m) => ({
          value: m,
          label: modeLabel(m),
        }))}
        onChange={(mode) => {
          void client.call('session.setMode', { sessionId, mode }, 60_000).then(refresh).catch(() => onToast(t('failed')));
        }}
        searchable={false}
        className="px-2 py-1 text-[11.5px]"
      />
      <button
        onClick={() => {
          haptics.impact('light');
          void client
            .call('session.setPlanMode', { sessionId, active: !runtime.modes.planMode }, 60_000)
            .then((r) => {
              const effective = r && typeof r === 'object' && 'planMode' in r ? Boolean(r.planMode) : !runtime.modes.planMode;
              if (effective !== runtime.modes.planMode) {
                onToast(effective ? t('planModeToastOn') : t('planModeToastOff'));
              }
              refresh();
            })
            .catch(() => onToast(t('planModeNotSupported')));
        }}
        className="rounded-full border border-line px-2.5 py-1 text-[11px] font-medium shadow-sm transition active:scale-95"
        style={{
          background: runtime.modes.planMode ? 'var(--accent)' : 'var(--bg-panel)',
          color: runtime.modes.planMode ? '#fff' : 'var(--ink-soft)',
        }}
      >
        Plan
      </button>
    </div>
  );
}
