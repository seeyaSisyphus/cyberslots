import { useRef, useState } from 'react';
import {
  ArrowUp,
  Bot,
  ClipboardList,
  Clock,
  CornerDownRight,
  Globe,
  Monitor,
  Paperclip,
  Square,
  Target,
  Zap,
} from 'lucide-react';
import type { McpToolSupport, PermissionMode, TowerBranchList } from '@shared/types';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition } from '../../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../../lib/motionTokens';
import ColumnOverlay from '../ColumnOverlay';
import { BrandSpinner } from '../brand';
import { AddMenuExpandItem } from '../ComposerExpandShell';
import type { AddMenuCollapsedState } from '../composerBarLayout';
import { RaceHorse } from '../RaceHorse';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { PERM_ICONS, PERM_ICON_TINTS, PERM_LABEL_KEYS } from './composerHelpers';

/** `+` 菜单行样式：AddMenuItems 的折叠项与 Tower 菜单承接变体共用，避免复制一份行样式。 */
export const ADD_MENU_ITEM_CLASS =
  'flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover';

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

/** ⚡ Swarm — 仅 kimi KAP 有原生面（capabilities.swarm）：会话级 swarm_mode 开关。 */
export function SwarmToggle({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const nativeCapable = useChatStore(
    (s) => !!s.sessions.find((m) => m.id === sessionId)?.capabilities?.swarm,
  );
  const on = useChatStore((s) => !!s.ui[sessionId]?.swarm);
  if (!nativeCapable) return null;
  const toggle = (): void => {
    void useChatStore.getState().setSwarm(sessionId, !on);
  };
  return (
    <Tip content={`${on ? t('swarmOn') : t('swarmOff')}${t('swarmNativeTag')}`}>
      <button
        onClick={toggle}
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
  onSelect,
}: {
  index: number;
  count: number;
  onSelect: (i: number) => void;
  value?: string;
}): JSX.Element {
  const t = useT();
  const trackRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  if (count <= 1) {
    return (
      <p className="py-1 text-[11px] text-ink-faint">
        {t('singleEffortLevel')}
      </p>
    );
  }

  const steps = Math.max(1, count - 1);
  const safeIndex = Math.max(0, Math.min(steps, index));
  const safeRatio = safeIndex / steps;
  const maxed = index >= steps;

  const pick = (clientX: number): void => {
    const el = trackRef.current;
    if (!el || count < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onSelect(Math.round(ratio * steps));
  };

  const animCls = isDragging ? '!transition-none' : 'transition-all duration-200 ease-out';

  return (
    <div
      ref={trackRef}
      onPointerDown={(e) => {
        setIsDragging(true);
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        pick(e.clientX);
      }}
      onPointerMove={(e) => isDragging && pick(e.clientX)}
      onPointerUp={() => setIsDragging(false)}
      onPointerCancel={() => setIsDragging(false)}
      className="relative h-7 cursor-pointer touch-none select-none"
    >
      <div className="effort-track-base absolute left-0 right-0 top-1/2 h-5 -translate-y-1/2 rounded-full" />
      <div
        className={`absolute left-0 top-1/2 h-5 -translate-y-1/2 overflow-hidden rounded-full ${animCls} ${
          maxed ? 'effort-max-fill' : 'effort-energy-fill'
        }`}
        style={{
          width: `calc(${safeRatio} * (100% - 20px) + 20px)`,
          minWidth: 20,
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
          style={{ left: `calc(${(i / steps)} * (100% - 20px) + 10px)` }}
        />
      ))}
      <span
        className={`effort-thumb absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
          maxed ? 'effort-max-thumb' : ''
        }`}
        style={{ left: `calc(${safeRatio} * (100% - 20px) + 10px)` }}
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
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  const [alsoStop, setAlsoStop] = useState(true);
  const [pending, setPending] = useState(false);
  useEscClose(open, onClose);
  if (!mounted) return null;

  const confirm = (): void => {
    if (pending) return;
    setPending(true);
    void (async () => {
      const s = useChatStore.getState();
      const m = s.sessions.find((x) => x.id === sessionId);
      const stillBusy = m?.status === 'running' || m?.status === 'awaiting' || !!s.sending[sessionId];
      if (alsoStop && stillBusy) await s.cancelSession(sessionId);
      await s.controlGoal('clear');
      setPending(false);
      onClose();
    })();
  };

  return (
    <ColumnOverlay z="z-40" className="flex items-center justify-center bg-transparent" onClick={onClose}>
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
  goalMode,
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
  goalMode: boolean;
  emptyInput: boolean;
  onSend: () => void;
  onCancel: () => void;
  setStopFlip: (v: boolean) => void;
  setFlipBack: (v: boolean) => void;
}): JSX.Element {
  const t = useT();
  if (!inFlight) {
    return (
      <Tip content={goalMode ? t('goalSet') : undefined} disabled={!goalMode}>
        <button
          onClick={onSend}
          disabled={archived || emptyInput}
          aria-label={goalMode ? t('goalSet') : t('send')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90 disabled:opacity-30"
        >
          {goalMode ? <Target size={14} /> : <ArrowUp size={15} />}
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
            className="composer-flip-in flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80"
          >
            {cancelling ? <BrandSpinner size={14} color="var(--bg)" /> : <Square size={13} fill="currentColor" />}
          </button>
        </Tip>
      );
    }
    return (
      <Tip content={injectable ? t('injectIntoRun') : t('enqueue')}>
        <button
          onClick={onSend}
          onContextMenu={(e) => {
            if (!canFlipStop) return;
            e.preventDefault();
            setFlipBack(false);
            setStopFlip(true);
          }}
          onAnimationEnd={() => setFlipBack(false)}
          aria-label={injectable ? t('injectIntoRun') : t('enqueue')}
          className={`${flipBack ? 'composer-flip-back' : ''} flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90`}
        >
          {injectable ? <CornerDownRight size={15} /> : <Clock size={15} />}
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
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80 disabled:opacity-80"
        >
          {cancelling ? <BrandSpinner size={14} color="var(--bg)" /> : <Square size={13} fill="currentColor" />}
        </button>
      </Tip>
    );
  }
  return (
    <Tip content={t('working')}>
      <button
        disabled
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white"
      >
        <BrandSpinner size={14} color="#fff" />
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

export function AddMenuItems({
  expanded,
  blockedHint,
  toolSupport,
  collapsed,
  planSupported,
  isPlan,
  permCurrent,
  permCycle,
  swarmOn,
  raceRunning,
  unfinishedRacesCount,
  goalOn,
  goalEditable = true,
  xagentOn = false,
  xagentSummary,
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
}: {
  expanded: boolean;
  blockedHint: string | undefined;
  toolSupport: McpToolSupport;
  collapsed: AddMenuCollapsedState;
  planSupported: boolean;
  isPlan: boolean;
  permCurrent: PermissionMode;
  permCycle: () => void;
  swarmOn: boolean;
  raceRunning: boolean;
  unfinishedRacesCount: number;
  goalOn: boolean;
  goalEditable?: boolean;
  xagentOn?: boolean;
  xagentSummary?: string;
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
}): JSX.Element {
  const t = useT();
  const item = ADD_MENU_ITEM_CLASS;
  const blockedCls = toolSupport !== 'supported' ? ' opacity-45 cursor-not-allowed' : '';
  const CurrentPermIcon = PERM_ICONS[permCurrent];

  return (
    <>
      {/* files / expand 由共享菜单归属决定：可见 inline 时不在菜单重复（expand=auto 除外）。 */}
      {collapsed.filesMenuVisible && (
        <button
          onClick={() => {
            onClose();
            onPickFiles();
          }}
          className={item}
        >
          <Paperclip size={13} className="text-ink-faint" />
          {t('addFiles')}
        </button>
      )}
      {collapsed.expandMenuVisible && (
        <AddMenuExpandItem
          expanded={expanded}
          className={item}
          onClick={() => {
            onClose();
            onExpand();
          }}
        />
      )}
      <Tip content={blockedHint} disabled={!blockedHint}>
        <button onClick={() => onOpenControl('browser')} className={item + blockedCls}>
          <Globe size={13} className="text-ink-faint" />
          {t('browserControl')}
        </button>
      </Tip>
      <Tip content={blockedHint} disabled={!blockedHint}>
        <button onClick={() => onOpenControl('computer')} className={item + blockedCls}>
          <Monitor size={13} className="text-ink-faint" />
          {t('computerControl')}
        </button>
      </Tip>

      {antigravitySwitch}

      {collapsed.hasAnyCollapsed && (
        <>
          <div className="my-1 border-t border-line" />

          {collapsed.planVisible && (
            <Tip content={!planSupported ? t('planUnsupportedDsh') : undefined} disabled={planSupported}>
              <button
                onClick={() => {
                  onClose();
                  onTogglePlan?.();
                }}
                disabled={!planSupported}
                className={`${item} justify-between ${!planSupported ? 'opacity-45 cursor-not-allowed' : ''}`}
              >
                <span className="flex items-center gap-2">
                  <ClipboardList size={13} className={isPlan ? 'text-accent' : 'text-ink-faint'} />
                  <span>{t('modePlan')}</span>
                </span>
                {isPlan && (
                  <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                    ON
                  </span>
                )}
              </button>
            </Tip>
          )}

          {collapsed.permCollapsedVisible && (
            <button onClick={permCycle} className={`${item} justify-between`}>
              <span className="flex items-center gap-2">
                <CurrentPermIcon size={13} className={PERM_ICON_TINTS[permCurrent]} />
                <span>{t('permission')}</span>
              </span>
              <span className="text-[11px] font-medium text-ink-soft">
                {t(PERM_LABEL_KEYS[permCurrent])}
              </span>
            </button>
          )}

          {collapsed.swarmCollapsedVisible && (
            <button
              onClick={() => {
                onClose();
                onToggleSwarm();
              }}
              className={`${item} justify-between`}
            >
              <span className="flex items-center gap-2">
                <Zap size={13} className={swarmOn ? 'text-accent' : 'text-ink-faint'} fill={swarmOn ? 'currentColor' : 'none'} />
                <span>Swarm</span>
              </span>
              {swarmOn && (
                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  ON
                </span>
              )}
            </button>
          )}

          {collapsed.towerCollapsedVisible && towerItem}

          {collapsed.raceCollapsedVisible && (
            <button
              onClick={() => {
                onClose();
                onHandleRace();
              }}
              className={`${item} justify-between`}
            >
              <span className="flex items-center gap-2">
                <RaceHorse size={14} className={raceRunning ? 'text-accent' : 'text-ink-faint'} />
                <span>{t('composerRaceMenu')}</span>
              </span>
              {raceRunning ? (
                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  {t('statusRunning')}
                </span>
              ) : unfinishedRacesCount > 0 ? (
                <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                  {t('interrupted')}
                </span>
              ) : null}
            </button>
          )}

          {collapsed.xagentCollapsedVisible && (
            <button
              onClick={() => {
                onClose();
                onOpenXAgent?.();
              }}
              className={`${item} justify-between`}
            >
              <span className="flex items-center gap-2">
                <Bot size={13} className={xagentOn ? 'text-accent' : 'text-ink-faint'} />
                <span>{t('xagentTitle')}</span>
              </span>
              {xagentOn && xagentSummary && (
                <span className="max-w-[96px] truncate rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  {xagentSummary}
                </span>
              )}
            </button>
          )}

          {collapsed.goalCollapsedVisible && (
            <button
              onClick={() => {
                onClose();
                onToggleGoal?.();
              }}
              disabled={!goalEditable}
              className={`${item} justify-between disabled:cursor-not-allowed disabled:opacity-55`}
            >
              <span className="flex items-center gap-2">
                <Target size={13} className={goalOn ? 'text-accent' : 'text-ink-faint'} />
                <span>{t('goalSet')}</span>
              </span>
              {goalOn && (
                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  ON
                </span>
              )}
            </button>
          )}
        </>
      )}
    </>
  );
}
