import { useEffect, useRef, useState } from 'react';
import { useEffortSliderController } from '@shared-ui/hooks/useEffortSliderController';
import {
  AppWindow,
  ArrowUp,
  Bookmark,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Clock,
  CornerDownRight,
  Link2,
  Mic,
  Monitor,
  Paperclip,
  Square,
  Target,
  Zap,
} from 'lucide-react';
import {
  COMPOSER_ACTION_PRIORITY,
  composerSwarmKind,
  type ComposerActionId,
} from '@shared/composerLayout';
import type { McpToolSupport, PermissionMode, TowerBranchList } from '@shared/types';
import { useT, type MsgKey } from '../../i18n';
import { formatShortcutText } from '../../web/shortcutFormat';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { useLayerTransition } from '../../layers/useLayerTransition';
import { MOTION_MODAL } from '../../lib/motionTokens';
import ColumnOverlay from '../ColumnOverlay';
import { BrandSpinner } from '../brand';
import { AddMenuExpandItem } from '../ComposerExpandShell';
import type { AddMenuCollapsedState } from '../composerBarLayout';
import { RaceHorse } from '../RaceHorse';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { PERM_DESC_KEYS, PERM_ICONS, PERM_ICON_TINTS, PERM_LABEL_KEYS } from './composerHelpers';

/** `+` 菜单行样式：AddMenuItems 的折叠项与 Tower 菜单承接变体共用，避免复制一份行样式。 */
export const ADD_MENU_ITEM_CLASS =
  'flex w-full items-center gap-2 whitespace-nowrap px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover';

/** 底栏模式开关的平滑收放包装容器（水平宽度/透明度/缩放协同平滑过渡，右外边距抵消父级 gap）。 */
export function AnimatedBarItem({
  visible,
  children,
}: {
  visible: boolean;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div
      data-composer-bar-item={visible ? 'visible' : 'hidden'}
      aria-hidden={!visible || undefined}
      {...(!visible ? ({ inert: '' } as React.HTMLAttributes<HTMLDivElement>) : {})}
      className={`flex shrink-0 items-center overflow-hidden transition-all duration-200 ease-out ${
        visible
          ? 'max-w-[120px] opacity-100 scale-100'
          : 'pointer-events-none max-w-0 opacity-0 scale-90 -mr-1.5'
      }`}
      style={{
        transitionTimingFunction: 'cubic-bezier(0.32, 0.72, 0, 1)',
      }}
    >
      {children}
    </div>
  );
}

