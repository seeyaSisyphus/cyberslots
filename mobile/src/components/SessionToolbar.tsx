import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';

import type { PermissionMode, SessionRuntimeView } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useKeyboardInset } from '../hooks/useKeyboardInset';

/** ContextRing — 上下文占用圆环（桌面 Composer 同款视觉）：环色随占比
 *  ink-faint→warn→err；点按弹信息卡（百分比大字 + 分段进度条 + 已用/剩余/窗口）。 */
export function ContextRing({ runtime }: { runtime: SessionRuntimeView | undefined }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  // 信息卡进/离场状态机：关闭先播 pop-out 再卸载（防硬切）
  const card = useEnterLeave(open, 160);
  const usage = runtime?.usage;
  if (!usage || usage.size <= 0) return null;
  const pct = Math.min(1, usage.used / usage.size);
  const R = 6.5;
  const CIRC = 2 * Math.PI * R;
  const color = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink-faint)';
  const barColor = pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--accent)';
  const fmtTokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}K` : String(n));
  return (
    <div className="relative shrink-0 self-center">
      <button onClick={() => setOpen(!open)} aria-label="上下文占用" className="flex h-7 w-7 items-center justify-center">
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
            className={`absolute bottom-9 right-0 z-40 w-64 rounded-2xl p-4 shadow-lg ${card.leaving ? 'pop-out' : 'pop-in'}`}
            style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', pointerEvents: card.leaving ? 'none' : undefined }}
          >
            <div className="mb-3 flex items-baseline justify-between">
              <span className="text-[13px] font-semibold">上下文</span>
              <span className="text-lg font-semibold tabular-nums" style={{ color: pct > 0.85 ? 'var(--err)' : pct > 0.65 ? 'var(--warn)' : 'var(--ink)' }}>
                {Math.round(pct * 100)}%
              </span>
            </div>
            <div className="mb-3 h-2 overflow-hidden rounded-full" style={{ background: 'var(--bg-active)' }}>
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${pct * 100}%`, background: barColor }}
              />
            </div>
            <div className="mb-3 space-y-1.5 text-[11.5px]">
              <div className="flex justify-between">
                <span style={{ color: 'var(--ink-faint)' }}>已用</span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--ink)' }}>{fmtTokens(usage.used)}</span>
              </div>
              <div className="flex justify-between">
                <span style={{ color: 'var(--ink-faint)' }}>剩余</span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--ink)' }}>{fmtTokens(Math.max(0, usage.size - usage.used))}</span>
              </div>
              <div className="flex justify-between">
                <span style={{ color: 'var(--ink-faint)' }}>窗口</span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--ink)' }}>{fmtTokens(usage.size)}</span>
              </div>
            </div>
            <div className="rounded-lg px-3 py-2 text-[11px] leading-5" style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}>
              压缩上下文请在桌面端操作
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** 模型显示名 —— 同桌面 modelDisplayLabel 的精简版：目录 displayName 不可得时，
 *  对带 provider/ 前缀的 slug（opencode/omp/dsh 等）去前缀只显示模型名；
 *  kimi/codex/claude 的 id 本身无前缀，原样显示。 */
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

/** runtime.models.available → provider 分组（同桌面 OpencodeModelPicker：
 *  slug 的 providerID 段做组题；无前缀归「默认」组，保持原顺序）。 */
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

/** ModelPicker — 模型选择（锚定模型名钮上方弹出，不遮挡当前模型名；
 *  口径同桌面选择器：只列服务端已按设置页显隐过滤后的 available（当前模型
 *  始终保留置顶可回选），按 provider 分组 + 关键字过滤；running 切换 toast 下一条生效）。 */
