import { useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, Lock, MessageSquare, Pin, Play } from 'lucide-react';

import type { EngineId, SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useMobileXAgentStore } from '../store/xagentRemoteActions';
import { resumeInterruptedSession } from '../store/interruptedTasks';
import { BrandSpinner } from './BrandSpinner';
import { StatusBadge } from './StatusBadge';
import { EngineIcon } from './EngineIcon';
import { AgentOrbitRing } from './AgentOrbitRing';
import { Ic } from './TurnParts';
import { mobileRaceHintForSession } from './RaceStatusPill';
import { haptics } from '../services/haptics';
import { baseName, splitPrefixEmoji } from '@shared/format';
import { isBackgroundRunning } from '@shared/boardSessions';
import { isSessionArchiveBlocked } from '@shared/sessionActivity';
import { useI18nStore, useT } from '../i18n';

/**
 * SessionCard — 会话卡 + 两段式左滑归档手势（防误操作设计）。
 *
 * 防误操作三层防护网：
 *  1. 严格方向锁与死区：
 *     - LOCK_AT = 8px 死区；
 *     - |dx| >= 8 且 |dx| > |dy| * 1.5 才锁定横向，严防列表纵向滚动浏览时误入横向滑动。
 *  2. 短滑停留态（Swipe-to-Reveal 默认安全区）：
 *     - 左滑达到 REVEAL_THRESHOLD（32px）但未达 COMMIT_DEEP 时，松手卡片吸附停留在
 *       translateX(-80px)，右侧露出清晰的「归档」操作按钮；
 *     - 用户必须显式点击右侧「归档」按钮才执行归档；
 *     - 点击卡片主体、向右轻扫、上下滚动列表均自动收回卡片弹回原位（不打开会话）；
 *     - 废除短距离 flick 速度补偿直接删除逻辑，彻底杜绝快速扫过列表误归档。
 *  3. 贯穿长滑（Deep Swipe 熟练用户快捷通道）：
 *     - 仅当拉动距离 >= 150px（COMMIT_DEEP）时，触发视觉跃迁（金色实心 + 放大光晕）
 *       与微弱触觉震动反馈（Haptic 15ms），提示文字变为「松手归档」；
 *     - 此时松手直接贯穿归档；中途拉回 < 150px 则降级为短滑停留态。
 *  4. 全局单卡展开互斥：
 *     - activeSwipeId 协调，同时仅允许 1 张卡片展开；滚动列表自动收起。
 *  5. 事后撤销安全网：
 *     - 归档后顶部弹出带 [撤销] 按钮的 Toast，点击即可一键原位恢复。
 */

/** 露出的动作区宽度（px）：44px 圆钮 + 留白。 */
const REVEAL_W = 80;
/** 判定进入停留展开态的最小滑动距离（px）。 */
const REVEAL_THRESHOLD = 32;
/** 贯穿深滑阈值（px）：蓄意长距离深拉松手才直接归档。 */
const COMMIT_DEEP = 150;
/** 方向锁死前的死区（px）。 */
const LOCK_AT = 8;
/** 速度采样窗口（ms）：取该窗口首尾样本算瞬时速度。 */
const V_WINDOW_MS = 110;
/** busy 会话允许的最大拖距（px）：弹性反馈但到不了任何操作阈值。 */
const BUSY_CAP = 22;

/** 四角星芒路径：中心点 + 四个尖角（凹菱形）。 */
// 轨道小星 path 已下沉 @shared/starGlyphs（与桌面/手机 PlanetOrbit 同一份）。

