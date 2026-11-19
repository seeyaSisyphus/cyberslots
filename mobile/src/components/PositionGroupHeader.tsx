/**
 * PositionGroupHeader — 移动端位置分组组头组件（从 HomePage.tsx 抽取的叶子模块，契约 448 / 452）。
 *
 * 核心设计契约：
 *  - 契约 332：双向滑动动作族（右滑 ✦ 新建 / 左滑 ⚙ 工作区设置，阻尼与深滑贯穿）；
 *  - 契约 262：折叠态在跑天体星轨（PlanetOrbit）与多目录微标（×N）；
 *  - 契约 269：左滑手势拖拽反馈与状态同源铁律；
 *  - 折叠态状态指示微点（待审批/报错/打断 > 未读金点）与轻量化数字（去嵌套深灰药丸底）。
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquare, Settings2 } from 'lucide-react';

import type { SessionSummary } from '../rpc/protocol';
import type { ProjectGroup } from '../pages/projectGroups';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { starPath } from '@shared/starGlyphs';
import { mobileRaceHintForSession } from './RaceStatusPill';
import { PlanetOrbit } from './PlanetOrbit';
import { Ic } from './TurnParts';

/**
 * 组头动作区宽度（px）—— 两个方向各管一件事，互不争位：
 *  - **右滑**（x > 0）露左侧「✦ 新建对话」：28px 圆钮 + 8px 距 + 文本标签 + 左侧留白；
 *  - **左滑**（x < 0）露右侧「⚙ 工作区设置」（仅工作区组）：同上，靠右排布。
 *  右侧既有「设置」是低频次级操作，主操作「新建」走右滑 —— 不与会话卡左滑归档抢同一方向心智。
 */
export const WS_REVEAL_W_NEW = 104;
export const WS_REVEAL_W = 104;
/** 判定进入停留展开态的最小滑动距离（px，两个方向同阈值）。 */
export const WS_REVEAL_THRESHOLD = 32;
/** 贯穿深滑阈值（px）：**两侧共用**的蓄意长距离深拉阈值 —— 右滑贯穿弹出**主操作**
 *  （在该 cwd 下新建对话），左滑贯穿弹出**工作区设置框**（与会话卡左滑归档同侧同源）。 */
export const WS_COMMIT_DEEP = 140;
/** 方向锁死前的死区（px）。 */
export const WS_LOCK_AT = 8;
/** 左边缘豁免区（px）：起手落在系统返回手势热区时不进入横滑，交给系统处理。 */
export const WS_EDGE_GUARD = 20;

/** 组头「在此新建对话」目标：项目组下发 cwd，工作区组下发 workspaceId（主目录仅用于展示），
 *  聊天组无目录 —— 不向 session.create 下发任何目标（普通聊天，与会话页 FAB 的 Chat 卡同源）；
 *  三档都带 `name`：面板标题统一「在「<组名>」中新建对话」（聊天组即「在「聊天」中新建对话」）。 */
export type GroupNewChatTarget =
  | { kind: 'project'; cwd: string; name: string }
  | { kind: 'chat'; name: string }
  | {
      kind: 'workspace';
      workspaceId: string;
      name: string;
      firstFolder?: string;
      folderCount: number;
      folders?: string[];
    };

/** 品牌星芒（与首页 FAB 新建钮同源）：组头露出层主操作圆钮与预置面板主按钮共用。 */
export function StarGlyph({ size = 13 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <g transform="translate(12 12)">
        <path d={starPath(size * 0.39)} fill="currentColor" />
      </g>
    </svg>
  );
}

export interface PositionGroupHeaderProps {
  group: ProjectGroup<SessionSummary>;
  collapsed: boolean;
  onToggle: () => void;
  /** 工作区设置框（仅工作区组）：**左滑**露出的 ⚙ 圆钮与深滑贯穿共用同一出口。 */
  onOpenSettings?: () => void;
  /** 在该组 cwd 下新建对话：**右滑**露出的 ✦ 圆钮与深滑贯穿共用同一出口。 */
  onNewChat?: () => void;
  /** 展开停留态（全局单行互斥，由父级 activeSwipeId 持有）。 */
  swipeOpen?: boolean;
  onSwipeOpenChange?: (open: boolean) => void;
  /** 后台任务仍存活/待接续的会话集（折叠态星轨与行图标同口径）。 */
  bgRunning?: ReadonlySet<string>;
}

