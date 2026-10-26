import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';

import type { PermissionMode, SessionRuntimeView, SubagentApplyStatus } from '../rpc/protocol';
import { client, loadRuntime, useRemoteStore } from '../store/remoteStore';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { translate, useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { SubagentApplyStatusLine } from './SubagentApplyStatusLine';
import { ModelList, modelSlugProvider } from './ModelList';
import { MobileSelect } from './SelectSheet';
import { Sheet } from './Sheet';
import { ConfirmDialog } from './ConfirmDialog';
import { TowerGlyph } from './TowerPill';
import { Cpu, ChevronLeft, ChevronRight, Search, X } from 'lucide-react';

import { effortLabel, fmtTokens } from '@shared/format';
import { claudeModelLabel } from '@shared/claudeModelLabels';
import { builtinRoleInheritAlias } from '@shared/subagentPresets';
import { isValidSubagentModel } from '@shared/subagentCapabilities';
import { hasSubagentApplyNotice, normalizeSubagentApplyStatus } from '@shared/subagentApply';
import { modelSwitchIsHot } from '@shared/modelSwitchEffect';
// 引擎显示名单一真源在 @shared/types；移动端 EngineId 是 string 别名，调用处断言。
import { engineDisplayLabel, type EngineId as SharedEngineId } from '@shared/types';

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
  const usage = runtime?.usage;
  const card = useEnterLeave(open, 160);
  useBackIntercept(open, () => setOpen(false), { modal: 'context-ring' });
  if (!usage || usage.size <= 0) return null;
  const supportsCompact = runtime?.capabilities?.compact !== false;
  const pct = Math.min(1, usage.used / usage.size);
  const R = 6.5;
  const CIRC = 2 * Math.PI * R;
  const color = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink-faint)';
  const barColor = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--accent)';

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
              <button
                onClick={startCompact}
                className="w-full rounded-lg bg-accent py-1.5 text-ui font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
              >
                {t('compactStart')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** 模型显示名 —— 同桌面 modelDisplayLabel 的精简版。
 *  `labels` = 服务端 `runtime.models.labels`（引擎目录 displayName；claude 为别名
 *  映射）。目录型引擎（omp/opencode/dsh/codex）的展示名只在引擎目录里、手机端不
 *  持有目录 —— 不消费这份投影就只能显示原始 slug，用户在目录里改的名字两端不一致。
 *  `opts.short`（输入框触发胶囊等宽度敏感位）：claude 网关映射只显示自定义名，省略「（别名）」。 */
export function modelDisplayLabel(
  engine: string | undefined,
  id: string,
  labels?: Record<string, string>,
  lang: 'zh' | 'en' = 'zh',
  opts?: { short?: boolean },
): string {
  if (!id) return '';
  // claude 优先：它的 label 要拼「（别名）」后缀，不能直接原样返回。
  if (engine === 'claude') return claudeModelLabel(id, labels?.[id], lang, opts);
  const named = labels?.[id];
  if (named) return named;
  if (engine === 'kimi' || engine === 'codex') return id;
  const slash = id.indexOf('/');
  if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
  return id;
}

interface ModelGroup {
  provider: string;
  models: string[];
}

function groupModels(available: string[], providers?: Record<string, string>): ModelGroup[] {
  const out = new Map<string, string[]>();
  for (const m of available) {
    const provider = modelSlugProvider(m, providers);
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
  /** 结果提示：生效说明较长，允许调用方指定停留时长（与子代理生效提示同口径）。 */
  onToast: (s: string, opts?: { duration?: number }) => void;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  // 乐观更新写 store（hook 必须在 early return 之前 —— React #310 契约）。
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  /** 本会话引擎 + 是否真正在执行/等审批：执行中切模型给「生效说明」（与桌面
   *  SettingEffectToast 的 effectBusy 同口径 —— starting / 投递在途不算，那时
   *  切换天然对即将起跑的回合生效）。订阅必须早于下方 early return（#310）。 */
  const sessionEngine = useRemoteStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const sessionBusy = useRemoteStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  if (!runtime) return null;
  const current = runtime.models?.current ?? '';
  const clean = runtime.models?.available?.filter(Boolean) ?? [];
  const available = clean.includes(current) || !current ? clean : [current, ...clean];
  const label = (id: string): string => (id ? modelDisplayLabel(undefined, id) : t('langAuto'));
  const buttonClass = compact
    ? 'h-full min-w-0 max-w-[44vw] shrink rounded-md px-1.5 py-0.5'
    : 'min-w-0 max-w-[48vw] shrink rounded-md px-1.5 py-1';
  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(true)}
        aria-label={`${t('model')}: ${label(current)}`}
        className={`flex items-center gap-1 self-center text-[11.5px] font-medium text-ink-soft transition hover:text-ink active:scale-95 active:bg-bg-hover ${buttonClass}`}
      >
        <span className="truncate font-medium" title={label(current)}>{label(current)}</span>
        {!compact && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-ink-faint">
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>
      <ModelSheet
        open={open}
        current={current}
        groups={groupModels(available, runtime.models?.providers)}
        anchorRef={btnRef}
        onPick={(id) => {
          setOpen(false);
          // 乐观更新选择器文字（桌面 chatStore.setModel 同款 rationale）：RPC
          // 链路含目录水合，慢时体感「点了没反应」。失败不本地硬回滚 —— 改走
          // loadRuntime 对账（服务端仍是旧模型），避免快速连点 A→B 时 A 的
          // 失败回滚掉 B 的成功。
          const prev = useRemoteStore.getState().runtimeBySession[sessionId];
          if (prev?.models) setRuntime(sessionId, { ...prev, models: { ...prev.models, current: id } });
          void client
            .call('session.setModel', { sessionId, modelId: id }, 60_000)
            // 执行中（本会话在跑/等审批）→ 显示与桌面 SettingEffectToast 同款的
            // 「生效说明」，而不是中性的「操作成功」；空闲时保留既有中性反馈
            // （与桌面口径一致：桌面只在忙碌时弹生效说明）。
            .then(() => onToast(
              sessionBusy ? t(modelSwitchIsHot(sessionEngine) ? 'settingEffectModelHot' : 'settingEffectModelNextTurn') : t('success'),
              sessionBusy ? { duration: 4500 } : undefined,
            ))
            .catch(() => {
              onToast(t('failed'));
              void loadRuntime(sessionId).then((v) => setRuntime(sessionId, v)).catch(() => undefined);
            });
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
  useBackIntercept(open, onClose, { modal: 'model-sheet' });
  const kbInset = useKeyboardInset();
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      groups
        .map((g) => ({ ...g, models: q ? g.models.filter((m) => m.toLowerCase().includes(q) || modelDisplayLabel(undefined, m).toLowerCase().includes(q)) : g.models }))
        .filter((g) => g.models.length > 0),
    [groups, q],
  );
  const totalModels = useMemo(() => groups.reduce((acc, g) => acc + g.models.length, 0), [groups]);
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
        className={`z-40 flex flex-col overflow-hidden rounded-sheet border border-line/60 bg-bg shadow-2xl ${leaving ? 'pop-out' : 'pop-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 pb-2 pt-3">
          <div className="flex-1 text-[13px] font-medium text-ink">{t('model')}</div>
          <button onClick={onClose} className="rounded-full px-2.5 py-1 text-[12px] text-ink-faint hover:bg-bg-hover">
            {t('close')}
          </button>
        </div>
        {totalModels > 8 && (
          <div className="px-4 pb-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('modelSearchPlaceholder')}
              className="w-full rounded-xl border border-line/70 bg-bg-input px-3 py-1.5 text-[12.5px] text-ink outline-none shadow-sm"
            />
          </div>
        )}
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

function EffortSlider({ index, count, onSelect }: { index: number; count: number; onSelect: (i: number) => void }): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const steps = Math.max(1, count - 1);
  const safeIndex = Math.max(0, Math.min(steps, index));
  const safeRatio = safeIndex / steps;
  const maxed = index >= steps;

  const pick = (clientX: number): void => {
    const el = trackRef.current;
    if (!el || count < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const target = Math.round(ratio * steps);
    if (target !== index) {
      if (target === count - 1 || target === 0) {
        haptics.impact('heavy');
      } else {
        haptics.selection();
      }
      onSelect(target);
    }
  };

  const animCls = isDragging ? '!transition-none' : 'transition-all duration-200 ease-out';

  return (
    <div
      ref={trackRef}
      onPointerDown={(e) => {
        setIsDragging(true);
        e.currentTarget.setPointerCapture?.(e.pointerId);
        pick(e.clientX);
      }}
      onPointerMove={(e) => isDragging && pick(e.clientX)}
      onPointerUp={() => setIsDragging(false)}
      onPointerCancel={() => setIsDragging(false)}
      className="relative h-8 cursor-pointer touch-none select-none"
    >
      <div className="effort-track-base absolute left-0 right-0 top-1/2 h-6 -translate-y-1/2 rounded-full" />
      <div
        className={`absolute left-0 top-1/2 h-6 -translate-y-1/2 overflow-hidden rounded-full ${animCls} ${
          maxed ? 'effort-max-fill' : 'effort-energy-fill'
        }`}
        style={{
          width: `calc(${safeRatio} * (100% - 24px) + 24px)`,
          minWidth: 24,
        }}
      >
        <div className="effort-stardust-particles absolute inset-0 opacity-40" />
      </div>
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={`${count}-${i}`}
          className={`absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
            i <= safeIndex ? (maxed ? 'effort-node-maxed' : 'effort-node-active') : 'effort-node-inactive'
          }`}
          style={{ left: `calc(${(i / steps)} * (100% - 24px) + 12px)` }}
        />
      ))}
      <span
        className={`effort-thumb absolute top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
          maxed ? 'effort-max-thumb' : ''
        }`}
        style={{ left: `calc(${safeRatio} * (100% - 24px) + 12px)` }}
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
  useBackIntercept(open, () => setOpen(false), { modal: 'effort-picker' });
  if (!runtime?.thinking) return null;
  const available = runtime.thinking.available.filter(Boolean);
  if (available.length < 2) return null;
  const current = runtime.thinking.current;
  const followDefault = !current || !available.includes(current);
  const index = followDefault ? 0 : available.indexOf(current);
  const label = followDefault ? t('langAuto') : effortLabel(current);
  const buttonClass = compact
    ? 'h-full shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5'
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
    void client
      .call<SessionRuntimeView | Record<string, unknown>>('session.setEffort', { sessionId, effort: value }, 60_000)
      .then((v) => {
        if (!notifiedRef.current) {
          notifiedRef.current = true;
          onToast(t('success'));
        }
        if (v && typeof v === 'object' && 'models' in v && (v as SessionRuntimeView).models) {
          setRuntime(sessionId, v as SessionRuntimeView);
        } else {
          const old = useRemoteStore.getState().runtimeBySession[sessionId];
          if (old) {
            setRuntime(sessionId, {
              ...old,
              thinking: old.thinking ? { ...old.thinking, current: value } : old.thinking,
            });
          }
        }
      })
      .catch(() => onToast(t('failed')));
  };

  // omp：全名展示（不自截断 provider 前缀）。
  const allLabels = engine === 'kimi' || engine === 'omp' || engine === 'claude';

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        aria-label={`${t('thinking')}: ${label}`}
        className={`flex items-center gap-1 self-center transition active:scale-95 active:bg-bg-hover text-[10.5px] font-medium text-ink-soft hover:text-ink ${buttonClass}`}
      >
        <span className="min-w-0 truncate">{label}</span>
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
            className={`z-40 rounded-sheet border border-line/60 bg-bg p-4 shadow-2xl ${popup.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center">
              <span className="text-[12px] font-medium text-ink">{label}</span>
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

/** ModelEffortPicker — 移动端复合算力抽屉（单胶囊合并 · 贴底抽屉 · 宽管星尘能量舱） */
export function ModelEffortPicker({
  sessionId,
  runtime,
  engine,
  onToast,
  busy,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  engine?: string;
  onToast: (s: string, opts?: { duration?: number }) => void;
  /** 本会话是否真正在执行/等审批（可选覆盖：sidechat 分支不在会话列表里，
   *  由调用方传层内 running）。缺省按会话列表状态取，与桌面 effectBusy 同口径。 */
  busy?: boolean;
}): JSX.Element | null {
  const t = useT();
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  /** 执行中切模型 → 「生效说明」（与桌面 SettingEffectToast 同口径）；空闲时
   *  保留中性「操作成功」。订阅必须早于下方 early return（React #310 契约）。 */
  const storeBusy = useRemoteStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const sessionBusy = busy ?? storeBusy;
  /** 本引擎当前是否有待生效/未应用的子代理配置（决定静态机制提示是否让位）。
   *  必须在任何 early return 之前订阅：放到 `if (!runtime) return null` 之后
   *  会变成条件 hook（React #310 黑屏）。 */
  const applyStatus = useRemoteStore((s) => (engine ? s.subagentApply[engine] : undefined));
  const applyNotice = hasSubagentApplyNotice(applyStatus);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [view, setView] = useState<'dashboard' | 'models' | 'subagents'>('dashboard');
  const [query, setQuery] = useState('');

  // 外部请求展开（超窗行条「换大模型」快捷入口）：nonce 驱动，重复点击重开。
  const pickerRequest = useRemoteStore((s) => s.modelPickerRequests[sessionId]);
  const consumedPickerRequest = useRef(pickerRequest);
  useEffect(() => {
    if (pickerRequest === undefined || pickerRequest === consumedPickerRequest.current) return;
    consumedPickerRequest.current = pickerRequest;
    setSheetOpen(true);
  }, [pickerRequest]);

  useEffect(() => {
    if (!sheetOpen) {
      setView('dashboard');
      setQuery('');
    }
  }, [sheetOpen]);

  useBackIntercept(
    sheetOpen,
    () => {
      if (view !== 'dashboard') setView('dashboard');
      else setSheetOpen(false);
    },
    { modal: 'model-effort-drawer' }
  );

  if (!runtime) return null;

  const currentModel = runtime.models?.current ?? '';
  const cleanModels = runtime.models?.available?.filter(Boolean) ?? [];
  const availableModels = cleanModels.includes(currentModel) || !currentModel ? cleanModels : [currentModel, ...cleanModels];
  const labelModel = (id: string): string =>
    modelDisplayLabel(engine, id, runtime.models?.labels, useI18nStore.getState().locale);
  const modelName = currentModel ? labelModel(currentModel) : t('langAuto');
  // 触发胶囊（输入框底栏，宽度敏感）：claude 网关映射只显示自定义名，省略「（别名）」；
  // 抽屉内主模型行/列表行保持完整形态。
  const modelNameShort = currentModel
    ? modelDisplayLabel(engine, currentModel, runtime.models?.labels, useI18nStore.getState().locale, { short: true })
    : t('langAuto');

  const effortAvailable = runtime.thinking?.available.filter(Boolean) ?? [];
  const hasEffort = effortAvailable.length >= 2;
  const currentEffort = runtime.thinking?.current ?? '';
  const followDefaultEffort = !currentEffort || !effortAvailable.includes(currentEffort);
  const effortIndex = followDefaultEffort ? 0 : effortAvailable.indexOf(currentEffort);
  const effortName = followDefaultEffort ? t('langAuto') : effortLabel(currentEffort);

  // 子代理：行来自 runtime 投影（服务端已折叠 inherit），全局作用域只能读。
  const subagentRows = runtime.subagents?.rows ?? [];
  /** unified 引擎（kimi）的统一模型真值：无逐角色语义，对话内只读 + 引导去设置页
   *  （与桌面 Composer 的 kimi 卡同构）。 */
  const subagentsUnified = runtime.subagents?.unified;
  const hasSubagents = subagentRows.length > 0 || !!subagentsUnified;
  const subagentsGlobal = !subagentsUnified && subagentRows.length > 0 && runtime.subagents?.overrides === undefined;
  /** 摘要与桌面同口径：per-role 是 N/M（已指定模型的角色数 / 角色总数），
   *  unified 直接是当前统一模型（inherit 落「引擎默认」）。 */
  const subagentSummary = subagentsUnified
    ? subagentsUnified.model === 'inherit'
      ? t('subagentFollowMain')
      : subagentsUnified.model
    : `${subagentRows.filter((r) => r.model).length}/${subagentRows.length}`;
  /** 引擎显示名（全局作用域文案里点名用）；未知引擎回落协议原值。 */
  const engineLabel = engine ? engineDisplayLabel(engine) : '';
  /** 角色候选 = 主模型目录 ∩ 角色模型合法槽位：claude 的 'default'（跟随登录）只是
   *  主模型选择器槽位，写进 AgentDefinition 会被引擎拒绝。判定单一真源在
   *  @shared/subagentCapabilities，与桌面 Composer / SettingsSubagents 同口径。 */
  const subagentModels = availableModels.filter(
    (m) => m !== 'default' && isValidSubagentModel(engine as SharedEngineId | undefined, m),
  );

  /** 「不覆盖」的真实含义：omp 的 scout/sonic 走 @smol、reviewer 走 @slow，与
   *  task/其余角色按当前主模型解不同 —— 别名语义与桌面同源（@shared），
   *  这正是「切主模型后子代理仍用旧模型」在 UI 上的解释入口。 */
  const inheritLabel = (slug: string): string => {
    const alias = builtinRoleInheritAlias(engine, slug);
    return alias ? t('subagentInheritUsesRole', { role: alias }) : t('subagentFollowMain');
  };

  /** 角色选择器选项：可见模型（服务端已按展示黑名单过滤 runtime.available）；
   *  **当前角色模型即使被隐藏也保留** —— 否则选择器显示空值、用户也无法改回原模型。 */
  const subagentOptionsFor = (role: { slug: string; model?: string }): { value: string; label: string; group?: string }[] => {
    const providers = runtime.models?.providers;
    const base = [
      { value: 'inherit', label: inheritLabel(role.slug) },
      ...subagentModels.map((m) => ({ value: m, label: labelModel(m), group: modelSlugProvider(m, providers) })),
    ];
    const current = role.model ?? 'inherit';
    if (current === 'inherit' || base.some((o) => o.value === current)) return base;
    return [{ value: current, label: labelModel(current), group: modelSlugProvider(current, providers) }, ...base];
  };

  const groups = groupModels(availableModels, runtime.models?.providers);
  const q = query.trim().toLowerCase();

  const filteredGroups = q
    ? groups
        .map((g) => ({
          ...g,
          models: g.models.filter(
            (m) => m.toLowerCase().includes(q) || labelModel(m).toLowerCase().includes(q)
          ),
        }))
        .filter((g) => g.models.length > 0)
    : groups;

  const handleSelectEffort = (i: number): void => {
    const value = effortAvailable[Math.max(0, Math.min(effortAvailable.length - 1, i))]!;
    if (value === currentEffort) return;
    void client
      .call<SessionRuntimeView | Record<string, unknown>>('session.setEffort', { sessionId, effort: value }, 60_000)
      .then((v) => {
        onToast(t('success'));
        if (v && typeof v === 'object' && 'models' in v && (v as SessionRuntimeView).models) {
          setRuntime(sessionId, v as SessionRuntimeView);
        } else {
          const old = useRemoteStore.getState().runtimeBySession[sessionId];
          if (old) {
            setRuntime(sessionId, {
              ...old,
              thinking: old.thinking ? { ...old.thinking, current: value } : old.thinking,
            });
          }
        }
      })
      .catch(() => onToast(t('failed')));
  };

  const handlePickModel = (id: string): void => {
    haptics.impact('light');
    setView('dashboard');
    // 同 ModelPicker.onPick：乐观更新 + 失败 loadRuntime 对账（不硬回滚）。
    const prev = useRemoteStore.getState().runtimeBySession[sessionId];
    if (prev?.models) setRuntime(sessionId, { ...prev, models: { ...prev.models, current: id } });
    void client
      .call('session.setModel', { sessionId, modelId: id }, 60_000)
      // 同 ModelPicker.onPick：执行中改模型给「生效说明」（与桌面 SettingEffectToast
      // 同一份判定 @shared/modelSwitchEffect），空闲时中性反馈。
      .then(() =>
        onToast(
          sessionBusy ? t(modelSwitchIsHot(engine) ? 'settingEffectModelHot' : 'settingEffectModelNextTurn') : t('success'),
          sessionBusy ? { duration: 4500 } : undefined,
        ),
      )
      .catch(() => {
        onToast(t('failed'));
        void loadRuntime(sessionId).then((v) => setRuntime(sessionId, v)).catch(() => undefined);
      });
  };

  /** 会话级子代理覆盖：'inherit' 是显式「不覆盖」真值（服务端按此清除该 slug），
   *  与不配置区分 —— 后者由行/全局表决定。成功反馈按响应里的生效真值细分：
   *  sessionPending=true → 本对话还在跑、收尾后生效；false → 已生效（明示，不再
   *  是中性的「操作成功」）；字段缺省 = 旧桌面或 sidechat 分支（sidechat 不挂起、
   *  生效时机不可承诺）→ 回落中性文案，绝不谎报已生效。 */
  const handlePickSubagent = (slug: string, model: string): void => {
    haptics.impact('light');
    void client
      .call<{ applyStatus?: SubagentApplyStatus; sessionPending?: boolean }>(
        'session.setSubagentModel',
        { sessionId, slug, model },
        60_000,
      )
      .then((res) => {
        if (res?.sessionPending === true) {
          // 计数下限 1：sessionPending=true 蕴含本会话在跑，瞬时竞态（引擎计数恰
          // 归零）也不能报「0 个对话」。
          const n = Math.max(1, normalizeSubagentApplyStatus<string>(res.applyStatus)?.pending ?? 1);
          onToast(t('subagentApplyPending', { n }));
        } else if (res?.sessionPending === false) {
          onToast(t('subagentAppliedNow'));
        } else {
          onToast(t('success'));
        }
      })
      .catch(() => onToast(t('failed')));
  };

  // omp：全名展示（不自截断 provider 前缀）。
  const allLabels = engine === 'kimi' || engine === 'omp' || engine === 'claude';

  return (
    <>
      {/* 单一幽灵触发胶囊 (Ghost Capsule Pill)，无右侧箭头，单行防折行 */}
      <button
        onClick={() => {
          haptics.impact('light');
          setSheetOpen(true);
        }}
        aria-label={`${t('model')}: ${modelNameShort}`}
        className="flex h-7 max-w-[50vw] min-w-0 shrink items-center gap-2 self-center rounded-md px-2 py-0.5 text-[11.5px] font-medium text-ink-soft transition hover:text-ink active:scale-95 active:bg-bg-hover"
      >
        <span className="min-w-0 truncate font-medium text-ink">{modelNameShort}</span>
        {hasEffort && (
          <>
            <span className="h-2.5 w-px shrink-0 self-center bg-line/90" />
            <span className="shrink-0 font-medium text-ink-soft">
              {effortName}
            </span>
          </>
        )}
      </button>

      {/* 贴底复合算力抽屉 (Sheet Dock，禁用下拉关闭，防手势误触) */}
      <Sheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        dock
        portal
        dragToDismiss={false}
        cardClassName="max-h-[78vh] flex flex-col bg-bg border-t border-line/60 rounded-t-[28px] overflow-hidden"
      >
        {/* 顶部标头（双端一致标题、无硬线、无下拉手柄、带关闭按钮） */}
        <div className="flex items-center justify-between px-4 pb-2 pt-3 shrink-0">
          <div className="flex items-center gap-2">
            <Cpu size={14} className="text-accent" />
            <span className="text-[13px] font-semibold text-ink">
              {t('model')} & {t('thinking')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {engine && (
              <span className="rounded-md bg-bg-panel px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-ink-faint">
                {engine}
              </span>
            )}
            <button
              onClick={() => setSheetOpen(false)}
              className="flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-panel hover:text-ink active:scale-95"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* 抽屉内容区：Dashboard 或 Model List */}
        <div className="flex-1 overflow-y-auto px-4 py-3">
          {view === 'dashboard' ? (
            <div className="space-y-4 px-1 py-1">
              {/* 1. 主脑模型行（水平居中，大字纯净，整行点击切模型） */}
              <div
                onClick={() => {
                  haptics.impact('light');
                  setView('models');
                }}
                className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-center transition active:bg-bg-hover"
              >
                <span className="shrink-0 text-accent text-[13px]">✦</span>
                <span className="truncate text-[15px] font-semibold text-ink">
                  {modelName}
                </span>
                {/* 引擎启动期列表仍是兜底：主模型名旁给转圈，否则用户会把这唯一的
                    兜底名当成「该引擎只有一个模型」（桌面退化态胶囊转圈的手机端对应物）。 */}
                {runtime.models?.pending && <BrandSpinner size={12} />}
                <ChevronRight size={15} className="shrink-0 text-ink-faint" />
              </div>

              {/* 2. 思考深度星尘能量舱（紧随主脑，自然延展，无嵌套小框） */}
              {hasEffort && (
                <div className="space-y-2 px-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-ink-faint">
                      {t('thinking')}
                    </span>
                    <span className="text-[12.5px] font-medium text-ink">
                      {effortName}
                    </span>
                  </div>
                  <div className="py-1">
                    <EffortSlider
                      index={effortIndex}
                      count={effortAvailable.length}
                      onSelect={handleSelectEffort}
                    />
                  </div>
                  <div className="flex justify-between px-0.5 text-[10.5px] text-ink-faint">
                    {allLabels ? (
                      effortAvailable.map((e, i) => (
                        <span
                          key={`${e}-${i}`}
                          className={e === currentEffort ? 'font-semibold text-ink' : ''}
                        >
                          {effortLabel(e)}
                        </span>
                      ))
                    ) : (
                      <>
                        <span className={effortAvailable[0] === currentEffort ? 'font-semibold text-ink' : ''}>
                          {effortLabel(effortAvailable[0]!)}
                        </span>
                        <span className={effortAvailable[effortAvailable.length - 1] === currentEffort ? 'font-semibold text-ink' : ''}>
                          {effortLabel(effortAvailable[effortAvailable.length - 1]!)}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* 3. 子代理模型入口（引擎有逐角色能力时才出现） */}
              {hasSubagents && (
                <div
                  onClick={() => {
                    haptics.impact('light');
                    setView('subagents');
                  }}
                  className="flex cursor-pointer items-center justify-between rounded-xl px-3 py-2 transition active:bg-bg-hover"
                >
                  <span className="text-[11.5px] font-medium text-ink-faint">{t('subagentModels')}</span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {/* 有待生效/未应用配置时给琥珀点：合上抽屉也能看到「还没轮到生效」
                        （或 kimi 外部实例接管未应用）。数量仅排队>0 时报，明细进子视图看。 */}
                    {applyNotice && (
                      <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-warn">
                        <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                        {applyStatus!.pending > 0 ? applyStatus!.pending : null}
                      </span>
                    )}
                    <span className="truncate text-[12.5px] font-medium text-ink">
                      {subagentSummary}
                    </span>
                    <ChevronRight size={15} className="shrink-0 text-ink-faint" />
                  </span>
                </div>
              )}
            </div>
          ) : view === 'models' ? (
            <div className="flex flex-col -mx-2">
              {/* 返回与搜索行 */}
              <div className="mb-2 flex items-center justify-between gap-2 px-2">
                <button
                  onClick={() => setView('dashboard')}
                  className="flex items-center gap-1 text-[12px] font-medium text-accent active:opacity-75"
                >
                  <ChevronLeft size={16} />
                  <span>返回</span>
                </button>
                {/* 仅当设置后最终可见模型数 > 8 时展示搜索框 */}
                {availableModels.length > 8 ? (
                  <div className="relative flex-1">
                    <input
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={t('modelSearchPlaceholder')}
                      className="h-8 w-full rounded-full border border-line/60 bg-bg-panel pl-8 pr-3 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent/60"
                    />
                    <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
                    {query && (
                      <button
                        onClick={() => setQuery('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint active:text-ink"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="text-[12px] font-semibold text-ink-faint pr-1">{t('model')}</span>
                )}
              </div>

              {/* 引擎启动期列表仍是兜底：显式加载行（镜像桌面下拉底部的
                  「模型加载中…」），否则这唯一一条兜底会被当成真实目录。 */}
              {runtime.models?.pending && (
                <div className="flex items-center gap-2 px-2 py-2 text-[11px] text-ink-faint">
                  <BrandSpinner size={12} color="var(--accent)" />
                  <span>{t('loading')}</span>
                </div>
              )}

              {/* 模型列表（渲染件与设置页子代理选择器共用 `ModelList`，分组/选中态单源） */}
              <ModelList
                items={filteredGroups.flatMap((g) =>
                  g.models.map((m) => ({ value: m, label: labelModel(m), group: g.provider })),
                )}
                current={currentModel}
                onPick={handlePickModel}
              />
            </div>
          ) : (
            <div className="flex flex-col -mx-2">
              {/* 二级导航头（与模型视图同构：返回 + 标题） */}
              <div className="mb-2 flex items-center gap-2 px-2">
                <button
                  onClick={() => setView('dashboard')}
                  className="flex items-center gap-1 text-[12px] font-medium text-accent active:opacity-75"
                >
                  <ChevronLeft size={16} />
                  <span>{t('back')}</span>
                </button>
                <span className="text-[12px] font-semibold text-ink-faint">{t('subagentModels')}</span>
              </div>

              <div className="px-3 pb-1 text-[11px] leading-relaxed text-ink-faint">
                {subagentsGlobal || subagentsUnified
                  ? t('subagentGlobalScopeHint', { engine: engineLabel })
                  : t('subagentHint', { follow: t('engineDefaultFollow') })}
              </div>

              {/* unified（kimi）：单一统一模型，只读真值一行 —— 与桌面 Composer 的
                  kimi 卡同构；改动的家在引擎设置页。 */}
              {subagentsUnified ? (
                <div className="divide-y divide-line/40">
                  <div className="flex items-center justify-between gap-3 px-2.5 py-2.5">
                    <span className="min-w-0 truncate text-[12.5px] text-ink">{t('kimiSubagentTitle')}</span>
                    <span className="shrink-0 text-[11.5px] text-ink-faint">
                      {subagentsUnified.model === 'inherit' ? t('subagentFollowMain') : subagentsUnified.model}
                    </span>
                  </div>
                </div>
              ) : subagentsGlobal ? (
                <div className="divide-y divide-line/40">
                  {subagentRows.map((r) => (
                    <div key={r.slug} className="flex items-center justify-between gap-3 px-2.5 py-2.5">
                      <span className="min-w-0 truncate text-[12.5px] text-ink">{r.displayName}</span>
                      <span className="shrink-0 text-[11.5px] text-ink-faint">
                        {r.model ? labelModel(r.model) : inheritLabel(r.slug)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="divide-y divide-line/40">
                  {subagentRows.map((r) => (
                    <div key={r.slug} className="px-2.5 py-2">
                      <div className="mb-1 text-[12.5px] text-ink">{r.displayName}</div>
                      <MobileSelect
                        title={r.displayName}
                        value={r.model ?? 'inherit'}
                        options={subagentOptionsFor(r)}
                        onChange={(m) => handlePickSubagent(r.slug, m)}
                        variant="ghost"
                        className="w-full"
                        listStyle="model"
                      />
                    </div>
                  ))}
                </div>
              )}

              {/* 生效进度（主进程真源）：刚在这里改过角色模型时，直接给真实状态而
                  不是静态说教 —— 只有「当前确实没有待生效」时才回落到机制说明。 */}
              <SubagentApplyStatusLine engine={engine ?? ''} className="px-3 pt-2" />
              {!subagentsGlobal && !subagentsUnified && runtime.subagents?.appliesOnSuspend && !applyNotice && (
                <div className="px-3 pt-2 text-[11px] leading-relaxed text-warn">
                  {t('subagentSuspendHint')}
                </div>
              )}
              {(subagentsGlobal || subagentsUnified) && engine && (
                <button
                  onClick={() => {
                    haptics.impact('light');
                    location.hash = `#settings?engine=${encodeURIComponent(engine)}`;
                  }}
                  className="mx-3 mt-2 self-start rounded-full bg-bg-active px-3 py-1.5 text-[11.5px] font-medium text-accent active:scale-95"
                >
                  {t('subagentGoEngineSettings')}
                </button>
              )}
            </div>
          )}
        </div>
      </Sheet>
    </>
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
        value={runtime.modes?.current ?? 'default'}
        options={(runtime.modes?.available?.length ? runtime.modes.available : [runtime.modes?.current ?? 'default']).map((m) => ({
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

/** 同时识别引擎失败 token 与当前实际消息文本，避免只认 token 时退化成无归因报错。 */
export function describeTowerFailure(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/experiment-off|tower experiment is disabled|KIMI_CODE_EXPERIMENTAL_TOWER/i.test(msg)) return translate('towerErrExperimentOff');
  if (/feature-not-assembled|tower feature is not assembled/i.test(msg)) return translate('towerErrNotAssembled');
  if (/owned-by-live-session|another live session owns|already.*tower|another session/i.test(msg)) return translate('towerErrOwned');
  if (/not-main-agent|only supported by the main agent/i.test(msg)) return translate('towerErrNotMain');
  if (/基准分支|不是 git 仓库|Base branch|not a git repository/i.test(msg)) return msg;
  return translate('towerErrGeneric', { detail: msg });
}

/**
 * TowerSwitch — 塔模式开关（kimi 原生 `tower_mode`），与 Plan / Goal 开关同区。
 *
 * ## 为什么开关不在塔行条里
 *
 * 行条的可见性由 `@shared/towerRail` 判定：**塔已开启才渲染**（塔关着时没有看板可
 * 展示）。所以「开塔」在行条里**永远点不到** —— 开关必须有一处常驻可达面。桌面把
 * 它放在 Composer 工具条（`TowerToggle`），手机端放在 ＋ 菜单（本组件），
 * 行条那边只留「汇报 / 收尾」。**两端同一分工**。
 *
 * ## 二次确认
 *
 * 开关都是写动作，而开塔会让引擎在当前分支上建立塔基准（`git checkout -b` 切走
 * 主检出，可能把未提交改动带进新分支）—— 触屏误触率高，故必须过应用内确认
 * （契约 127：禁原生 confirm/alert）。**base 不在此选择**：主进程按「当前分支」
 * 解析（与官方 TUI `/tower on`、Web 🗼 同口径），分支选择器留在桌面。
 */
export function TowerSwitch({
  capable,
  active,
  onSetTower,
}: {
  /** 引擎是否有原生塔面（`capabilities.tower` 投影）。false = 整行不渲染 ——
   *  能力判定走投影单一真源，本组件不猜引擎（契约 311）。 */
  capable: boolean;
  active: boolean;
  onSetTower?: (active: boolean) => void;
}): JSX.Element | null {
  const t = useT();
  // hook 必须在 early return 之前（hooks-guard 硬拦）。
  const [pending, setPending] = useState<'enter' | 'exit' | null>(null);
  if (!capable || !onSetTower) return null;

  return (
    <>
      <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px]">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          <span style={{ color: active ? 'var(--accent)' : 'var(--ink-soft)' }}>
            <TowerGlyph size={14} />
          </span>
        </span>
        <span className="min-w-0 flex-1 text-ink">{t('towerRailTitle')}</span>
        <button
          onClick={() => {
            haptics.impact('light');
            setPending(active ? 'exit' : 'enter');
          }}
          className="rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition active:scale-95"
          style={{
            borderColor: active ? 'transparent' : 'color-mix(in srgb, var(--line) 60%, transparent)',
            background: active ? 'var(--accent)' : 'var(--bg-panel)',
            color: active ? '#fff' : 'var(--ink-faint)',
          }}
        >
          {active ? t('towerSwitchOn') : t('towerSwitchOff')}
        </button>
      </div>

      {/* 开塔确认：把「基准分支取当前分支」与后果讲清（见上方注释）。 */}
      <ConfirmDialog
        open={pending === 'enter'}
        portal
        title={t('towerEnterConfirmTitle')}
        message={t('towerEnterConfirmBody')}
        confirmLabel={t('towerEnter')}
        onConfirm={() => {
          setPending(null);
          onSetTower(true);
        }}
        onClose={() => setPending(null)}
      />
      {/* 关塔确认：只退出塔模式，不拆检出、不删分支（要拆用行条的「收尾」）。 */}
      <ConfirmDialog
        open={pending === 'exit'}
        portal
        title={t('towerExitConfirmTitle')}
        message={t('towerExitConfirmBody')}
        confirmLabel={t('towerExit')}
        onConfirm={() => {
          setPending(null);
          onSetTower(false);
        }}
        onClose={() => setPending(null)}
      />
    </>
  );
}
