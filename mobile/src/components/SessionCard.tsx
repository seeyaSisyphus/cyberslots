import { useEffect, useRef, useState } from 'react';

import type { SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { StatusBadge } from './StatusBadge';
import { EngineIcon } from './EngineIcon';
import { Ic } from './TurnParts';

/**
 * SessionCard — 会话卡 + 左滑归档手势（手机端专属交互）。
 *
 * 手势口径（「轻扫即走」，非 iOS Mail 的停留态）：
 *  - 左滑露出背景里的归档圆钮（透明度/缩放随手势进度生长，纯提示不可点）；
 *  - 越过半程（COMMIT_AT）松手 → 归档：卡片滑出淡出、行高合拢，背景圆钮在
 *    卡片让位的瞬间完整亮相，随后整行收拢 —— 调 RPC 归档；
 *  - 半程之内松手 → 沿 house 曲线弹回原位，不归档；快速左甩（flick）按速度补判；
 *  - 进行中会话（starting/running/dispatching）：可拖但到不了提交阈值（弹性墙），
 *    用户明确推过半程松手则弹回并 toast 说明（同桌面禁用按钮 + tooltip 语义）。
 *
 * 实现要点：
 *  - 容器 touch-action: pan-y —— 横向位移不触发列表滚动、纵向照常滚；再加方向锁
 *    双保险（首 5px 判定主方向）。React 触摸监听是 passive 的，不依赖 preventDefault。
 *  - 拖拽期直接写各层 inline 样式（零 re-render，armed 变色只在跨越阈值瞬间触发）；
 *    松手才给根挂 .swipe-settle 过渡类再写目标值 —— 同步块内「加类 + 改样式」
 *    触发 CSS transition（house 曲线），回弹/离场都走这条路。
 *  - 离场两段错峰并行：滑出淡出（280ms）→ 110ms 后行高合拢（grid-rows 0fr→200ms）
 *    → 360ms 数据乐观移除 + RPC。动画全程无跳变，RPC 失败由 store 重拉回滚。
 *  - 回弹途中再按住：摘过渡类、读 computedTransform 冻结为新的拖拽基准，不跳变。
 */

/** 露出的动作区宽度（px）：44px 圆钮 + 右侧留白。 */
const REVEAL_W = 76;
/** 提交阈值 = 半程：滑过它松手即归档，反之弹回。 */
const COMMIT_AT = REVEAL_W / 2;
/** flick 补判速度（px/ms）：快甩即使未过半程也提交。 */
const FLICK_V = -0.45;
/** 方向锁死前的死区（px）。 */
const LOCK_AT = 5;

/** 路径基名（Windows 反斜杠 / POSIX 斜杠通吃；去尾分隔符）。 */
function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}
/** 速度采样窗口（ms）：取该窗口首尾样本算瞬时速度。 */
const V_WINDOW_MS = 110;
/** busy 会话允许的最大拖距（px）：一点弹性反馈但到不了提交阈值。 */
const BUSY_CAP = 22;

interface Sample {
  x: number;
  t: number;
}

