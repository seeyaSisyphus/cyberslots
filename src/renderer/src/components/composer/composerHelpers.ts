import { Flame, Hand, ShieldCheck } from 'lucide-react';
import type { ChatSelection, GoalInfo, PermissionMode } from '@shared/types';
import { advanceGoalClock, type GoalClock } from '@shared/goalDuration';
import type { MsgKey } from '../../i18n';
import type { DraftAttachment } from '../../store/chatStore';
import { IMAGE_RE } from '../attachments';
import { isAnnotationSelection } from '../../selections';
import { formatShortcutText } from '../../shortcuts';

/** zustand selector 稳定引用（避免 `?? []` 每次新建导致多余重渲染）。 */
export const NO_SELECTIONS: ChatSelection[] = [];

export type Attachment = DraftAttachment;

export const PERM_LABEL_KEYS: Record<PermissionMode, MsgKey> = {
  default: 'permManual',
  auto: 'permAuto',
  yolo: 'permYolo',
};

/** 权限下拉项副标题（codex 同款两行布局）— 一句话说清审批/沙箱差异。 */
export const PERM_DESC_KEYS: Record<PermissionMode, MsgKey> = {
  default: 'permManualDesc',
  auto: 'permAutoDesc',
  yolo: 'permYoloDesc',
};

/** 权限档位图标 — 举手拦截 → 沙箱内放行 → 火焰狂奔（与 ShieldCheck 拉开轮廓差异）。 */
export const PERM_ICONS: Record<PermissionMode, typeof Hand> = {
  default: Hand,
  auto: ShieldCheck,
  yolo: Flame,
};

/** 下拉列表里的图标着色（询问=蓝 安全=绿 危险=橙）——仅限列表，
 *  输入框触发按钮上的选中图标保持中性灰，避免控件条里过于抢眼。 */
export const PERM_ICON_TINTS: Record<PermissionMode, string> = {
  default: 'text-info',
  auto: 'text-ok',
  yolo: 'text-warn',
};

export const EFFORT_LABEL_KEYS: Record<string, MsgKey> = {
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXhigh',
  max: 'effortMax',
  off: 'effortOff',
  auto: 'effortAuto',
};

/** oh-my-pi 魔法关键词（独立小写词触发，代码块/路径内不算 — 这里只做宽松提示）。 */
export const MAGIC_KEYWORD_RE = /(^|\s)(ultrathink|orchestrate|workflowz)(\s|$)/;

/** 批注/录制引用携带的附件路径：录制引用是**多图**（attachmentPaths，逐步裁图），
 *  普通批注引用仍是单张 attachmentPath —— 只取单张会丢 N-1 张并留下孤儿文件。 */
export function annotationAttachmentPaths(sels: ChatSelection[]): string[] {
  const out: string[] = [];
  for (const s of sels) {
    if (!isAnnotationSelection(s)) continue;
    if (s.attachmentPaths?.length) out.push(...s.attachmentPaths);
    else if (s.attachmentPath) out.push(s.attachmentPath);
  }
  return out;
}

/** 从文本中移除已知附件路径对应的 `name(path)` 序列化标记。
 *  回退/队列回填的消息文本可能包含旧格式的嵌入式芯片文本——
 *  现在芯片走独立 DOM 通道，需剥离文本中的冗余副本避免双重显示。 */
export function stripChipRefs(text: string, paths: string[]): string {
  let out = text;
  for (const p of paths) {
    if (IMAGE_RE.test(p)) continue;
    const name = p.split(/[\\/]/).pop() ?? p;
    // 精确匹配 `name(path)` 后跟可选空格（serialize 在 chip 后追加 nbsp→空格）。
    const marker = `${name}(${p})`;
    let idx = out.indexOf(marker);
    while (idx >= 0) {
      let end = idx + marker.length;
      if (end < out.length && (out[end] === ' ' || out[end] === '\u00A0')) end++;
      out = out.slice(0, idx) + out.slice(end);
      idx = out.indexOf(marker);
    }
  }
  return out;
}

export function composerPlaceholderText(
  t: (k: MsgKey, params?: Record<string, string | number>) => string,
  state: {
    archived: boolean;
    goalMode: boolean;
    swarmMode?: boolean;
    dispatchTargetTitle?: string;
    dispatchHasSourceContext?: boolean;
    isPlan: boolean;
    inFlight: boolean;
    starting: boolean;
    bgRunning: boolean;
    sendKey: string;
  },
): string {
  if (state.archived) return t('inputArchived');
  if (state.goalMode) return t('goalPlaceholder');
  if (state.swarmMode) return t('swarmModePlaceholder');
  if (state.dispatchTargetTitle) {
    return state.dispatchHasSourceContext
      ? t('sessionLinkDispatchPlaceholderWithCtx', { title: state.dispatchTargetTitle })
      : t('sessionLinkDispatchPlaceholder', { title: state.dispatchTargetTitle });
  }
  if (state.isPlan && !state.inFlight && !state.starting && !state.bgRunning) return t('planPlaceholder');
  if (state.starting && !state.inFlight) return t('inputStarting');
  if (state.inFlight) return t('inputBusy');
  if (state.bgRunning) return t('inputBgRunning');
  return state.sendKey === 'ctrl-enter' ? formatShortcutText(t('inputPlaceholderCtrl')) : t('inputPlaceholder');
}

/** Goal 状态栏计时器台账（模块级）：目标变化重置、快照回推同步单调前进，
 *  避免切页重挂载从 0 重计，并在清除后回收条目。 */
const goalClockLedger = new Map<
  string,
  { objective: string; src: number; at: number; shown: number; clock?: GoalClock }
>();

export function clearGoalClockLedger(sessionId: string): void {
  goalClockLedger.delete(sessionId);
}

export function advanceGoalBarClock(sessionId: string, goal: GoalInfo): number {
  let entry = goalClockLedger.get(sessionId);
  if (!entry || entry.objective !== goal.objective) {
    entry = { objective: goal.objective, src: goal.timeUsedSeconds, at: Date.now(), shown: 0, clock: undefined };
  } else if (entry.src !== goal.timeUsedSeconds) {
    entry = { ...entry, src: goal.timeUsedSeconds, at: Date.now() };
  }
  const adv = advanceGoalClock(entry.clock, goal);
  if (adv.seconds !== null) {
    entry.clock = adv.clock ?? undefined;
    entry.shown = adv.seconds;
  } else {
    const extrapolated =
      goal.status === 'active'
        ? entry.src + Math.floor((Date.now() - entry.at) / 1000)
        : goal.timeUsedSeconds;
    entry.shown = Math.max(entry.shown, extrapolated);
  }
  goalClockLedger.set(sessionId, entry);
  return entry.shown;
}
