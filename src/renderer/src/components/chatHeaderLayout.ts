/**
 * chatHeaderLayout — 会话顶栏的纯函数布局求解器 + Heartbeat 状态机。
 *
 * 拆成独立模块的目的（与 UI 组件分离）：
 * - 窄列档位与迟滞（hysteresis）是可单测的纯决策，不依赖 DOM / ResizeObserver；
 * - Heartbeat 的 12s / 45s 静默阈值与状态映射只在这里定义一次，避免
 *   ChatView 与布局模块各写一套后漂移。
 *
 * 顶栏宽度档位（单位为 header 的 clientWidth）：
 * - < 480 进入紧凑档（Heartbeat 收成圆点 + 秒数/短授权词），>= 492 退出；
 *   480..491 为迟滞带，保持进入前的档位，防止边界抖动；
 * - < 400 隐藏次级 workspace cwd chip，>= 412 恢复；400..411 同样为迟滞带。
 * - 0 / 未测量（jsdom、首帧）一律回落宽档，保证首屏不闪成窄档。
 */

export interface ChatHeaderLayout {
  /** 紧凑档：Heartbeat 用短文案，DshModeChip 收紧标签宽度。 */
  compact: boolean;
  /** 隐藏次级 cwd chip（< 400 时让位给会话标题与状态）。 */
  hideSecondaryCwd: boolean;
}

export const COMPACT_ENTER_PX = 480;
export const COMPACT_EXIT_PX = COMPACT_ENTER_PX + 12;
export const HIDE_CWD_ENTER_PX = 400;
export const HIDE_CWD_EXIT_PX = HIDE_CWD_ENTER_PX + 12;

/** 未测量 / 宽度为 0 时的安全回落：宽档，不隐藏任何 chip。 */
export const DEFAULT_CHAT_HEADER_LAYOUT: ChatHeaderLayout = Object.freeze({
  compact: false,
  hideSecondaryCwd: false,
});

/**
 * 根据当前 header 宽度与上一档位求解布局。
 *
 * `prev` 为空视为宽档起点；宽度 <= 0 / 非有限值视为未测量，直接回落宽档
 * （不能因为 jsdom 的 clientWidth=0 就把真实窗口判成紧凑档）。
 */
export function resolveChatHeaderLayout(
  widthPx: number,
  prev?: ChatHeaderLayout | null,
): ChatHeaderLayout {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return DEFAULT_CHAT_HEADER_LAYOUT;
  const compact = prev?.compact ? widthPx < COMPACT_EXIT_PX : widthPx < COMPACT_ENTER_PX;
  const hideSecondaryCwd = prev?.hideSecondaryCwd
    ? widthPx < HIDE_CWD_EXIT_PX
    : widthPx < HIDE_CWD_ENTER_PX;
  return { compact, hideSecondaryCwd };
}

// ── Heartbeat 状态机 ─────────────────────────────────────────

/** 正常执行中 → 等待响应的静默阈值（秒）。 */
export const HEARTBEAT_WAITING_SEC = 12;
/** 等待响应 → 疑似停滞的静默阈值（秒）。 */
export const HEARTBEAT_STALLED_SEC = 45;

export type HeartbeatState = 'awaiting' | 'stalled' | 'waiting' | 'working';

export interface HeartbeatLabels {
  working: string;
  waiting: string;
  stalled: string;
  awaitingPerm: string;
  awaitingPermShort: string;
  /** 已插值的「距上次引擎事件 Ns」。 */
  idleSince: string;
}

export interface HeartbeatView {
  state: HeartbeatState;
  idleSec: number;
  /** 圆点样式（含既有的 h-1.5 / translate-y-px 光学校正由调用点保留）。 */
  dotClass: string;
  /** 文本颜色档。 */
  toneClass: string;
  /** 常规档完整文案（working 带本轮用时）。 */
  normalLabel: string;
  /** 紧凑档短文案；空串表示只显示圆点。 */
  compactLabel: string;
  /** 完整状态描述：screen reader 的 aria-label。 */
  ariaLabel: string;
  /** 悬浮提示：完整状态 + 静默时长（单行字符串）。 */
  tooltip: string;
}

/**
 * 单一事实源：把「是否等待授权 + 静默秒数」映射为状态、文案、颜色与提示。
 * 调用点只负责提供已翻译的文案与 `fmtTurnElapsed`，阈值不允许在别处重复。
 */
export function resolveHeartbeatView(options: {
  awaiting: boolean;
  idleSec: number;
  turnStart?: number;
  now: number;
  fmtElapsed: (ms: number) => string;
  labels: HeartbeatLabels;
}): HeartbeatView {
  const { awaiting, now, fmtElapsed, labels } = options;
  const idleSec = Math.max(0, Math.floor(options.idleSec));

  if (awaiting) {
    // 等待授权不是停滞 —— 引擎在等用户点按钮，不进入静默升级逻辑。
    return {
      state: 'awaiting',
      idleSec,
      dotClass: 'bg-warn animate-pulse',
      toneClass: 'text-warn',
      normalLabel: labels.awaitingPerm,
      compactLabel: labels.awaitingPermShort,
      ariaLabel: labels.awaitingPerm,
      tooltip: labels.awaitingPerm,
    };
  }

  const elapsed =
    options.turnStart !== undefined ? fmtElapsed(now - options.turnStart) : '';

  if (idleSec >= HEARTBEAT_STALLED_SEC) {
    const fullLabel = `${labels.stalled} ${idleSec}s`;
    const tooltip = `${fullLabel} · ${labels.idleSince}`;
    return {
      state: 'stalled',
      idleSec,
      dotClass: 'bg-err',
      toneClass: 'text-err',
      normalLabel: fullLabel,
      compactLabel: `${idleSec}s`,
      ariaLabel: tooltip,
      tooltip,
    };
  }

  if (idleSec >= HEARTBEAT_WAITING_SEC) {
    const fullLabel = `${labels.waiting} ${idleSec}s`;
    const tooltip = `${fullLabel} · ${labels.idleSince}`;
    return {
      state: 'waiting',
      idleSec,
      dotClass: 'bg-warn',
      toneClass: 'text-warn',
      normalLabel: fullLabel,
      compactLabel: `${idleSec}s`,
      ariaLabel: tooltip,
      tooltip,
    };
  }

  const normalLabel = elapsed ? `${labels.working} · ${elapsed}` : labels.working;
  const tooltip = `${normalLabel} · ${labels.idleSince}`;
  return {
    state: 'working',
    idleSec,
    dotClass: 'bg-ok animate-pulse',
    toneClass: 'text-ink-faint',
    normalLabel,
    compactLabel: elapsed,
    ariaLabel: tooltip,
    tooltip,
  };
}