export function SessionCard({ session, onOpen }: { session: SessionSummary; onOpen: () => void }): JSX.Element {
  const dispatching = useRemoteStore((s) => !!s.dispatching[session.id]);
  const archiveSession = useRemoteStore((s) => s.archiveSession);
  const showToast = useRemoteStore((s) => s.showToast);
  // 卡片摘要（session.digests）：上下文占用环 / todo 计划进度 / 当前执行行 ——
  // 总控台驾驶舱同款信息密度，不必点进会话即可掌握进展。
  const digest = useRemoteStore((s) => s.digests[session.id]);
  const busy = session.status === 'starting' || session.status === 'running' || dispatching;
  // 未读判定（双源）：桌面 unread 标志 + 本机已读账压制——手机正看着/刚看完
  // 的会话被桌面失焦误标时（locallyRead 已记到当前 updatedAt），黄点不显示。
  const locallyReadAt = useRemoteStore((s) => s.locallyRead[session.id]);
  const showUnread = !!session.unread && locallyReadAt !== session.updatedAt;
  // 多根工作区徽标：与 cwd 不同源的其余根计数（cwd 可能是某根的子目录，
  // 此时该根也计入 —— 展示口径是「除当前所在目录外还有 N 个工作目录」）。
  const extraRoots = session.workspaceRoots
    ? session.workspaceRoots.filter((r) => r !== session.cwd).length
    : 0;

  const rootRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  const discRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);
  /** 手势进行时状态（ref 直写，不进 React 状态）。 */
  const gesture = useRef<{
    x0: number;
    y0: number;
    locked: null | 'h' | 'v';
    /** 回弹途中接手的基准位移。 */
    baseX: number;
    x: number;
    samples: Sample[];
  }>({ x0: 0, y0: 0, locked: null, baseX: 0, x: 0, samples: [] });
  const armedRef = useRef(false);
  /** 最近一次横向拖动的时刻：短窗内浏览器合成的 click 判定为误触吞掉。 */
  const lastSwipeAt = useRef(0);
  /** 离场已提交标记（防 settle 二次触发）。 */
  const committingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [armed, setArmed] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) clearTimeout(t);
      pending.length = 0;
    };
  }, []);

  /** 把位移落到 DOM：卡片平移淡出 + 背景钮随进度生长。p = 进度 0..1。 */
  const paint = (x: number, fade = 1): void => {
    const track = trackRef.current;
    const hint = hintRef.current;
    const disc = discRef.current;
    const label = labelRef.current;
    if (!track || !hint || !disc || !label) return;
    const p = Math.min(1, Math.max(0, -x / REVEAL_W));
    track.style.transform = `translateX(${x}px)`;
    track.style.opacity = String(fade);
    hint.style.opacity = (p * 0.92).toFixed(3);
    disc.style.opacity = (0.35 + 0.65 * p).toFixed(3);
    disc.style.transform = `scale(${(0.62 + 0.38 * p).toFixed(3)})`;
    label.style.opacity = (p * p).toFixed(3);
    const crossed = p >= 0.5 && !busy && fade === 1;
    if (crossed !== armedRef.current) {
      armedRef.current = crossed;
      setArmed(crossed); // 过阈变色只在跨越瞬间触发一次渲染
    }
  };

  const onTouchStart = (e: React.TouchEvent): void => {
    if (committingRef.current || collapsed) return;
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track) return;
    // 回弹/弹回动画途中按住：摘过渡类，把当前位置冻结成新的拖拽基准。
    let baseX = 0;
    if (root.classList.contains('swipe-settle')) {
      root.classList.remove('swipe-settle');
      const m = getComputedStyle(track).transform;
      try {
        baseX = m === 'none' ? 0 : new DOMMatrixReadOnly(m).m41;
      } catch {
        baseX = 0;
      }
    }
    armedRef.current = false;
    setArmed(false);
    const t = e.touches[0];
    const now = performance.now();
    gesture.current = {
      x0: t.clientX,
      y0: t.clientY,
      locked: null,
      baseX,
      x: baseX,
      samples: [{ x: baseX, t: now }],
    };
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (committingRef.current || collapsed) return;
    const g = gesture.current;
    if (!g.samples.length) return;
    const t = e.touches[0];
    const dxRaw = t.clientX - g.x0;
    const dyRaw = t.clientY - g.y0;
    if (g.locked === null) {
      if (Math.abs(dxRaw) < LOCK_AT && Math.abs(dyRaw) < LOCK_AT) return;
      g.locked = Math.abs(dxRaw) > Math.abs(dyRaw) ? 'h' : 'v';
      if (g.locked === 'h') setDragging(true);
    }
    if (g.locked !== 'h') return;
    lastSwipeAt.current = Date.now();
    // 只向左有效；超过露全宽进橡皮筋区（渐近线衰减，「有墙」手感）。
    let x = g.baseX + dxRaw;
    const over = -x - REVEAL_W;
    if (over > 0) x = -(REVEAL_W + 18 * (1 - 1 / (1 + over / 48)));
    if (busy) {
      const overCap = -x - BUSY_CAP;
      if (overCap > 0) x = -(BUSY_CAP + 10 * (1 - 1 / (1 + overCap / 24)));
    }
    g.x = Math.min(0, x);
    const now = performance.now();
    g.samples.push({ x: g.x, t: now });
    while (g.samples.length > 2 && now - g.samples[0].t > V_WINDOW_MS) g.samples.shift();
    paint(g.x);
  };

  const endGesture = (): void => {
    setDragging(false);
    gesture.current.samples = [];
  };

  /** 松手裁决：commit=过半程或快甩；busyAttempted=busy 会话被明确推向提交。 */
  const settle = (commit: boolean, busyAttempted: boolean): void => {
    endGesture();
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track || committingRef.current) return;
    if (!commit) {
      if (busyAttempted) showToast('会话进行中，无法归档');
      root.classList.add('swipe-settle'); // 加类与写目标值同块 → transition 生效
      paint(0);
      timers.current.push(
        setTimeout(() => {
          root.classList.remove('swipe-settle');
          armedRef.current = false;
          setArmed(false);
        }, 340),
      );
      return;
    }
    committingRef.current = true;
    root.classList.add('swipe-settle');
    const w = track.offsetWidth || 280;
    paint(-(w + 36), 0); // 滑出整个裁剪盒并淡出；背景圆钮保持满格亮相
    // 错峰两段式离场：滑出先行，110ms 后行高合拢并行，收尾才动数据。
    timers.current.push(setTimeout(() => setCollapsed(true), 110));
    timers.current.push(setTimeout(() => void archiveSession(session.id), 360));
  };

  const onTouchEnd = (): void => {
    const g = gesture.current;
    if (g.locked !== 'h' || committingRef.current || collapsed) return;
    const first = g.samples[0];
    const last = g.samples[g.samples.length - 1];
    // 停顿超过采样窗再松手：窗口已陈旧，速度按 0 算（防「快甩后停住松手」误判 flick）。
    const stale = performance.now() - last.t > V_WINDOW_MS;
    const span = last.t - first.t;
    const v = !stale && span > 1 ? (last.x - first.x) / span : 0;
    const dist = -g.x;
    if (busy) {
      settle(false, dist >= COMMIT_AT);
      return;
    }
    const flick = v < FLICK_V && dist > 12;
    settle(dist >= COMMIT_AT || flick, false);
  };

  const onTouchCancel = (): void => {
    const g = gesture.current;
    if (g.locked !== 'h' || committingRef.current || collapsed) return;
    settle(false, false);
  };

  return (
    /* 行高合拢壳：grid-template-rows 1fr→0fr，任意内容高度自适应 */
    <div className={`collapsible ${collapsed ? '' : 'open'}`}>
      <div>
        <div
          ref={rootRef}
          className="select-none"
          style={{ touchAction: 'pan-y', WebkitTouchCallout: 'none' } as React.CSSProperties}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchCancel}
          onClickCapture={(e) => {
            // 刚完成横向拖动的松手会被浏览器合成 click —— 吞掉防误开会话。
            if (Date.now() - lastSwipeAt.current < 320) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <div ref={clipRef} className="relative overflow-hidden rounded-xl">
            {/* 背景动作层：随滑动进度生长的归档提示（纯视觉，不可点）。
                初始透明由 JSX 内联值给出，此后 paint() 直接接管这些属性。 */}
            <div
              ref={hintRef}
              className="swipe-hint pointer-events-none absolute inset-0 flex items-center justify-end pr-[15px]"
              style={{
                opacity: 0,
                background: 'linear-gradient(90deg, transparent 34%, color-mix(in srgb, var(--accent) 13%, transparent) 100%)',
              }}
            >
              <div className="flex flex-col items-center gap-[3px]">
                <div
                  ref={discRef}
                  className={`swipe-disc flex h-11 w-11 items-center justify-center rounded-full ${armed ? 'disc-armed' : ''}`}
                  style={{
                    background: armed ? 'var(--accent)' : 'var(--bg)',
                    border: `1.5px solid ${armed ? 'var(--accent)' : 'var(--line)'}`,
                    opacity: 0,
                    transform: 'scale(0.62)',
                  }}
                >
                  <svg
                    width="19"
                    height="19"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke={armed ? '#fff' : 'var(--accent)'}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect width="20" height="5" x="2" y="3" rx="1" />
                    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
                    <path d="M10 12h4" />
                  </svg>
                </div>
                <div
                  ref={labelRef}
                  className="swipe-label text-[10px] font-medium leading-none"
                  style={{ color: armed ? 'var(--accent)' : 'var(--ink-faint)', opacity: 0 }}
                >
                  归档
                </div>
              </div>
            </div>

            {/* 卡片滑动层：拖拽期直写 transform，松手由 .swipe-settle 接管过渡 */}
              <div ref={trackRef} className="swipe-track relative" style={{ transform: 'translateX(0px)', opacity: 1 }}>
              <button
                onClick={onOpen}
                className="flex w-full items-center gap-2.5 rounded-xl border p-3 text-left active:opacity-70"
                style={{
                  borderColor: 'var(--line)',
                  background: 'var(--bg-panel)',
                  boxShadow: dragging ? '0 6px 18px rgba(0,0,0,0.14)' : undefined,
                  transitionProperty: 'box-shadow',
                  transitionDuration: '200ms',
                }}
              >
                {/* 引擎图标圆片：与右侧两行文本块按几何中线对齐（items-center） */}
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full" style={{ background: 'var(--bg-hover)' }} aria-hidden>
                  <EngineIcon engine={session.engine} size={17} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    <StatusBadge status={session.status} interrupted={!!session.interrupted} />
                    <span className="min-w-0 flex-1 truncate text-[14px] font-medium" style={{ color: 'var(--ink)' }}>
                      {session.title}
                    </span>
                    {showUnread && <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full" style={{ background: 'var(--accent)' }} />}
                  </span>
                  {/* 元信息行（items-baseline + 非文本项 self-center）：工作区位
                      前置回答「在哪干活」，时间右对齐；引擎只以左侧圆片图标示意，
                      不再重复文字名。 */}
                  <span className="mt-1 flex items-baseline gap-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    <span className="flex min-w-0 flex-1 items-baseline gap-1">
                      <span className="flex shrink-0 self-center">
                        <Ic name="folder" size={12} />
                      </span>
                      <span className="min-w-0 truncate font-mono text-[10.5px]">{baseName(session.cwd)}</span>
                      {extraRoots > 0 && (
                        <span className="shrink-0 self-center rounded-full px-1.5 text-[9px] leading-[15px]" style={{ background: 'var(--bg-hover)' }}>
                          +{extraRoots}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0">{relative(session.updatedAt)}</span>
                  </span>
                  {/* 「正在做什么」一行（总控台同款语义）：执行中走双层流光
                      （activity-text，正文实色保 LCD 清晰）；等待操作琥珀、
                      出错红墨、被打断/完成弱墨。 */}
                  {digest?.activity && (
                    <span
                      className={`mt-1 block truncate text-[11.5px] ${busy && session.status !== 'awaiting' ? 'activity-text' : ''}`}
                      data-text={digest.activity}
                      style={
                        busy && session.status !== 'awaiting'
                          ? undefined
                          : {
                              color:
                                session.status === 'error'
                                  ? 'var(--err)'
                                  : session.status === 'awaiting'
                                    ? 'var(--warn)'
                                    : 'var(--ink-faint)',
                            }
                      }
                    >
                      {digest.activity}
                    </span>
                  )}
                  {/* 指标行：上下文占用环 · todo 计划进度条（总控台同款） */}
                  {(digest?.usage || digest?.plan) && (
                    <span className="mt-1.5 flex items-center gap-2">
                      {digest?.usage && digest.usage.size > 0 && (
                        <MiniContextRing used={digest.usage.used} size={digest.usage.size} />
                      )}
                      {digest?.plan && digest.plan.total > 0 && <PlanBar done={digest.plan.done} total={digest.plan.total} />}
                    </span>
                  )}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function relative(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** MiniContextRing — 卡片内上下文占用小圆环（桌面总控台 ContextRing 同款
 *  视觉：环色随占比 ink-faint→warn→err；14px 内联，无弹卡）。 */
function MiniContextRing({ used, size }: { used: number; size: number }): JSX.Element {
  const pct = Math.min(1, size > 0 ? used / size : 0);
  const R = 5.5;
  const CIRC = 2 * Math.PI * R;
  const color = pct >= 0.9 ? 'var(--err)' : pct >= 0.7 ? 'var(--warn)' : 'var(--ink-faint)';
  return (
    <span className="shrink-0 self-center" aria-label={`上下文 ${Math.round(pct * 100)}%`}>
      <svg width="14" height="14" viewBox="0 0 14 14">
        <circle cx="7" cy="7" r={R} fill="none" stroke="var(--line)" strokeWidth="2.5" />
        <circle cx="7" cy="7" r={R} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${pct * CIRC} ${CIRC}`} transform="rotate(-90 7 7)" />
      </svg>
    </span>
  );
}

/** PlanBar — todo 计划进度条（桌面总控台同款：4px 细条 + n/m 标签，
 *  全部完成变绿）。 */
function PlanBar({ done, total }: { done: number; total: number }): JSX.Element {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const color = done >= total ? 'var(--ok)' : 'var(--accent)';
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="h-1 min-w-0 flex-1 self-center overflow-hidden rounded-full" style={{ background: 'var(--bg-active)' }}>
        <span className="block h-full rounded-full transition-[width] duration-500" style={{ width: `${pct}%`, background: color }} />
      </span>
      <span className="shrink-0 text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
        {done}/{total}
      </span>
    </span>
  );
}