export function PositionGroupHeader({
  group,
  collapsed,
  onToggle,
  onOpenSettings,
  onNewChat,
  swipeOpen,
  onSwipeOpenChange,
  bgRunning,
}: PositionGroupHeaderProps): JSX.Element {
  const t = useT();
  const isWorkspace = group.kind === 'workspace';
  const canSettings = isWorkspace && !!onOpenSettings;
  const swipable = !!onNewChat || canSettings;
  /** 左滑露出宽度（仅工作区组用）：⚙ 设置圆钮 + 标签 + 右侧留白。 */
  const revealLeftW = WS_REVEAL_W;
  /** 右滑露出宽度（新建主操作）：✦ 圆钮 + 标签 + 左侧留白。 */
  const revealRightW = WS_REVEAL_W_NEW;
  const folderCount =
    group.folderCount ||
    (isWorkspace
      ? new Set(group.sessions.flatMap((s) => s.workspaceRoots ?? (s.cwd ? [s.cwd] : []))).size
      : 0);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const races = useMemo(() => Object.values(raceViewModels ?? {}), [raceViewModels]);

  const locallyRead = useRemoteStore((s) => s.locallyRead);

  // 折叠态右侧数字旁的状态指示微点（待审批/报错/打断 > 未读金点）
  const statusSignal = useMemo(() => {
    if (!collapsed) return null;
    let hasAttention = false;
    let hasUnread = false;
    for (const s of group.sessions) {
      if (s.status === 'awaiting' || s.status === 'error' || s.interrupted || (races && mobileRaceHintForSession(races, s.id) === 'awaiting')) {
        hasAttention = true;
        break;
      }
      if (s.unread && s.updatedAt > (locallyRead[s.id] ?? 0)) {
        hasUnread = true;
      }
    }
    if (hasAttention) return 'attention';
    if (hasUnread) return 'unread';
    return null;
  }, [collapsed, group.sessions, races, locallyRead]);

  // 折叠态且组内存在在跑会话（running / 投递在途 dispatching / 后台任务仍存活待接续 /
  // 赛马在跑）时激活左侧图标天体星轨 —— 与行图标（StatusBadge/轨道环）同口径。
  const isRunning = useMemo(() => {
    return group.sessions.some((s) => {
      if (s.status === 'running' || Boolean(dispatching[s.id])) return true;
      if (bgRunning?.has(s.id)) return true;
      if (races && mobileRaceHintForSession(races, s.id) === 'running') return true;
      return false;
    });
  }, [group.sessions, dispatching, races, bgRunning]);
  const orbitActive = collapsed && isRunning;

  const trackRef = useRef<HTMLDivElement>(null);
  /** 右滑露出层（✦ 新建对话）：项目组与工作区组都有。 */
  const hintNewRef = useRef<HTMLDivElement>(null);
  const discRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  /** 左滑露出层（⚙ 工作区设置，仅工作区组）。 */
  const hintSettingsRef = useRef<HTMLDivElement>(null);
  const settingsDiscRef = useRef<HTMLDivElement>(null);
  const settingsLabelRef = useRef<HTMLSpanElement>(null);
  const gesture = useRef<{
    x0: number;
    y0: number;
    locked: 'h' | 'v' | null;
    baseX: number;
    x: number;
    /** 本次拖动的方向意图：+1 右滑（新建）/ -1 左滑（设置）。方向锁时按 dx 符号定。 */
    dir: 1 | -1;
    samples: Array<{ x: number; t: number }>;
  }>({
    x0: 0,
    y0: 0,
    locked: null,
    baseX: 0,
    x: 0,
    dir: 1,
    samples: [],
  });
  const lastSwipeAt = useRef(0);
  const timers = useRef<number[]>([]);
  /** 手指正按在本行横向拖动中（lock 到 touchend 之间）。互斥 effect 据此区分
   *  「用户放弃」与「被列表滚动清位」，后者绝不弹回（会把行从手指下抽走）。 */
  const draggingRef = useRef(false);
  /** 贯穿蓄势态归侧：1 = 右滑深拉（✦ 新建）/ -1 = 左滑深拉（⚙ 设置）/ 0 = 未贯穿。
   *  必须带方向 —— 单布尔会让左滑深拉时把另一侧不可见的 ✦ 圆钮也点亮
   *  （与 `revealedDir` 同一套按侧门控原则）。 */
  const [deepDir, setDeepDir] = useState<0 | 1 | -1>(0);
  const deepArmed = deepDir === 1;
  const settingsDeepArmed = deepDir === -1;
  /** 当前停留展开的是哪一侧：1 = 右滑露出的「新建」、-1 = 左滑露出的「设置」、0 = 闭合。
   *  可点性与 aria-hidden 必须按侧精确门控 —— 单靠 swipeOpen 会让另一侧不可见的
   *  按钮同时变成可点 + 可被读屏念到。 */
  const [revealedDir, setRevealedDir] = useState<0 | 1 | -1>(0);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const id of pending) clearTimeout(id);
      pending.length = 0;
    };
  }, []);

  /** 直写 transform（拖拽期无 transition，松手时显式加过渡）。
   *
   *  **两个露出层的透明度必须在这里按拖拽进度驱动**（与会话卡 paint 同款）：
   *  若只由「松手后」的 swipeOpen 置 0/1，手指拖动全程两层恒为 opacity:0 ——
   *  用户拖到一半「什么都看不见」，没够到阈值就完全无感（契约 269 ①）。
   *  右滑显 ✦ 新建、左滑显 ⚙ 设置：两侧各自按位移进度渐显，互不串味。 */
  const paint = (x: number, fade: number, deep: boolean): void => {
    const track = trackRef.current;
    if (track) {
      track.style.transform = `translateX(${x}px)`;
      track.style.opacity = String(fade);
    }
    // 贯穿态按**当前位移方向**归侧：右滑深拉只点亮 ✦ 新建，左滑深拉只点亮 ⚙ 设置。
    const deepR = deep && x > 0;
    const deepL = deep && x < 0;
    // 右滑侧（x > 0）：✦ 新建对话（主操作）
    const pR = Math.min(1, Math.max(0, x) / revealRightW);
    if (hintNewRef.current) hintNewRef.current.style.opacity = (pR * 0.96).toFixed(3);
    if (discRef.current) {
      discRef.current.style.opacity = (0.35 + 0.65 * pR).toFixed(3);
      discRef.current.style.transform = deepR ? 'scale(1.08)' : `scale(${(0.7 + 0.3 * pR).toFixed(3)})`;
    }
    if (labelRef.current) {
      labelRef.current.style.opacity = (pR * pR).toFixed(3);
      labelRef.current.textContent = deepR ? t('releaseToNewChat') : t('newChat');
    }
    // 左滑侧（x < 0）：⚙ 工作区设置（仅工作区组有该层）
    const pL = Math.min(1, Math.max(0, -x) / revealLeftW);
    if (hintSettingsRef.current) hintSettingsRef.current.style.opacity = (pL * 0.96).toFixed(3);
    if (settingsDiscRef.current) {
      settingsDiscRef.current.style.opacity = (0.35 + 0.65 * pL).toFixed(3);
      settingsDiscRef.current.style.transform = deepL ? 'scale(1.08)' : `scale(${(0.7 + 0.3 * pL).toFixed(3)})`;
    }
    if (settingsLabelRef.current) {
      settingsLabelRef.current.style.opacity = (pL * pL).toFixed(3);
      settingsLabelRef.current.textContent = deepL ? t('wsReleaseToSettings') : t('workspaceSettings');
    }
  };
  /** 读出 track 当前**真实**位移：手势基准与自愈弹回都以此为准，绝不信 React 状态。
   *  DOMMatrixReadOnly 缺失的环境（老 WebView / jsdom）退回文本解析 —— 少了这条兜底，
   *  这些环境里位移恒读成 0，自愈与基准重读会双双静默失效（即回归测试覆盖不到真路径）。 */
  const readTrackX = (): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const m = getComputedStyle(track).transform;
    if (!m || m === 'none') return 0;
    try {
      return new DOMMatrixReadOnly(m).m41;
    } catch {
      /* 落到下方文本解析 */
    }
    const mat = /matrix\(([^)]+)\)/.exec(m);
    if (mat) {
      const parts = mat[1]!.split(',').map((s) => Number(s.trim()));
      return parts.length >= 6 && Number.isFinite(parts[4]!) ? parts[4]! : 0;
    }
    const tx = /translateX\((-?[\d.]+)px\)/.exec(m);
    return tx ? Number(tx[1]) : 0;
  };
  const settle = (x: number, deep: boolean): void => {
    const track = trackRef.current;
    if (track) {
      track.style.transition = 'transform 280ms cubic-bezier(0.32, 0.72, 0, 1), opacity 240ms ease-out';
      timers.current.push(
        window.setTimeout(() => {
          if (trackRef.current) trackRef.current.style.transition = '';
        }, 340),
      );
    }
    setRevealedDir(x > 1 ? 1 : x < -1 ? -1 : 0);
    paint(x, 1, deep);
  };
  const closeReveal = (): void => {
    setDeepDir(0);
    settle(0, false);
    onSwipeOpenChange?.(false);
  };

  /**
   * 互斥 + 自愈：别的行展开时本行弹回（与会话卡同款全局单卡协调）。
   *
   * **判据必须以 track 真实位移为准，绝不能用 gesture.current.locked**：
   * locked 在 touchend 后不复位（只在下次 touchstart 重置），残留时会让
   * 「滑开本行 → 再滑另一行」的本行整段跳过弹回 ⇒ 永久停在展开位移上而露出层
   * 不可见不可点（界面「歪着却什么都没有、还点不动」）。
   * 唯一不能弹回的窗口 = 手指正按在本行横向拖动（draggingRef）。
   */
  useEffect(() => {
    if (swipeOpen || draggingRef.current) return;
    if (Math.abs(readTrackX()) > 1) settle(0, false);
  }, [swipeOpen]);

  const onTouchStart = (e: React.TouchEvent): void => {
    draggingRef.current = false;
    const t0 = e.touches[0];
    if (!swipable) return;
    if (!t0) return;
    // 左边缘豁免：起手落在系统返回手势热区时直接让位（本行只做右滑新建 + 左滑设置，
    // 最左 20px 内的一律不进入横滑，交给系统返回）。
    if (t0.clientX < WS_EDGE_GUARD) {
      gesture.current = { x0: t0.clientX, y0: t0.clientY, locked: 'v', baseX: 0, x: 0, dir: 1, samples: [] };
      return;
    }
    // 基准恒取 track **真实**位移，而不是「swipeOpen 为真就当已展开」的推断。
    const baseX = readTrackX();
    gesture.current = {
      x0: t0.clientX,
      y0: t0.clientY,
      locked: null,
      baseX,
      x: baseX,
      dir: 1,
      samples: [{ x: baseX, t: performance.now() }],
    };
  };
  const onTouchMove = (e: React.TouchEvent): void => {
    if (!swipable) return;
    const g = gesture.current;
    if (!g.samples.length) return;
    const t0 = e.touches[0];
    if (!t0) return;
    const dxRaw = t0.clientX - g.x0;
    const dyRaw = t0.clientY - g.y0;
    if (g.locked === null) {
      if (Math.abs(dxRaw) < WS_LOCK_AT && Math.abs(dyRaw) < WS_LOCK_AT) return;
      // 方向锁：横向且明显压过纵向才接管（否则让给列表纵向滚动）。
      if (Math.abs(dxRaw) >= WS_LOCK_AT && Math.abs(dxRaw) > Math.abs(dyRaw) * 1.5) {
        // 意图分侧：右滑 = 新建（左侧露出）；左滑 = 工作区设置（右侧露出）。
        // 项目组只有「新建」，左滑不接管（让位系统返回手势与列表滚动）。
        const wantNew = dxRaw > 0;
        if (!wantNew && !canSettings) {
          g.locked = 'v';
          return;
        }
        g.dir = wantNew ? 1 : -1;
        g.locked = 'h';
        // **基准在此刻重读 DOM**，不沿用 touchstart 快照：起手到锁定之间若发生滚动清位
        // （列表惯性滑动），互斥 effect 会把本行弹回 0，沿用旧快照就会从错误基准起算。
        g.baseX = readTrackX();
        g.x = g.baseX;
        g.samples = [{ x: g.baseX, t: performance.now() }];
        // 拖拽期必须零 transition（否则手指位移被 280ms 缓动吃掉，行跟不上手指）。
        if (trackRef.current) trackRef.current.style.transition = '';
      } else {
        g.locked = 'v';
        return;
      }
    }
    if (g.locked !== 'h') return;
    draggingRef.current = true;
    lastSwipeAt.current = Date.now();
    let x = g.baseX + dxRaw;
    // 阻尼基准必须是**深滑阈值**而不是露出宽度：露出宽度（104）小于深滑阈值（140），
    // 若从 104 就阻尼，位移会被钳在 ~128px 永远够不到 140 ⇒ 深滑贯穿永远触发不了。
    // **两侧同规矩**：左右滑都在 104 → 140 之间自由拉伸（深滑蓄势区），越过 140 后才强阻尼。
    if (g.dir > 0) {
      // 右滑（新建）：104 → 140 之间自由拉伸（深滑蓄势区），越过 140 后强阻尼
      if (x > WS_COMMIT_DEEP) {
        const over = x - WS_COMMIT_DEEP;
        x = WS_COMMIT_DEEP + 24 * (1 - 1 / (1 + over / 48));
      }
      // 反向（左）强阻尼：本次是右滑意图，反向只给微弱粘手感
      if (x < 0) x = -12 * (1 - 1 / (1 + -x / 20));
    } else {
      // 左滑（设置）：同样从深滑阈值起才阻尼 —— 从露出宽度起阻尼会把位移钳在
      // ~128px，深滑贯穿（≥140px）永远够不到，设置框就只剩「点钮」一条路。
      if (x < -WS_COMMIT_DEEP) {
        const over = -x - WS_COMMIT_DEEP;
        x = -(WS_COMMIT_DEEP + 24 * (1 - 1 / (1 + over / 48)));
      }
      // 反向（右）强阻尼
      if (x > 0) x = 12 * (1 - 1 / (1 + x / 20));
    }
    g.x = x;
    const now = performance.now();
    g.samples.push({ x: g.x, t: now });
    while (g.samples.length > 2 && now - g.samples[0]!.t > 140) g.samples.shift();
    // 贯穿态按侧判定：右滑看 +x、左滑看 -x，同一阈值两个方向各管一件事。
    const deep = g.dir > 0 ? x >= WS_COMMIT_DEEP : -x >= WS_COMMIT_DEEP;
    const nextDeepDir: 0 | 1 | -1 = deep ? (g.dir > 0 ? 1 : -1) : 0;
    if (nextDeepDir !== deepDir) {
      setDeepDir(nextDeepDir);
      if (deep) haptics.impact('medium');
    }
    paint(g.x, 1, deep);
  };
  const onTouchEnd = (): void => {
    draggingRef.current = false;
    if (!swipable) return;
    const g = gesture.current;
    if (g.locked !== 'h') return;
    const first = g.samples[0];
    const last = g.samples[g.samples.length - 1];
    const stale = !last || performance.now() - last.t > 140;
    const span = first && last ? last.t - first.t : 0;
    const v = !stale && span > 1 ? (last!.x - first!.x) / span : 0;
    const flickRight = v > 0.35;
    const flickLeft = v < -0.35;

    // 1. 深滑贯穿：**两侧各有出口**，同一阈值（WS_COMMIT_DEEP）各管一件事 ——
    //    右滑贯穿 = 主操作（在该组 cwd 下新建对话）；左滑贯穿 = 工作区设置框
    //    （与会话卡左滑归档同侧同源，恢复 7669bd3a 之前的既有心智）。
    if (g.dir > 0 && g.x >= WS_COMMIT_DEEP) {
      setDeepDir(0);
      haptics.impact('medium');
      closeReveal();
      onNewChat?.();
      return;
    }
    if (g.dir < 0 && -g.x >= WS_COMMIT_DEEP) {
      setDeepDir(0);
      haptics.impact('medium');
      closeReveal();
      onOpenSettings?.();
      return;
    }
    // 2. 原本处于展开态（baseX 非 0）时：按同侧收放判定
    if (Math.abs(g.baseX) > 10) {
      const sameSide = g.dir > 0 ? g.baseX > 0 : g.baseX < 0;
      const reach = g.dir > 0 ? g.x : -g.x;
      const target = g.dir > 0 ? revealRightW : revealLeftW;
      const reverseFlick = g.dir > 0 ? flickLeft : flickRight;
      if (!sameSide || reach < target - 16 || reverseFlick) {
        closeReveal();
      } else {
        // 停在展开态：**必须把 swipeOpen 显式置真**（露出层可点性由它驱动，
        // 而「原本已展开」不等于「状态仍为真」——拖动期间列表滚动会清掉 activeSwipeId）。
        onSwipeOpenChange?.(true);
        settle(g.dir > 0 ? revealRightW : -revealLeftW, false);
      }
      return;
    }
    // 3. 原本关闭态：向右滑动达阈值或向右快划 → 展开新建；向左达阈值 → 展开设置
    const reach = g.dir > 0 ? g.x : -g.x;
    const target = g.dir > 0 ? revealRightW : revealLeftW;
    const flick = g.dir > 0 ? flickRight : flickLeft;
    if (reach >= WS_REVEAL_THRESHOLD || flick) {
      onSwipeOpenChange?.(true);
      settle(g.dir > 0 ? target : -target, false);
    } else {
      closeReveal();
    }
  };

  const onTouchCancel = (): void => {
    draggingRef.current = false;
    if (swipable) closeReveal();
  };

  return (
    <div
      className="relative select-none overflow-hidden rounded-sheet"
      style={{ touchAction: 'pan-y', WebkitTouchCallout: 'none' } as React.CSSProperties}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      {/* 左侧背景动作区（**右滑**露出）：✦ 新建对话（主操作，项目组与工作区组都有）。
          透明度由 paint() 按拖拽进度驱动，这里只给初值 0。 */}
      {onNewChat && (
        <div
          ref={hintNewRef}
          className={`swipe-hint absolute inset-0 flex items-center justify-start pl-2.5 ${swipeOpen && revealedDir === 1 ? 'pointer-events-auto' : 'pointer-events-none'}`}
          style={{
            opacity: 0,
            background: 'linear-gradient(270deg, transparent 20%, color-mix(in srgb, var(--accent) 14%, transparent) 100%)',
          }}
          aria-hidden={swipeOpen && revealedDir === 1 ? undefined : true}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              closeReveal();
              onNewChat();
            }}
            className="flex shrink-0 items-center gap-2 transition-transform active:scale-95"
            aria-label={t('newChat')}
            tabIndex={swipeOpen && revealedDir === 1 ? 0 : -1}
          >
            <div
              ref={discRef}
              className={`swipe-disc flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${deepArmed ? 'disc-deep-armed' : swipeOpen ? 'disc-open' : ''}`}
              style={{
                background: deepArmed ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 14%, transparent)',
                border: `1.5px solid ${deepArmed ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 40%, transparent)'}`,
                color: deepArmed ? '#fff' : 'var(--accent)',
              }}
            >
              <StarGlyph />
            </div>
            <span
              ref={labelRef}
              className="swipe-label shrink-0 whitespace-nowrap text-[10.5px] font-medium leading-none"
              style={{ color: 'var(--ink-soft)', opacity: 0 }}
            >
              {t('newChat')}
            </span>
          </button>
        </div>
      )}

      {/* 右侧背景动作区（**左滑**露出）：⚙ 工作区设置（仅工作区组，低频次级操作）。
          与会话卡左滑归档同侧同源，右侧留给设置不打扰主操作。 */}
      {canSettings && (
        <div
          ref={hintSettingsRef}
          className={`swipe-hint absolute inset-0 flex items-center justify-end pr-2.5 ${swipeOpen && revealedDir === -1 ? 'pointer-events-auto' : 'pointer-events-none'}`}
          style={{
            opacity: 0,
            background: 'linear-gradient(90deg, transparent 20%, color-mix(in srgb, var(--accent) 14%, transparent) 100%)',
          }}
          aria-hidden={swipeOpen && revealedDir === -1 ? undefined : true}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              closeReveal();
              onOpenSettings?.();
            }}
            className="flex shrink-0 items-center gap-2 transition-transform active:scale-95"
            aria-label={t('workspaceSettings')}
            tabIndex={swipeOpen && revealedDir === -1 ? 0 : -1}
          >
            <span
              ref={settingsLabelRef}
              className="swipe-label shrink-0 whitespace-nowrap text-[10.5px] font-medium leading-none"
              style={{ color: 'var(--ink-soft)', opacity: 0 }}
            >
              {t('workspaceSettings')}
            </span>
            <div
              ref={settingsDiscRef}
              className={`swipe-disc flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${settingsDeepArmed ? 'disc-deep-armed' : swipeOpen ? 'disc-open' : ''}`}
              style={{
                background: settingsDeepArmed ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 14%, transparent)',
                border: `1.5px solid ${settingsDeepArmed ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 40%, transparent)'}`,
                color: settingsDeepArmed ? '#fff' : 'var(--accent)',
              }}
            >
              <Settings2 size={14} />
            </div>
          </button>
        </div>
      )}

      {/* 卡片正面：整行点击折叠/展开；「N 目录」胶囊独立热区（点开成员清单） */}
      <div
        ref={trackRef}
        className="swipe-track relative"
        style={{ transform: 'translateX(0px)', opacity: 1 }}
        onClickCapture={(e) => {
          // 刚完成横向拖动的松手会被浏览器合成 click —— 吞掉，防误触折叠
          if (Date.now() - lastSwipeAt.current < 320) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          if (swipeOpen) {
            e.preventDefault();
            e.stopPropagation();
            closeReveal();
          }
        }}
      >
        <button
          type="button"
          onClick={onToggle}
          title={group.label}
          className="flex w-full items-center gap-2 rounded-sheet px-2.5 py-2 text-left transition active:bg-bg-active/40"
          style={{ background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)', color: 'var(--ink-soft)' }}
          aria-label={collapsed ? t('expand') : t('collapse')}
        >
          <span
            className="relative flex h-5 w-5 shrink-0 items-center justify-center self-center"
            style={{
              color: orbitActive ? 'var(--accent)' : 'inherit',
            }}
          >
            {isWorkspace ? (
              <Ic name="layers" size={14} />
            ) : group.kind === 'project' ? (
              collapsed ? (
                <Ic name="folder" size={14} />
              ) : (
                <Ic name="folderOpen" size={14} />
              )
            ) : (
              <MessageSquare size={14} />
            )}
            {orbitActive && (
              <PlanetOrbit
                targetSize={14}
                orbitRadius={10.5}
                starSizes={[2.2, 1.7, 1.4]}
              />
            )}
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
              {group.label}
            </span>
            {isWorkspace && folderCount > 1 && (
              /* 「×N」是**纯展示**信息微标（N 个目录）——不绑任何点击/键盘动作，
                 点击落点归整行折叠热区。此前它可点弹目录浮层，但紧邻组名、
                 与折叠热区重叠，实测极易误触（用户反馈「太容易误触了」）。
                 目录清单改由左滑露出的 ⚙ / 深滑贯穿进入的设置窗承载。 */
              <span
                className="shrink-0 text-[10.5px] font-normal tabular-nums"
                style={{ color: 'var(--ink-faint)' }}
                title={t('workspaceFolderCount', { n: folderCount })}
              >
                ×{folderCount}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {statusSignal === 'attention' && (
              <span className="h-1.5 w-1.5 rounded-full bg-warn animate-pulse" />
            )}
            {statusSignal === 'unread' && (
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
            )}
            <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
              {group.sessions.length}
            </span>
          </div>
          <span className="shrink-0 transition-transform duration-200" style={{ transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}>
            <Ic name="chevR" size={13} />
          </span>
        </button>
      </div>
    </div>
  );
}