export function ModelPicker({ sessionId, runtime, onToast }: { sessionId: string; runtime: SessionRuntimeView | undefined; onToast: (s: string) => void }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!runtime) return null;
  const current = runtime.models.current;
  // 列表 = 服务端过滤后的 available（剔除空 id）；当前模型不在其中（被隐藏/
  // 目录未含/引擎未上报）时置顶保留，保证触发钮与实际生效模型一致（同桌面）。
  const clean = runtime.models.available.filter((m) => m);
  const available = clean.includes(current) || !current ? clean : [current, ...clean];
  const label = (id: string): string => (id ? modelDisplayLabel(undefined, id) : '默认模型');
  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(true)}
        className="max-w-[32vw] shrink-0 self-center truncate rounded-lg px-2 py-1 text-[11.5px]"
        style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
      >
        {label(current)} <span style={{ color: 'var(--ink-faint)' }}>▾</span>
      </button>
      <ModelSheet
        open={open}
        current={current}
        groups={groupModels(available)}
        anchorRef={btnRef}
        onPick={(id) => {
          setOpen(false);
          void client.call('session.setModel', { sessionId, modelId: id }, 60_000).catch(() => onToast('切换失败'));
          onToast('已切换 · 下一条消息生效');
        }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** 模型弹层：锚定触发钮上方弹出（EffortPicker 同款测量式定位，不遮挡当前
 *  模型名），水平撑满 ±8px 边距；搜索 + provider 分组列表（视觉同桌面弹层：
 *  组题大写小字 + 当前项 accent 高亮）。open 驱动进/离场动画（关闭播完
 *  pop-out 才卸载）；iOS 键盘弹出时整体上抬避让并压缩高度。 */
function ModelSheet({ open, current, groups, anchorRef, onPick, onClose }: { open: boolean; current: string; groups: ModelGroup[]; anchorRef: RefObject<HTMLButtonElement>; onPick: (id: string) => void; onClose: () => void }): JSX.Element | null {
  const [query, setQuery] = useState('');
  // 关闭即清搜索词（组件常驻保活挂动画状态机，重开不残留上次过滤）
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
  // 定位：锚定模型名钮上方 4px、水平居中（宽撑满 ±8px 边距）；iOS 布局视口
  // 不随键盘收缩，kbInset 把卡片整体抬到键盘上方，高度上限随之压缩防溢出。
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
        style={{ ...popupStyle(), border: '1px solid var(--line)', background: 'var(--bg)', pointerEvents: leaving ? 'none' : undefined }}
        className={`z-40 flex flex-col overflow-hidden rounded-2xl shadow-lg ${leaving ? 'pop-out' : 'pop-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 pb-2 pt-3">
          <div className="flex-1 text-[13px] font-medium">选择模型</div>
          <button onClick={onClose} className="rounded-lg px-2 py-1 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            关闭
          </button>
        </div>
        <div className="px-4 pb-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索模型…"
            className="w-full rounded-lg px-3 py-1.5 text-[12.5px] outline-none"
            style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-3">
          {filtered.length === 0 ? (
            <div className="px-4 py-6 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
              无匹配模型
            </div>
          ) : (
            filtered.map((g) => (
              <div key={g.provider}>
                <div className="px-4 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                  {g.provider || '默认'}
                </div>
                {g.models.map((m) => (
                  <button
                    key={m}
                    onClick={() => onPick(m)}
                    className="flex w-full items-center gap-2 px-4 py-2 text-left text-[13px]"
                    style={{ background: m === current ? 'var(--accent-soft)' : 'transparent', color: m === current ? 'var(--accent)' : 'var(--ink)' }}
                  >
                    <span className="min-w-0 flex-1 truncate">{modelDisplayLabel(undefined, m)}</span>
                    {m === current && <span className="shrink-0 text-[10px]">当前</span>}
                  </button>
                ))}
              </div>
            ))
          )}
          <div className="px-4 pt-3 text-[10px]" style={{ color: 'var(--ink-faint)' }}>
            仅显示设置页未隐藏的模型（同桌面）
          </div>
        </div>
      </div>
    </>
  );
}

/** 思考档显示名 — 同桌面 i18n 短词（effortLow…）；目录 variants 的未知 id 原样显示。 */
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

/** EffortSlider — 桌面 Composer.EffortSlider 同款 4-stop 滑轨：
 *  拖动/点击档位即选，filled accent track 到拇指，拉满档流光 + 拇指脉冲。 */
function EffortSlider({ index, count, onSelect }: { index: number; count: number; onSelect: (i: number) => void }): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const maxed = index === count - 1;

  const pick = (clientX: number): void => {
    const el = trackRef.current;
    if (!el || count < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onSelect(Math.round(ratio * (count - 1)));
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
      <div className="absolute left-0 right-0 top-1/2 h-3.5 -translate-y-1/2 rounded-full" style={{ background: 'var(--bg-active)' }} />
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
        className={`absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full shadow-md transition-all duration-150 ${maxed ? 'effort-max-thumb' : ''}`}
        style={{ left: `${(index / (count - 1)) * 100}%`, border: '1px solid var(--line)', background: '#fff' }}
      />
    </div>
  );
}

/** EffortPicker — 思考深度（runtime.thinking 缺省 = 不支持，隐藏）。
 *  交互与样式对齐桌面 Composer.EffortPicker：触发钮显示当前档（未显选时
 *  「跟随默认」），弹层 fixed 于触发钮上方，内部滑轨拖动/点击即选；
 *  kimi/omp/claude 下标全档名，codex/opencode/dsh 只标首末档。 */
export function EffortPicker({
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
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // 同桌面：每次打开弹层重置，一次拖拽只提示一次生效说明。
  const notifiedRef = useRef(false);
  useEffect(() => {
    if (open) notifiedRef.current = false;
  }, [open]);
  // 弹层进/离场状态机：关闭先播 pop-out 再卸载（防硬切）
  const popup = useEnterLeave(open, 160);

  if (!runtime?.thinking) return null;
  const available = runtime.thinking.available.filter(Boolean);
  if (available.length < 2) return null;
  const current = runtime.thinking.current;
  const followDefault = !current || !available.includes(current);
  const index = followDefault ? 0 : available.indexOf(current);
  const label = followDefault ? '跟随默认' : effortLabel(current);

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
    if (!notifiedRef.current) {
      notifiedRef.current = true;
      onToast('已切换 · 下一条消息生效');
    }
    void client
      .call('session.setEffort', { sessionId, effort: value }, 60_000)
      .then(() => client.call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000))
      .then((v) => setRuntime(sessionId, v))
      .catch(() => onToast('切换失败'));
  };

  const allLabels = engine === 'kimi' || engine === 'omp' || engine === 'claude';

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        className="flex max-w-[30vw] shrink-0 items-center gap-1 self-center whitespace-nowrap rounded-lg px-2 py-1 text-[11.5px] transition"
        style={{ color: 'var(--ink-soft)' }}
      >
        <span className={`min-w-0 truncate ${!followDefault && index === available.length - 1 ? 'effort-max-label' : ''}`}>{label}</span>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {popup.mounted && (
        <>
          <div
            className={`fixed inset-0 z-30 ${popup.leaving ? 'overlay-out' : 'overlay-in'}`}
            style={popup.leaving ? { pointerEvents: 'none' } : undefined}
            onClick={() => setOpen(false)}
          />
          <div
            style={{ ...popupStyle(), border: '1px solid var(--line)', background: 'var(--bg-input)', pointerEvents: popup.leaving ? 'none' : undefined }}
            className={`z-40 rounded-2xl p-4 shadow-lg ${popup.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center">
              <span className={`text-[12px] font-medium ${!followDefault && index === available.length - 1 ? 'effort-max-label' : ''}`}>{label}</span>
            </div>
            <EffortSlider index={index} count={available.length} onSelect={select} />
            <div className="mt-2 flex justify-between text-[10px]" style={{ color: 'var(--ink-faint)' }}>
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

const MODE_LABELS: Record<PermissionMode, string> = { default: '普通', auto: '自动', yolo: 'YOLO' };

/** ModeSwitch — 权限模式 + 计划模式开关（可用值以 runtime.modes 为准）。 */
export function ModeSwitch({ sessionId, runtime, onToast }: { sessionId: string; runtime: SessionRuntimeView | undefined; onToast: (s: string) => void }): JSX.Element | null {
  if (!runtime) return null;
  const refresh = (): void => {
    void client.call('session.getRuntime', { sessionId }, 60_000).catch(() => undefined);
  };
  return (
    <div className="flex items-center gap-1.5">
      <select
        value={runtime.modes.current}
        onChange={(e) => {
          void client.call('session.setMode', { sessionId, mode: e.target.value }, 60_000).then(refresh).catch(() => onToast('切换失败'));
        }}
        className="rounded-lg px-2 py-1 text-[11.5px] outline-none"
        style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
      >
        {(runtime.modes.available.length ? runtime.modes.available : [runtime.modes.current]).map((m) => (
          <option key={m} value={m}>
            {MODE_LABELS[m] ?? m}
          </option>
        ))}
      </select>
      <button
        onClick={() => {
          void client
            .call('session.setPlanMode', { sessionId, active: !runtime.modes.planMode }, 60_000)
            .then((r) => {
              const effective = (r as { planMode?: boolean })?.planMode;
              if (effective !== runtime.modes.planMode) onToast(effective ? 'Plan 已开启' : 'Plan 已关闭');
              refresh();
            })
            .catch(() => onToast('该引擎不支持 Plan'));
        }}
        className="rounded-full px-2 py-1 text-[11px]"
        style={{
          background: runtime.modes.planMode ? 'var(--accent)' : 'transparent',
          color: runtime.modes.planMode ? '#fff' : 'var(--ink-faint)',
          border: '1px solid var(--line)',
        }}
      >
        Plan
      </button>
    </div>
  );
}