export function PlanToggle({
  isPlan,
  onToggle,
  planSupported,
}: {
  isPlan: boolean;
  onToggle: () => void;
  compact?: boolean;
  planSupported: boolean;
}): JSX.Element {
  const t = useT();
  const tooltip = !planSupported
    ? t('planUnsupportedDsh')
    : isPlan
      ? t('planModeActiveTip')
      : t('planModeEnterTip');

  return (
    <Tip content={tooltip}>
      <button
        onClick={onToggle}
        disabled={!planSupported}
        aria-label={t('modePlan')}
        className={`flex items-center rounded-full px-2.5 py-1 text-ui transition active:scale-[0.98] ${
          !planSupported
            ? 'cursor-not-allowed text-ink-faint/40'
            : isPlan
              ? 'bg-accent-soft font-medium text-accent shadow-xs hover:opacity-90'
              : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        <ClipboardList size={13} className="shrink-0" />
      </button>
    </Tip>
  );
}

/** ⚡ Swarm — Kimi KAP 原生切换 `swarm_mode`；Antigravity 为下条消息挂载 `/swarm` 前缀。 */
export function SwarmToggle({
  sessionId,
  swarmOn = false,
  onToggleSlash,
}: {
  sessionId: string;
  swarmOn?: boolean;
  onToggleSlash?: () => void;
}): JSX.Element | null {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const nativeOn = useChatStore((s) => !!s.ui[sessionId]?.swarm);
  const kind = composerSwarmKind(meta?.engine, meta?.capabilities);
  if (!kind) return null;
  const on = kind === 'session-toggle' ? nativeOn : swarmOn;
  const tip =
    kind === 'session-toggle'
      ? `${on ? t('swarmOn') : t('swarmOff')}${t('swarmNativeTag')}`
      : on
        ? t('swarmSlashOn')
        : t('swarmSlashOff');
  const toggle = (): void => {
    if (kind === 'session-toggle') {
      void useChatStore.getState().setSwarm(sessionId, !nativeOn);
      return;
    }
    onToggleSlash?.();
  };
  return (
    <Tip content={tip}>
      <button
        type="button"
        onClick={toggle}
        aria-label={t('composerSettingsActionSwarm')}
        aria-pressed={on}
        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition ${
          on
            ? 'bg-accent-soft font-medium text-accent'
            : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        <Zap size={13} fill={on ? 'currentColor' : 'none'} />
      </button>
    </Tip>
  );
}

export function EffortSlider({
  index,
  count,
  followDefault = false,
  disabled = false,
  ariaLabel,
  valueText,
  onSelect,
  onPreviewChange,
}: {
  index: number;
  count: number;
  followDefault?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  valueText?: string;
  onSelect: (i: number) => void;
  onPreviewChange?: (previewIndex: number | null) => void;
  value?: string;
}): JSX.Element {
  const t = useT();
  const trackRef = useRef<HTMLDivElement>(null);
  const {
    isDragging,
    steps,
    displayIndex,
    ratio,
    isMaxed,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleKeyDown,
  } = useEffortSliderController({
    index,
    count,
    followDefault,
    disabled,
    onCommit: onSelect,
    onPreviewChange,
  });

  useEffect(() => {
    if (!isDragging) return;
    const onBlur = (): void => handlePointerCancel();
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [isDragging, handlePointerCancel]);

  if (count <= 1) {
    return (
      <p className="py-1 text-[11px] text-ink-faint">
        {t('singleEffortLevel')}
      </p>
    );
  }

  const animCls = isDragging ? '!transition-none' : 'transition-all duration-200 ease-out';

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel ?? t('effort')}
      aria-valuemin={0}
      aria-valuemax={steps}
      aria-valuenow={valueText === '—' || (!valueText && followDefault) ? undefined : displayIndex}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      onKeyDown={(e) => {
        if (handleKeyDown(e.key)) e.preventDefault();
      }}
      onPointerDown={(e) => {
        if (disabled || (typeof e.button === 'number' && e.button !== 0)) return;
        if (typeof e.pointerId === 'number') {
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // jsdom synthetic MouseEvent 无有效 pointerId 时忽略捕获失败
          }
        }
        handlePointerDown(e.clientX, trackRef.current?.getBoundingClientRect(), {
          pointerId: e.pointerId,
          button: e.button,
        });
      }}
      onPointerMove={(e) => handlePointerMove(e.clientX, trackRef.current?.getBoundingClientRect(), e.pointerId)}
      onPointerUp={(e) => {
        if (typeof e.pointerId === 'number') {
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
        }
        handlePointerUp(e.pointerId);
      }}
      onPointerCancel={(e) => {
        if (typeof e.pointerId === 'number') {
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
        }
        handlePointerCancel(e.pointerId);
      }}
      onLostPointerCapture={(e) => handlePointerCancel(e.pointerId)}
      className={`relative h-7 touch-none select-none ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
    >
      <div className="effort-track-base absolute left-0 right-0 top-1/2 h-5 -translate-y-1/2 rounded-full" />
      <div
        className={`absolute left-0 top-1/2 h-5 -translate-y-1/2 overflow-hidden rounded-full ${animCls} ${
          isMaxed ? 'effort-max-fill' : 'effort-energy-fill'
        }`}
        style={{
          width: `calc(${ratio} * (100% - 20px) + 20px)`,
          minWidth: 20,
        }}
      >
        <div className="effort-stardust-particles absolute inset-0 opacity-40" />
      </div>
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={`${count}-${i}`}
          className={`absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
            i <= displayIndex ? (isMaxed ? 'effort-node-maxed' : 'effort-node-active') : 'effort-node-inactive'
          }`}
          style={{ left: `calc(${(i / steps)} * (100% - 20px) + 10px)` }}
        />
      ))}
      <span
        className={`effort-thumb absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
          isMaxed ? 'effort-max-thumb' : ''
        }`}
        style={{ left: `calc(${ratio} * (100% - 20px) + 10px)` }}
      />
    </div>
  );
}

export function IconBtn({
  title,
  onClick,
  children,
  disabled = false,
}: {
  title: string;
  onClick: () => void;
  children: React.ReactNode;
  disabled?: boolean;
}): JSX.Element {
  return (
    <Tip content={title}>
      <button
        onClick={onClick}
        disabled={disabled}
        aria-label={title}
        className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-50 disabled:pointer-events-none"
      >
        {children}
      </button>
    </Tip>
  );
}

export function DropdownItem({
  children,
  active,
  onClick,
  onMouseEnter,
  onMouseLeave,
}: {
  children: React.ReactNode;
  active: boolean;
  onClick: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}): JSX.Element {
  return (
    <button
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={`block w-full px-3 py-1.5 text-left text-ui transition hover:bg-bg-hover ${active ? 'font-semibold text-accent' : 'text-ink'}`}
    >
      {children}
    </button>
  );
}