interface Sample {
  x: number;
  t: number;
}
/** 清洗卡片摘要中的 Markdown 格式符号与标题残片（纯呈现层净噪，不改原始数据）。 */
export function cleanActivityText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/^#+\s+/gm, '')
    .replace(/```[a-zA-Z0-9_-]*/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/^[·\s]+|[·\s]+$/g, '')
    .trim();
}


export interface SessionCardProps {
  session: SessionSummary;
  onOpen: () => void;
  depth?: number;
  isBranch?: boolean;
  isLastChild?: boolean;
  parentEngine?: EngineId;
  hasChildren?: boolean;
  childrenCount?: number;
  childrenCollapsed?: boolean;
  onToggleChildren?: () => void;
  /** 在同名项目组/聊天组/工作区组内展开时隐藏重复的目录名，紧凑排布；置顶组或平铺时保留目录行。 */
  hideFolder?: boolean;
}

export function SessionCard({
  session,
  onOpen,
  depth = 0,
  isBranch = false,
  isLastChild = false,
  parentEngine,
  hasChildren = false,
  childrenCount = 0,
  childrenCollapsed = false,
  onToggleChildren,
  hideFolder = false,
}: SessionCardProps): JSX.Element {
  const dispatching = useRemoteStore((s) => !!s.dispatching[session.id]);
  const archiveSession = useRemoteStore((s) => s.archiveSession);
  const showToast = useRemoteStore((s) => s.showToast);
  const activeSwipeId = useRemoteStore((s) => s.activeSwipeId);
  const setActiveSwipeId = useRemoteStore((s) => s.setActiveSwipeId);
  const t = useT();

  const locked = !!session.locked;
  const isOpen = activeSwipeId === session.id;
  const digest = useRemoteStore((s) => s.digests[session.id]);
  const xagentActive = useMobileXAgentStore((s) => !!s.parentSignals[session.id]?.active);
  // 赛马寄生会话：宿主自身无回合（idle），但赛马在进行 → 与桌面侧栏 RowIndicator
  // 同口径，用轨道环/黄问号表达赛马状态（raceHint 仅在同名自身无状态时生效）。
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const races = useMemo(() => Object.values(raceViewModels ?? {}), [raceViewModels]);
  const sessionRace = useMemo(
    () => races.find((r) => r.parentSessionId === session.id || Object.values(r.sessions).includes(session.id)),
    [races, session.id],
  );
  const hasRace = sessionRace != null;
  const raceActive = hasRace && sessionRace.stage !== 'done' && sessionRace.stage !== 'config';
  const raceHint = useMemo(() => mobileRaceHintForSession(races, session.id), [races, session.id]);
  // starting 是引擎生命周期状态，不算对话进行中：只有 running 或真实投递在途
  // 才给首页卡片「进行中」轨道环/流光。引擎启动中保留归档拦截，但提示单独区分。
  const conversationBusy = session.status === 'running' || dispatching;
  const awaitingInput = session.status === 'awaiting';
  const engineStarting = session.status === 'starting' && !conversationBusy;
  const busy = conversationBusy || raceHint === 'running';
  const raceAwaiting = raceHint === 'awaiting' && !busy && session.status !== 'error';
  // 后台任务运行中（回合已收尾但引擎侧仍有存活/待接续的后台任务）：门槛唯一真源
  // `@shared/boardSessions.isBackgroundRunning`（桌面 Sidebar/SessionCard 同源）。
  // 自身 running/awaiting/error/starting 与投递在途由自身状态表达；赛马待决策优先
  // （raceAwaiting/error 在前），与桌面卡面顺序一致。
  const bgRunning =
    !busy &&
    !engineStarting &&
    !raceAwaiting &&
    isBackgroundRunning(session.status, digest?.bg, dispatching, Boolean(digest?.bgActive || xagentActive));
  // 归档拦截口径与桌面一致（archiveBlockedRace）：赛马在进行即算在档（含等决策/定稿），
  // 与会话自身忙碌同等对待；引擎启动中同样不归档，但它是引擎态、不并入对话 busy；
  // locked 走独立分支，勿并入。
  const archiveBlocked = isSessionArchiveBlocked({
    status: session.status,
    dispatching,
    raceActive: raceHint !== null,
  });
  const locallyReadAt = useRemoteStore((s) => s.locallyRead[session.id]);
  // 未读是会话自身状态（语义「已完成未查看」）：只有本体 unread、未被本地已读压制，
  // 且当前未处于进行中/等待用户确认(awaiting)/后台任务挂起/赛马等待决策时才亮黄点。
  const showUnread =
    !!session.unread &&
    locallyReadAt !== session.updatedAt &&
    !busy &&
    !awaitingInput &&
    !bgRunning &&
    !raceAwaiting;
  // 隔离 worktree 待合流状态（分支图标默认高亮）：冲突中琥珀、待合流提交/
  // 未提交改动金色、干净/无数据中性灰。dirty===true 判等（旧桌面不返回该
  // 字段，undefined 按 false 处理）。快照更新时仅本会话条目引用变化的卡重渲染。
  const wtPending = useRemoteStore((s) => (session.worktreeBranch ? s.pendingMerge?.[session.id] : undefined));
  const wtConflict = !!wtPending?.merging;
  const wtHasWork = !wtConflict && !!wtPending && (wtPending.ahead > 0 || wtPending.dirty === true);
  const wtAria = (() => {
    const base = `${t('worktreeIsolate')}: ${session.worktreeBranch ?? ''}`;
    if (!wtPending) return base;
    if (wtConflict) return `${base} · ${t('worktreeTipConflict')}`;
    const bits: string[] = [];
    if (wtPending.ahead > 0) bits.push(t('worktreeTipAhead', { n: wtPending.ahead }));
    if (wtPending.dirty === true) bits.push(t('worktreeTipDirty'));
    const suffix = bits.join(' · ');
    return suffix ? `${base} · ${suffix}` : base;
  })();
  // 待合流色调：冲突（merging）琥珀 / 有待合流提交或未提交改动金色 / 干净中性灰。
  // 有色调时图标外加圆形底衬（见 index.css .wt-branch-badge），否则只换颜色太弱。
  const wtTone: 'conflict' | 'pending' | null = wtConflict ? 'conflict' : wtHasWork ? 'pending' : null;
  const extraRoots = session.workspaceRoots
    ? session.workspaceRoots.filter((r) => r !== session.cwd).length
    : 0;
  const branchActive = isBranch || depth > 0;

  const rootRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  const discRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);

  const gesture = useRef<{
    x0: number;
    y0: number;
    locked: null | 'h' | 'v';
    baseX: number;
    x: number;
    samples: Sample[];
  }>({ x0: 0, y0: 0, locked: null, baseX: 0, x: 0, samples: [] });

  const deepArmedRef = useRef(false);
  const lastSwipeAt = useRef(0);
  const committingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [deepArmed, setDeepArmed] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [resumingInterrupted, setResumingInterrupted] = useState(false);
  const canInlineResumeInterrupted =
    !!session.interrupted && !busy && !engineStarting && !bgRunning && !raceAwaiting;
  const timers = useRef<number[]>([]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) clearTimeout(t);
      pending.length = 0;
    };
  }, []);

  /** 把位移落到 DOM：卡片平移淡出 + 背景钮随进度生长。 */
  const paint = (x: number, fade = 1, deep = false): void => {
    const track = trackRef.current;
    const hint = hintRef.current;
    const disc = discRef.current;
    const label = labelRef.current;
    if (!track || !hint || !disc || !label) return;

    const p = Math.min(1, Math.max(0, -x / REVEAL_W));
    track.style.transform = `translateX(${x}px)`;
    track.style.opacity = String(fade);

    hint.style.opacity = (p * 0.96).toFixed(3);
    disc.style.opacity = (0.35 + 0.65 * p).toFixed(3);
    disc.style.transform = deep ? 'scale(1.15)' : `scale(${(0.62 + 0.38 * p).toFixed(3)})`;
    label.style.opacity = (p * p).toFixed(3);
    label.textContent = locked ? t('locked') : deep ? t('releaseToArchive') : t('archive');
  };

  /** 全局单卡互斥：其他卡片展开或列表滚动时，当前卡片若处于展开态则自动平滑弹回 */
  useEffect(() => {
    if (!isOpen && !committingRef.current && !collapsed) {
      const root = rootRef.current;
      const track = trackRef.current;
      if (root && track) {
        const m = getComputedStyle(track).transform;
        let curX = 0;
        try {
          curX = m === 'none' ? 0 : new DOMMatrixReadOnly(m).m41;
        } catch {
          curX = 0;
        }
        if (Math.abs(curX) > 1) {
          root.classList.add('swipe-settle');
          paint(0);
          timers.current.push(
            window.setTimeout(() => {
              root.classList.remove('swipe-settle');
              deepArmedRef.current = false;
              setDeepArmed(false);
            }, 340),
          );
        }
      }
    }
  }, [isOpen, collapsed]);

  /** 执行归档离场动画并提交 */
  const executeArchive = (fromDeepSwipe = false): void => {
    if (committingRef.current || collapsed) return;
    committingRef.current = true;
    setActiveSwipeId(null);
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track) return;

    root.classList.add('swipe-settle');
    const w = track.offsetWidth || 280;
    paint(-(w + 36), 0, fromDeepSwipe);
    // 错峰两段式离场：滑出先行，100ms 后行高与外边距合拢并行（220ms），330ms 合拢刚完立即提交数据，杜绝末尾停顿卡顿
    timers.current.push(window.setTimeout(() => setCollapsed(true), 100));
    timers.current.push(window.setTimeout(() => void archiveSession(session.id), 330));
  };

  /** 收拢弹回原位 */
  const closeReveal = (): void => {
    setActiveSwipeId(null);
    const root = rootRef.current;
    if (!root) return;
    root.classList.add('swipe-settle');
    paint(0);
    timers.current.push(
      window.setTimeout(() => {
        root.classList.remove('swipe-settle');
        deepArmedRef.current = false;
        setDeepArmed(false);
      }, 340),
    );
  };

  const onTouchStart = (e: React.TouchEvent): void => {
    if (committingRef.current || collapsed) return;
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track) return;

    let baseX = 0;
    if (root.classList.contains('swipe-settle')) {
      root.classList.remove('swipe-settle');
      const m = getComputedStyle(track).transform;
      try {
        baseX = m === 'none' ? 0 : new DOMMatrixReadOnly(m).m41;
      } catch {
        baseX = 0;
      }
    } else if (isOpen) {
      baseX = -REVEAL_W;
    }

    deepArmedRef.current = false;
    setDeepArmed(false);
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
      // 严格判定：只有横向意图明显大于纵向（1.5倍）才锁定横向手势
      if (Math.abs(dxRaw) >= LOCK_AT && Math.abs(dxRaw) > Math.abs(dyRaw) * 1.5) {
        g.locked = 'h';
        setDragging(true);
        if (!isOpen) setActiveSwipeId(session.id);
      } else {
        g.locked = 'v';
        return;
      }
    }
    if (g.locked !== 'h') return;

    lastSwipeAt.current = Date.now();
    let x = g.baseX + dxRaw;

    // 向右拉（拉过 0）加强阻尼
    if (x > 0) {
      x = 12 * (1 - 1 / (1 + x / 20));
    }
    // busy / 赛马在档 会话阻尼墙
    if (archiveBlocked) {
      const overCap = -x - BUSY_CAP;
      if (overCap > 0) x = -(BUSY_CAP + 10 * (1 - 1 / (1 + overCap / 24)));
    } else if (locked) {
      // 锁定会话最多露到「已锁定」动作区，不允许贯穿归档。
      const overCap = -x - REVEAL_W;
      if (overCap > 0) x = -(REVEAL_W + 10 * (1 - 1 / (1 + overCap / 24)));
    } else if (-x > COMMIT_DEEP) {
      // 贯穿深拉后的轻度弹性阻尼
      const overDeep = -x - COMMIT_DEEP;
      x = -(COMMIT_DEEP + 24 * (1 - 1 / (1 + overDeep / 48)));
    }

    g.x = Math.min(0, x);
    const now = performance.now();
    g.samples.push({ x: g.x, t: now });
    while (g.samples.length > 2 && now - g.samples[0].t > V_WINDOW_MS) g.samples.shift();

    const dist = -g.x;
    const crossedDeep = dist >= COMMIT_DEEP && !archiveBlocked && !locked;
    if (crossedDeep !== deepArmedRef.current) {
      deepArmedRef.current = crossedDeep;
      setDeepArmed(crossedDeep);
      if (crossedDeep) haptics.impact('medium');
    }

    paint(g.x, 1, crossedDeep);
  };

  const onTouchEnd = (): void => {
    const g = gesture.current;
    if (g.locked !== 'h' || committingRef.current || collapsed) return;
    setDragging(false);

    const first = g.samples[0];
    const last = g.samples[g.samples.length - 1];
    const stale = performance.now() - last.t > V_WINDOW_MS;
    const span = last.t - first.t;
    const v = !stale && span > 1 ? (last.x - first.x) / span : 0;
    const dist = -g.x;
    const flickLeft = v < -0.35;
    const flickRight = v > 0.35;

    // 1. Busy / 赛马在档 会话保护
    if (archiveBlocked) {
      closeReveal();
      if (dist >= REVEAL_THRESHOLD)
        showToast(!conversationBusy && raceHint ? t('archiveBlockedRace') : engineStarting ? t('archiveStartingToast') : t('archiveBusyToast'));
      return;
    }

    // 1.5 锁定对话保护：只弹提示，不进入归档。
    if (locked) {
      closeReveal();
      if (dist >= REVEAL_THRESHOLD) showToast(t('archiveLockedToast'));
      return;
    }

    // 2. 贯穿深滑：直接归档
    if (dist >= COMMIT_DEEP) {
      executeArchive(true);
      return;
    }

    // 3. 原先处于展开态
    if (g.baseX < -10) {
      // 向右推或向右轻扫 → 收拢弹回
      if (dist < REVEAL_W - 16 || flickRight) {
        closeReveal();
      } else {
        // 吸附在展开态
        const root = rootRef.current;
        if (root) {
          root.classList.add('swipe-settle');
          paint(-REVEAL_W);
          timers.current.push(window.setTimeout(() => root.classList.remove('swipe-settle'), 340));
        }
      }
      return;
    }

    // 4. 原先处于闭合态
    // 左滑达到展开阈值或向左轻扫 → 吸附在展开态（露出归档按钮）
    if (dist >= REVEAL_THRESHOLD || flickLeft) {
      setActiveSwipeId(session.id);
      const root = rootRef.current;
      if (root) {
        root.classList.add('swipe-settle');
        paint(-REVEAL_W);
        timers.current.push(window.setTimeout(() => root.classList.remove('swipe-settle'), 340));
      }
    } else {
      // 未达阈值 → 弹回闭合态
      closeReveal();
    }
  };

  const onTouchCancel = (): void => {
    const g = gesture.current;
    if (g.locked !== 'h' || committingRef.current || collapsed) return;
    setDragging(false);
    closeReveal();
  };

  return (
    /* 行高合拢壳：grid-template-rows 1fr→0fr，任意内容高度自适应 */
    <div className={`collapsible session-collapsible ${collapsed ? '' : 'open'}`}>
      <div>
        <div
          ref={rootRef}
          className="select-none relative"
          style={{ touchAction: 'pan-y', WebkitTouchCallout: 'none' } as React.CSSProperties}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchCancel}
          onClickCapture={(e) => {
            // 刚完成横向拖动的松手会被浏览器合成 click —— 吞掉防误开会话
            if (Date.now() - lastSwipeAt.current < 320) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <div ref={clipRef} className="relative overflow-hidden rounded-xl">
            {/* 背景动作层：随滑动进度生长的归档按钮 */}
            <div
              ref={hintRef}
              className={`swipe-hint absolute inset-0 flex items-center justify-end pr-[16px] ${isOpen ? 'pointer-events-auto' : 'pointer-events-none'}`}
              style={{
                opacity: 0,
                background: 'linear-gradient(90deg, transparent 20%, color-mix(in srgb, var(--accent) 14%, transparent) 100%)',
              }}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (locked) {
                    closeReveal();
                    showToast(t('archiveLockedToast'));
                    return;
                  }
                  haptics.impact('medium');
                  executeArchive(false);
                }}
                className="flex flex-col items-center gap-[3px] active:scale-95 transition-transform"
                aria-label={locked ? t('lockedSwipe') : t('archive')}
                >
                  <div
                    ref={discRef}
                    className={`swipe-disc flex h-11 w-11 items-center justify-center rounded-full ${deepArmed ? 'disc-deep-armed' : isOpen ? 'disc-open' : ''}`}
                    style={{
                      background: deepArmed ? 'var(--accent)' : isOpen ? 'var(--bg-active)' : 'var(--bg)',
                      border: `1.5px solid ${deepArmed ? 'var(--accent)' : 'var(--line)'}`,
                      opacity: 0,
                      transform: 'scale(0.62)',
                    }}
                  >
                    {locked ? (
                      <Lock size={19} color={deepArmed ? '#fff' : 'var(--accent)'} strokeWidth={2} />
                    ) : (
                      <svg
                        width="19"
                        height="19"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke={deepArmed ? '#fff' : 'var(--accent)'}
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <rect width="20" height="5" x="2" y="3" rx="1" />
                        <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
                        <path d="M10 12h4" />
                      </svg>
                    )}
                </div>
                <div
                  ref={labelRef}
                  className="swipe-label text-[10px] font-medium leading-none"
                  style={{ color: deepArmed ? 'var(--accent)' : 'var(--ink-soft)', opacity: 0 }}
                >
                  {locked ? t('locked') : deepArmed ? t('releaseToArchive') : t('archive')}
                </div>
              </button>
            </div>

            {/* 卡片滑动层：拖拽期直写 transform，松手由 .swipe-settle 接管过渡 */}
            <div ref={trackRef} className="swipe-track relative" style={{ transform: 'translateX(0px)', opacity: 1 }}>
              <button
                onClick={(e) => {
                  if (isOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeReveal();
                    return;
                  }
                  onOpen();
                }}
                className="flex w-full items-center gap-2.5 rounded-sheet border p-3 text-left active:opacity-70"
                style={{
                  borderColor: 'color-mix(in srgb, var(--line) 70%, transparent)',
                  background: 'var(--bg-panel)',
                  boxShadow: dragging ? '0 6px 18px rgba(0,0,0,0.14)' : undefined,
                  transitionProperty: 'box-shadow',
                  transitionDuration: '200ms',
                }}
              >
                {/* 引擎图标圆片：执行态外圈星芒公转轨道绕转。
                    后台任务挂起（bgRunning）与前台在跑共用同一个左侧动效位 ——
                    标题行不再另挂 spinner（那会把标题右推、破坏标题列左对齐），
                    与前台的区分交给「正在做什么」行是否流光（conversationBusy）。 */}
                <span
                  className={`relative flex ${branchActive ? 'h-8 w-8' : 'h-10 w-10'} shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                    busy || bgRunning ? 'ring-1.5 ring-accent/35 shadow-sm' : ''
                  }`}
                  style={{ background: 'var(--bg-hover)' }}
                  aria-hidden
                >
                  <EngineIcon engine={session.engine} size={branchActive ? 14 : 17} />
                  {(busy || bgRunning) && (
                    <AgentOrbitRing
                      size={48}
                      radius={21.5}
                      starSizes={[4.2, 3.2, 2.6]}
                      strokeWidth={0.8}
                      dashArray="2 3"
                      className={branchActive ? 'scale-[0.82]' : ''}
                    />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5">
                    {/* 引擎启动态（starting）不在手机列表出指示图标：移动端没人关注引擎握手
                        进度（用户决策）。归档拦截仍由 archiveBlocked / archiveStartingToast 承担。 */}
                    {/* 后台任务挂起不再在标题行挂 BrandSpinner（会顶开标题列）——
                        统一由左侧引擎圆片的星轨环表达（见上方圆片注释）。 */}
                    <StatusBadge
                      status={raceAwaiting ? 'awaiting' : session.status}
                      interrupted={!!session.interrupted}
                    />
                    <span className="min-w-0 flex-1 truncate text-[14px] font-medium" style={{ color: 'var(--ink)' }}>
                      {session.title}
                    </span>
                    {/* 父会话具有子分支时的折叠/展开指示钮 */}
                    {hasChildren && childrenCount > 0 && (
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(e) => {
                          e.stopPropagation();
                          haptics.impact('light');
                          onToggleChildren?.();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.stopPropagation();
                            haptics.impact('light');
                            onToggleChildren?.();
                          }
                        }}
                        className={`inline-flex shrink-0 items-center gap-0.5 self-center rounded-full px-1.5 py-0.5 text-[9.5px] leading-none font-mono cursor-pointer select-none transition-all duration-150 active:scale-95 ${
                          childrenCollapsed ? 'font-medium' : ''
                        }`}
                        style={
                          childrenCollapsed
                            ? {
                                background: 'var(--accent-soft)',
                                color: 'var(--accent)',
                                boxShadow: '0 0 0 1px color-mix(in srgb, var(--accent) 30%, transparent)',
                              }
                            : {
                                background: 'var(--bg-hover)',
                                color: 'var(--ink-faint)',
                              }
                        }
                        title={childrenCollapsed ? t('expandBranches') : t('collapseBranches')}
                        aria-label={childrenCollapsed ? t('expandBranches') : t('collapseBranches')}
                      >
                        <span className="text-[10px]">⑂</span>
                        <span>{childrenCount}</span>
                        <span
                          className="transition-transform duration-200"
                          style={{ transform: childrenCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
                        >
                          <Ic name="chevR" size={9} />
                        </span>
                      </span>
                    )}
                    {session.pinned && <Pin size={11} className="shrink-0 self-center text-ink-faint" />}
                    {locked && <Lock size={11} className="shrink-0 self-center text-ink-faint" />}
                    {/* 隔离 worktree 徽标（列表卡只读图标）：有待合流时不止换色 —— 冲突
                        琥珀 / 待合流提交或未提交改动金色，均加圆形无界底衬（无边框）让 11px
                        小图标一眼可辨；干净态无底衬保持中性灰。状态进 aria-label；合流
                        入口在会话页（顶栏徽标 / 输入框上方行条）。 */}
                    {session.worktreeBranch && (
                      <span
                        className={`flex shrink-0 items-center justify-center self-center ${
                          wtTone ? `wt-branch-badge h-[15px] w-[15px] ${wtTone === 'conflict' ? 'wt-branch-badge--conflict' : 'wt-branch-badge--pending'}` : ''
                        }`}
                      >
                        <GitBranch
                          size={11}
                          className={`shrink-0 ${wtTone ? '' : 'text-ink-faint'}`}
                          aria-label={wtAria}
                          role="img"
                        />
                      </span>
                    )}
                    {showUnread && <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full" style={{ background: 'var(--accent)' }} />}
                    {hasRace && (
                      <span
                        className="shrink-0 self-center text-[12px]"
                        style={{ color: raceActive ? 'var(--accent)' : 'var(--ink-faint)' }}
                        title={t('raceBadge')}
                      >
                        🏇
                      </span>
                    )}
                    {canInlineResumeInterrupted && (
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (resumingInterrupted) return;
                          haptics.impact('light');
                          setResumingInterrupted(true);
                          void resumeInterruptedSession(session.id)
                            .then((outcome) => {
                              if (outcome === 'resumed') {
                                haptics.notification('success');
                                showToast(t('interruptedResumeStarted'));
                              } else if (outcome === 'busy') {
                                showToast(t('interruptedBusy'));
                              } else {
                                haptics.notification('error');
                                showToast(t('interruptedResumeFailed'));
                              }
                            })
                            .finally(() => setResumingInterrupted(false));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            (e.currentTarget as HTMLSpanElement).click();
                          }
                        }}
                        aria-label={t('interruptedResumeTask')}
                        title={t('interruptedResumeTask')}
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center self-center rounded-full cursor-pointer select-none transition active:scale-90"
                        style={{
                          background: 'color-mix(in srgb, var(--warn) 18%, transparent)',
                          color: 'var(--warn)',
                          border: '1px solid color-mix(in srgb, var(--warn) 34%, transparent)',
                        }}
                      >
                        {resumingInterrupted ? <BrandSpinner size={10} color="var(--warn)" /> : <Play size={9} fill="currentColor" />}
                      </span>
                    )}
                    {hideFolder && (
                      <span className="shrink-0 self-center text-[11px] text-ink-faint tabular-nums ml-1 font-normal">
                        {relative(session.updatedAt)}
                      </span>
                    )}
                  </span>
                  {/* 元信息行（items-baseline + 非文本项 self-center）：仅在未隐藏目录时呈现（如置顶组脱离原位置时或平铺视图）。 */}
                  {!hideFolder && (
                  <span className="mt-1 flex items-baseline gap-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    <span className="flex min-w-0 flex-1 items-baseline gap-1">
                      {session.chatMode === 'work' ? (
                        <>
                          <span className="flex shrink-0 self-center">
                            <Ic name="folder" size={12} />
                          </span>
                          {/* worktree 会话显示源项目名（检出目录名是实现细节，分支身份由右上角徽标承担） */}
                          <span className="min-w-0 truncate font-mono text-[10.5px]">{baseName(session.worktreeSource ?? session.cwd)}</span>
                          {extraRoots > 0 && (
                            <span className="shrink-0 self-center rounded-full px-1.5 text-[9px] leading-[15px]" style={{ background: 'var(--bg-hover)' }}>
                              +{extraRoots}
                            </span>
                          )}
                        </>
                      ) : (
                        <>
                          <span className="flex shrink-0 self-center">
                            <MessageSquare size={11} />
                          </span>
                          <span className="min-w-0 truncate text-[10.5px]">chat</span>
                        </>
                      )}
                    </span>
                    <span className="shrink-0">{relative(session.updatedAt)}</span>
                  </span>
                  )}
                  {/* 「正在做什么」一行（总控台同款语义）：执行中走双层流光
                      （activity-text，正文实色保 LCD 清晰）；等待操作琥珀、
                      出错红墨、被打断/完成弱墨。赛马衍生的 busy 只驱动轨道环，
                      不让宿主的陈旧活动行流光（conversationBusy 才是真实回合）。
                      前缀 emoji 独立渲染，避免 background-clip:text 遮罩将彩色 emoji 整体闪黑。 */}
                  {digest?.activity && (() => {
                    const { emoji, text: rawActText } = splitPrefixEmoji(digest.activity);
                    const actText = cleanActivityText(rawActText);
                    if (!actText) return null;
                    const isStreaming = conversationBusy && session.status !== 'awaiting';
                    return (
                      <span className="mt-1 flex min-w-0 items-center text-[11.5px]">
                        {emoji && <span className="mr-1 shrink-0 select-none">{emoji}</span>}
                        <span
                          className={`min-w-0 truncate ${isStreaming ? 'activity-text' : ''}`}
                          data-text={actText}
                          style={
                            isStreaming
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
                          {actText}
                        </span>
                      </span>
                    );
                  })()}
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
  const isZh = useI18nStore.getState().locale === 'zh';
  if (diff < 60_000) return isZh ? '刚刚' : 'Just now';
  if (diff < 3_600_000) {
    const m = Math.floor(diff / 60_000);
    return isZh ? `${m} 分钟前` : `${m}m ago`;
  }
  if (diff < 86_400_000) {
    const h = Math.floor(diff / 3_600_000);
    return isZh ? `${h} 小时前` : `${h}h ago`;
  }
  const d = Math.floor(diff / 86_400_000);
  return isZh ? `${d} 天前` : `${d}d ago`;
}