/** 清除 Goal 确认弹窗 —— 清除不可逆，执行中额外提供「同时停止当前回合」勾选。 */
export function GoalDeleteDialog({
  open,
  sessionId,
  objective,
  busy,
  onClose,
}: {
  open: boolean;
  sessionId: string;
  objective: string;
  busy: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  const [alsoStop, setAlsoStop] = useState(true);
  const [pending, setPending] = useState(false);
  if (!mounted) return null;

  const confirm = (): void => {
    if (pending) return;
    setPending(true);
    void (async () => {
      const s = useChatStore.getState();
      const m = s.sessions.find((x) => x.id === sessionId);
      const stillBusy =
        m?.status === 'running' ||
        m?.status === 'awaiting' ||
        !!s.sending[sessionId] ||
        !!s.dispatchAcked?.[sessionId];
      if (alsoStop && stillBusy) await s.cancelSession(sessionId, 'goal-delete');
      await s.controlGoal('clear', sessionId);
      setPending(false);
      onClose();
    })();
  };

  return (
    <ColumnOverlay
      z="z-40"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      onEscape={onClose}
      source="composer.goalDelete"
      className="flex items-center justify-center"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[420px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <Target size={15} className="text-accent" />
          {t('goalDeleteTitle')}
        </div>
        <Tip content={objective} side="bottom">
          <div className="mb-3 truncate rounded-lg bg-bg-panel px-3 py-2 text-[12px] text-ink-soft">
            {objective}
          </div>
        </Tip>
        <p className="mb-4 text-ui leading-6 text-ink-soft">{t('goalDeleteBody')}</p>
        {busy && (
          <label className="mb-4 flex items-center gap-2 text-ui text-ink-soft">
            <input type="checkbox" checked={alsoStop} onChange={(e) => setAlsoStop(e.target.checked)} />
            {t('goalDeleteStopAlso')}
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button
            onClick={confirm}
            disabled={pending}
            className="flex items-center gap-1.5 rounded-lg bg-err px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {pending && <BrandSpinner size={12} color="#fff" />}
            {t('goalDeleteConfirm')}
          </button>
        </div>
      </div>
    </ColumnOverlay>
  );
}

/** 上下文已满 — 发送前强制确认：先压缩 / 执意发送 / 取消。 */
export function CtxFullDialog({
  open,
  onCompact,
  onSendAnyway,
  onClose,
  busy,
  compactCapable = true,
}: {
  open: boolean;
  /** 触发压缩；返回的 Promise 结算即复位在途闩（内部已吞错，不会 reject）。 */
  onCompact: () => Promise<void>;
  onSendAnyway: () => void;
  onClose: () => void;
  busy?: boolean;
  /** 引擎是否支持压缩（能力快照）；false 时隐藏「压缩并继续」入口。 */
  compactCapable?: boolean;
}): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  // 压缩在途闩（与 `ContextRing` / `ContextOverflowRail` / 手机 `ContextOverflowPill`
  // 同口径）：`busy` 只挡「回合在跑」，挡不住 dsh 这类**不起回合**的压缩
  //（`commands/execute` 阻塞式 `/compact`）—— 无闩时用户以为没反应而连点，
  // 第二次命中引擎 "this process has an active compaction" 拒绝。
  // 主进程 `SessionManager.compact` 另有权威守卫（跨重挂载存活），此处是即时反馈。
  const [compacting, setCompacting] = useState(false);
  if (!mounted) return null;
  const leaving = stage === 'leaving';
  return (
    <ColumnOverlay
      z="z-40"
      source="composer.ctxFull"
      active={open}
      mounted={mounted}
      leaving={leaving}
      onEscape={onClose}
      className={`flex items-center justify-center ${leaving ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[420px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl ${leaving ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <CircleAlert size={16} className="text-err" />
          {t('ctxFullTitle')}
        </div>
        <p className="mb-4 text-ui leading-6 text-ink-soft">{t('ctxFullBody')}</p>
        {busy && (
          <div className="mb-4 rounded-lg bg-bg-panel px-3 py-2 text-[11px] leading-5 text-warn">
            {t('compactBusy')}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button onClick={onSendAnyway} className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:border-warn/60 hover:text-warn">
            {t('ctxSendAnyway')}
          </button>
          {!busy && compactCapable && (
            <button
              onClick={() => {
                if (compacting) return; // 在途闩双保险（disabled 已挡）
                setCompacting(true);
                // onCompact 返回压缩 Promise（内部已吞错，不会 reject）——
                // 用 finally 复位闩，避免永久卡「压缩中…」。
                void onCompact().finally(() => setCompacting(false));
              }}
              disabled={compacting}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {compacting && <BrandSpinner size={12} color="#fff" />}
              {compacting ? t('ctxOverflowCompacting') : t('ctxCompactNow')}
            </button>
          )}
        </div>
      </div>
    </ColumnOverlay>
  );
}

export function ComposerSendButton({
  inFlight,
  hasDraft,
  stopFlip,
  flipBack,
  cancelling,
  injectable,
  busy,
  canFlipStop,
  archived,
  raceLocked = false,
  goalMode,
  compact = false,
  emptyInput,
  onSend,
  onCancel,
  setStopFlip,
  setFlipBack,
}: {
  inFlight: boolean;
  hasDraft: boolean;
  stopFlip: boolean;
  flipBack: boolean;
  cancelling: boolean;
  injectable: boolean;
  busy: boolean;
  canFlipStop: boolean;
  archived: boolean;
  raceLocked?: boolean;
  goalMode: boolean;
  compact?: boolean;
  emptyInput: boolean;
  onSend: () => void;
  onCancel: () => void;
  setStopFlip: (v: boolean) => void;
  setFlipBack: (v: boolean) => void;
}): JSX.Element {
  const t = useT();
  // 普通对话 24px 大圆角配 h-8 w-8（16+8=24 同心）；内嵌宿主（12px/10px）配 h-7 w-7 与底栏左侧图标同高更轻盈。
  const sizeClass = compact ? 'h-7 w-7' : 'h-8 w-8';
  const arrowSize = compact ? 14 : 15;
  const targetSize = compact ? 13 : 14;
  const squareSize = compact ? 11 : 13;
  const spinnerSize = compact ? 13 : 14;
  if (!inFlight) {
    return (
      <Tip content={goalMode ? t('goalSet') : undefined} disabled={!goalMode}>
        <button
          onClick={onSend}
          disabled={archived || raceLocked || emptyInput}
          aria-label={goalMode ? t('goalSet') : t('send')}
          className={`flex ${sizeClass} shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90 disabled:opacity-30`}
        >
          {goalMode ? <Target size={targetSize} /> : <ArrowUp size={arrowSize} />}
        </button>
      </Tip>
    );
  }
  if (hasDraft) {
    if (stopFlip) {
      return (
        <Tip content={cancelling ? t('stopping') : t('stop')}>
          <button
            onClick={() => {
              if (!cancelling) onCancel();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setStopFlip(false);
              setFlipBack(true);
            }}
            aria-disabled={cancelling}
            aria-label={cancelling ? t('stopping') : t('stop')}
            onPointerLeave={() => {
              if (cancelling) return;
              setStopFlip(false);
              setFlipBack(true);
            }}
            className={`composer-flip-in flex ${sizeClass} shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80`}
          >
            {cancelling ? <BrandSpinner size={spinnerSize} color="var(--bg)" /> : <Square size={squareSize} fill="currentColor" />}
          </button>
        </Tip>
      );
    }
    return (
      <Tip content={injectable ? t('injectIntoRun') : t('enqueue')}>
        <button
          onClick={onSend}
          disabled={raceLocked}
          onContextMenu={(e) => {
            if (!canFlipStop) return;
            e.preventDefault();
            setFlipBack(false);
            setStopFlip(true);
          }}
          onAnimationEnd={() => setFlipBack(false)}
          aria-label={injectable ? t('injectIntoRun') : t('enqueue')}
          className={`${flipBack ? 'composer-flip-back' : ''} flex ${sizeClass} shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90`}
        >
          {injectable ? <CornerDownRight size={arrowSize} /> : <Clock size={arrowSize} />}
        </button>
      </Tip>
    );
  }
  if (busy) {
    return (
      <Tip content={cancelling ? t('stopping') : t('stop')}>
        <button
          onClick={onCancel}
          disabled={cancelling}
          aria-label={cancelling ? t('stopping') : t('stop')}
          className={`flex ${sizeClass} shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80 disabled:opacity-80`}
        >
          {cancelling ? <BrandSpinner size={spinnerSize} color="var(--bg)" /> : <Square size={squareSize} fill="currentColor" />}
        </button>
      </Tip>
    );
  }
  return (
    <Tip content={t('working')}>
      <button
        disabled
        className={`flex ${sizeClass} shrink-0 items-center justify-center rounded-full bg-accent text-white`}
      >
        <BrandSpinner size={spinnerSize} color="#fff" />
      </button>
    </Tip>
  );
}

export function TowerBasePickerBody({
  branches,
  base,
  busy,
  canTurnOn,
  onChangeBase,
  onRetry,
  onCancel,
  onConfirm,
}: {
  branches: TowerBranchList | null;
  base: string;
  busy: boolean;
  canTurnOn: boolean;
  onChangeBase: (v: string) => void;
  onRetry: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <div className="w-[340px] space-y-3 p-3">
      <div className="text-[12px] font-semibold text-ink">{t('towerBaseTitle')}</div>
      <p className="text-[11.5px] leading-5 text-ink-faint">{t('towerBaseHint')}</p>
      {branches === null ? (
        <div className="flex items-center gap-2 text-[11.5px] leading-5 text-ink-faint">
          <BrandSpinner size={12} color="var(--ink-faint)" />
          {t('towerBaseLoading')}
        </div>
      ) : !branches.ok ? (
        <div className="space-y-2">
          <p className="text-[11.5px] leading-5 text-err">
            {branches.reason === 'not-a-repo'
              ? t('towerBaseNotRepo')
              : branches.reason === 'unavailable'
                ? t('towerBaseUnavailable')
                : t('towerBaseLoadFailed')}
          </p>
          <button
            onClick={onRetry}
            className="rounded-full border border-line px-3 py-1 text-[12px] font-medium text-ink-soft transition hover:border-accent hover:bg-bg-hover"
          >
            {t('towerBaseRetry')}
          </button>
        </div>
      ) : branches.branches.length === 0 ? (
        <p className="text-[11.5px] leading-5 text-ink-faint">{t('towerBaseEmpty')}</p>
      ) : (
        <Select
          value={base}
          onChange={onChangeBase}
          aria-label={t('towerBaseTitle')}
          className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none"
        >
          {branches.branches.map((b) => (
            <option key={b} value={b}>
              {b === branches.current ? t('towerBaseCurrent', { branch: b }) : b}
            </option>
          ))}
        </Select>
      )}
      {branches?.ok && branches.current === null && (
        <p className="text-[11px] leading-4 text-warn">{t('towerBaseDetached')}</p>
      )}
      <div className="flex justify-end gap-2">
        <button
          onClick={onCancel}
          className="rounded-full px-3 py-1 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover"
        >
          {t('towerBaseCancel')}
        </button>
        <button
          onClick={onConfirm}
          disabled={busy || !canTurnOn}
          className="flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy && <BrandSpinner size={12} color="#fff" />}
          {t('towerBaseConfirm')}
        </button>
      </div>
    </div>
  );
}

export function AddMenuPermissionSubmenu({
  options,
  current,
  onSelect,
  onBack,
  onClose,
}: {
  options: PermissionMode[];
  current: PermissionMode;
  onSelect: (mode: PermissionMode) => void;
  onBack: () => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <div className="w-[260px] max-w-[calc(100vw-32px)] py-0.5">
      <div data-symmetric-header="" className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-2 px-2 pb-1">
        <button
          type="button"
          onClick={onBack}
          className="flex h-6 min-w-0 items-center justify-self-start gap-0.5 rounded-lg px-1.5 text-[11px] font-medium leading-6 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <ChevronLeft size={13} data-optical-offset="y:+1px:chevron-glyph" className="relative top-px shrink-0" />
          <span className="truncate">{t('back')}</span>
        </button>
        <span data-center-title="" className="min-w-0 truncate text-center text-[12px] font-semibold leading-6 text-ink">
          {t('permission')}
        </span>
        <span />
      </div>
      <div className="space-y-0.5 px-1">
        {options.map((m) => {
          const Icon = PERM_ICONS[m];
          const active = m === current;
          return (
            <button
              key={m}
              type="button"
              onClick={() => {
                onSelect(m);
                onClose();
              }}
              className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui transition hover:bg-bg-hover ${
                active ? 'bg-accent-soft/60 font-semibold text-accent' : 'text-ink'
              }`}
            >
              <Icon size={13} className={`mt-[3.5px] shrink-0 ${PERM_ICON_TINTS[m]}`} />
              <span className="min-w-0 flex-1">
                <span className="block">{t(PERM_LABEL_KEYS[m])}</span>
                <span className="mt-0.5 block text-[11px] font-normal leading-4 text-ink-faint">
                  {t(PERM_DESC_KEYS[m])}
                </span>
              </span>
              {active && <Check size={13} className="mt-1 shrink-0 text-accent" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AddMenuItems({
  expanded,
  blockedHint,
  toolSupport,
  collapsed,
  menuActions,
  planSupported,
  isPlan,
  permCurrent,
  permCycle,
  onOpenPermissions,
  swarmOn,
  raceRunning,
  unfinishedRacesCount,
  goalOn,
  goalEditable = true,
  xagentOn = false,
  xagentSummary,
  sessionLinkOn = false,
  sessionLinkCount = 0,
  voiceActive = false,
  voiceDisabled = false,
  antigravitySwitch,
  towerItem,
  onClose,
  onPickFiles,
  onExpand,
  onOpenControl,
  onTogglePlan,
  onToggleSwarm,
  onHandleRace,
  onToggleGoal,
  onOpenXAgent,
  onOpenSessionLink,
  onOpenPrompts,
  onToggleVoice,
}: {
  expanded: boolean;
  blockedHint: string | undefined;
  toolSupport: McpToolSupport;
  collapsed: AddMenuCollapsedState;
  menuActions?: readonly ComposerActionId[];
  planSupported: boolean;
  isPlan: boolean;
  permCurrent: PermissionMode;
  permCycle: () => void;
  onOpenPermissions?: () => void;
  swarmOn: boolean;
  raceRunning: boolean;
  unfinishedRacesCount: number;
  goalOn: boolean;
  goalEditable?: boolean;
  xagentOn?: boolean;
  xagentSummary?: string;
  sessionLinkOn?: boolean;
  sessionLinkCount?: number;
  voiceActive?: boolean;
  voiceDisabled?: boolean;
  antigravitySwitch?: React.ReactNode;
  /** Tower 菜单承接：复用 TowerToggle 的菜单变体，不复制开塔逻辑。 */
  towerItem?: React.ReactNode;
  onClose: () => void;
  onPickFiles: () => void;
  onExpand: () => void;
  onOpenControl: (kind: 'browser' | 'computer') => void;
  onTogglePlan?: () => void;
  onToggleSwarm: () => void;
  onHandleRace: () => void;
  onToggleGoal?: () => void;
  onOpenXAgent?: () => void;
  onOpenSessionLink?: () => void;
  onOpenPrompts?: () => void;
  onToggleVoice?: () => void;
}): JSX.Element {
  const t = useT();
  const item = ADD_MENU_ITEM_CLASS;
  const blockedCls = toolSupport !== 'supported' ? ' opacity-45 cursor-not-allowed' : '';
  const CurrentPermIcon = PERM_ICONS[permCurrent];
  const orderSource = menuActions ?? COMPOSER_ACTION_PRIORITY;
  const itemNodes: Partial<Record<ComposerActionId, JSX.Element | null>> = {
    files: collapsed.filesMenuVisible ? (
      <button
        key="files"
        onClick={() => {
          onClose();
          onPickFiles();
        }}
        className={item}
      >
        <Paperclip size={13} className="shrink-0 text-ink-faint" />
        {t('addFiles')}
      </button>
    ) : null,
    expand: collapsed.expandMenuVisible ? (
      <AddMenuExpandItem
        key="expand"
        expanded={expanded}
        className={item}
        onClick={() => {
          onClose();
          onExpand();
        }}
      />
    ) : null,
    plan: collapsed.planVisible ? (
      <Tip key="plan" content={!planSupported ? t('planUnsupportedDsh') : undefined} disabled={planSupported}>
        <button
          onClick={() => {
            onClose();
            onTogglePlan?.();
          }}
          disabled={!planSupported}
          className={`${item} justify-between ${!planSupported ? 'opacity-45 cursor-not-allowed' : ''}`}
        >
          <span className="flex items-center gap-2">
            <ClipboardList size={13} className={`shrink-0 ${isPlan ? 'text-accent' : 'text-ink-faint'}`} />
            <span>{t('modePlan')}</span>
          </span>
          {isPlan && (
            <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
              ON
            </span>
          )}
        </button>
      </Tip>
    ) : null,
    permission: collapsed.permCollapsedVisible ? (
      <button
        key="permission"
        onClick={onOpenPermissions ?? permCycle}
        className={`${item} justify-between`}
      >
        <span className="flex items-center gap-2">
          <CurrentPermIcon size={13} className={`shrink-0 ${PERM_ICON_TINTS[permCurrent]}`} />
          <span>{t('permission')}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-ink-soft">
          {t(PERM_LABEL_KEYS[permCurrent])}
          {onOpenPermissions && <ChevronRight size={12} className="text-ink-faint" />}
        </span>
      </button>
    ) : null,
    swarm: collapsed.swarmCollapsedVisible ? (
      <button
        key="swarm"
        onClick={() => {
          onClose();
          onToggleSwarm();
        }}
        className={`${item} justify-between`}
      >
        <span className="flex items-center gap-2">
          <Zap size={13} className={`shrink-0 ${swarmOn ? 'text-accent' : 'text-ink-faint'}`} fill={swarmOn ? 'currentColor' : 'none'} />
          <span>{t('composerSettingsActionSwarm')}</span>
        </span>
        {swarmOn && (
          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
            ON
          </span>
        )}
      </button>
    ) : null,
    tower: collapsed.towerCollapsedVisible && towerItem ? <span key="tower">{towerItem}</span> : null,
    race: collapsed.raceCollapsedVisible ? (
      <button
        key="race"
        onClick={() => {
          onClose();
          onHandleRace();
        }}
        className={`${item} justify-between`}
      >
        <span className="flex items-center gap-2">
          <RaceHorse size={14} className={`shrink-0 ${raceRunning ? 'text-accent' : 'text-ink-faint'}`} />
          <span>{t('composerRaceMenu')}</span>
        </span>
        {raceRunning ? (
          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
            {t('statusRunning')}
          </span>
        ) : unfinishedRacesCount > 0 ? (
          <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
            {t('interrupted')}
          </span>
        ) : null}
      </button>
    ) : null,
    xagent: collapsed.xagentCollapsedVisible ? (
      <button
        key="xagent"
        onClick={() => {
          onClose();
          onOpenXAgent?.();
        }}
        className={`${item} justify-between`}
      >
        <span className="flex items-center gap-2">
          <Bot size={13} className={`shrink-0 ${xagentOn ? 'text-accent' : 'text-ink-faint'}`} />
          <span>{t('xagentTitle')}</span>
        </span>
        {xagentOn && xagentSummary && (
          <span className="max-w-[96px] shrink-0 truncate rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
            {xagentSummary}
          </span>
        )}
      </button>
    ) : null,
    prompts: collapsed.promptsCollapsedVisible && onOpenPrompts ? (
      <button
        key="prompts"
        type="button"
        onClick={() => {
          onClose();
          onOpenPrompts();
        }}
        className={`${item} justify-between`}
      >
        <span className="flex items-center gap-2">
          <Bookmark size={13} className="shrink-0 text-ink-faint" />
          <span>{t('composerSettingsActionPrompts')}</span>
        </span>
        <kbd className="shrink-0 pl-3 font-mono text-[10px] text-ink-faint">{formatShortcutText('Ctrl+;')}</kbd>
      </button>
    ) : null,
    sessionLink: collapsed.sessionLinkCollapsedVisible ? (
      <button
        key="sessionLink"
        onClick={() => {
          onClose();
          onOpenSessionLink?.();
        }}
        className={`${item} justify-between`}
      >
        <span className="flex items-center gap-2">
          <Link2 size={13} className={`shrink-0 ${sessionLinkOn ? 'text-accent' : 'text-ink-faint'}`} />
          <span>{t('composerSettingsActionSessionLink')}</span>
        </span>
        {sessionLinkOn && (
          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent tabular-nums">
            {sessionLinkCount || 1}
          </span>
        )}
      </button>
    ) : null,
    goal: collapsed.goalCollapsedVisible ? (
      <button
        key="goal"
        onClick={() => {
          onClose();
          onToggleGoal?.();
        }}
        disabled={!goalEditable}
        className={`${item} justify-between disabled:cursor-not-allowed disabled:opacity-55`}
      >
        <span className="flex items-center gap-2">
          <Target size={13} className={`shrink-0 ${goalOn ? 'text-accent' : 'text-ink-faint'}`} />
          <span>{t('goalSet')}</span>
        </span>
        {goalOn && (
          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
            ON
          </span>
        )}
      </button>
    ) : null,
  };
  const hasAnyMenuItem =
    collapsed.filesMenuVisible ||
    collapsed.expandMenuVisible ||
    collapsed.voiceMenuVisible ||
    collapsed.hasAnyCollapsed;

  return (
    <>
      {orderSource.map((id) => itemNodes[id] ?? null)}
      {collapsed.voiceMenuVisible && onToggleVoice && (
        <button
          type="button"
          data-testid="add-menu-voice"
          disabled={voiceDisabled}
          onClick={() => {
            if (voiceDisabled) return;
            onClose();
            onToggleVoice();
          }}
          className={`${item} justify-between disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent`}
        >
          <span className="flex items-center gap-2">
            {voiceActive ? (
              <Square size={12} fill="currentColor" className="shrink-0 text-err" />
            ) : (
              <Mic size={13} className="shrink-0 text-ink-faint" />
            )}
            <span>{t(voiceActive ? 'voiceTapToStop' : 'sttTitle')}</span>
          </span>
          {voiceActive && (
            <span className="shrink-0 rounded bg-err/15 px-1.5 py-0.5 text-[10px] font-medium text-err">
              {t('voiceRecordingBadge')}
            </span>
          )}
        </button>
      )}
      {hasAnyMenuItem && <div className="my-1 border-t border-line" />}
      <AddMenuControlRows
        itemClass={item}
        blockedCls={blockedCls}
        blockedHint={blockedHint}
        supported={toolSupport === 'supported'}
        onOpenControl={onOpenControl}
      />

      {antigravitySwitch}
    </>
  );
}

function formatControlErr(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** `+` 菜单底部的浏览器/电脑控制项：未启用跳对应设置页，已启用按运行态启停。 */
export function triggerControlMenuAction(
  kind: 'browser' | 'computer',
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): void {
  const store = useChatStore.getState();
  const enabled = kind === 'browser' ? store.settings?.browserUse?.enabled : store.settings?.computerUse;
  if (!enabled) {
    store.openSettings({ category: 'tool-browser' });
    return;
  }
  const status = (kind === 'browser' ? store.browser?.status : store.computer?.status) ?? 'off';
  const label = t(kind === 'browser' ? 'browserControl' : 'computerControl');
  if (status === 'starting') {
    showToast({ message: t(kind === 'browser' ? 'browserStatusStarting' : 'computerStatusStarting') });
    return;
  }
  if (status === 'running') {
    void (kind === 'browser' ? window.cyberslots.browserStop() : window.cyberslots.computerStop())
      .then(() => showToast({ message: t('controlStoppedToast', { name: label }) }))
      .catch((err) => showToast({ message: formatControlErr(err, t('controlStopFailedToast', { name: label })), kind: 'error' }));
    return;
  }
  void (kind === 'browser' ? window.cyberslots.browserEnsure() : window.cyberslots.computerEnsure())
    .then((res) => {
      if (res?.status === 'running') showToast({ message: t('controlStartedToast', { name: label }) });
      else if (res?.status === 'error') {
        showToast({ message: res.error || t('controlStartFailedToast', { name: label }), kind: 'error' });
      }
    })
    .catch((err) => showToast({ message: formatControlErr(err, t('controlStartFailedToast', { name: label })), kind: 'error' }));
}

const CONTROL_MENU_SPECS = [
  { kind: 'browser', icon: AppWindow, labelKey: 'browserControl', runKey: 'browserStatusRunning', errKey: 'browserStatusError' },
  { kind: 'computer', icon: Monitor, labelKey: 'computerControl', runKey: 'computerStatusRunning', errKey: 'computerStatusError' },
] as const;

function AddMenuControlRows({
  itemClass,
  blockedCls,
  blockedHint,
  supported,
  onOpenControl,
}: {
  itemClass: string;
  blockedCls: string;
  blockedHint: string | undefined;
  supported: boolean;
  onOpenControl: (kind: 'browser' | 'computer') => void;
}): JSX.Element {
  const t = useT();
  const browserEnabled = useChatStore((s) => s.settings?.browserUse?.enabled ?? false);
  const computerEnabled = useChatStore((s) => s.settings?.computerUse ?? false);
  const browserStatus = useChatStore((s) => s.browser?.status ?? 'off');
  const computerStatus = useChatStore((s) => s.computer?.status ?? 'off');

  return (
    <>
      {CONTROL_MENU_SPECS.map((spec) => {
        const Icon = spec.icon;
        const enabled = spec.kind === 'browser' ? browserEnabled : computerEnabled;
        const status = spec.kind === 'browser' ? browserStatus : computerStatus;
        const starting = supported && enabled && status === 'starting';
        const badge = !supported
          ? null
          : !enabled
            ? <span className="shrink-0 text-[10.5px] text-ink-faint">{t('controlPlusDisabled')}</span>
            : status === 'starting'
              ? <BrandSpinner size={11} className="shrink-0 self-center" />
              : status === 'running'
                ? <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">{t(spec.runKey)}</span>
                : status === 'error'
                  ? <span className="shrink-0 rounded bg-err/10 px-1.5 py-0.5 text-[10px] font-medium text-err">{t(spec.errKey)}</span>
                  : <span className="shrink-0 text-[10.5px] text-ink-faint">{t('controlPlusReady')}</span>;
        return (
          <Tip key={spec.kind} content={blockedHint} disabled={!blockedHint}>
            <button
              type="button"
              disabled={starting}
              aria-disabled={starting || undefined}
              data-testid={`add-menu-control-${spec.kind}`}
              onClick={() => onOpenControl(spec.kind)}
              className={`${itemClass} justify-between${blockedCls}${starting ? ' opacity-70 cursor-default' : ''}`}
            >
              <span className="flex items-baseline gap-2">
                <Icon size={13} className={`shrink-0 self-center ${enabled && status === 'running' ? 'text-accent' : 'text-ink-faint'}`} />
                <span>{t(spec.labelKey)}</span>
              </span>
              {badge}
            </button>
          </Tip>
        );
      })}
    </>
  );
}
