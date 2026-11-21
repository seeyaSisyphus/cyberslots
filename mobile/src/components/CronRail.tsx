/**
 * CronRail — 对话内「定时任务去向」行条（输入框上方 rails 区，桌面 CronRail 同构）。
 *
 * fork / 切引擎产生新会话时，桌面主进程在子会话 meta.cronRail 挂一份源会话绑定
 * 任务的 id 快照（成员资格冻结，行内容对这批 id 实时读取）。只要源对话仍有这批
 * 任务，行条就常驻等待表态：移动到本对话 / 复制一份 / 保持原样 —— 一次性把关：
 * 无默认动作、无倒计时、无撤销；表态即消失，源对话后续新增任务不进候选、不会
 * 重新点亮（长期可发现性交给原对话自己的 ⏰ 徽标与定时任务页的任务列表）。
 *
 * 候选资格 = 快照 id && 当前仍绑定源会话（多分支并发先到先得，由桌面主进程原子
 * 批处理保证）；候选含一次性任务时禁用「复制一份」—— 同一时刻会两侧双触发。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowRightLeft, CalendarClock, Copy, Hand, X } from 'lucide-react';

import type { CronRailDecision, CronRailState, RemoteCronTask } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { BrandSpinner } from './BrandSpinner';
import { RailHeaderRow, RailShell } from './RailRow';
import { Sheet } from './Sheet';
import { engineDisplayLabel } from '@shared/types';
import { cronTaskHasNoSchedule, describeCrons, describeOnce } from './cron/cronFmt';

export interface CronRailView {
  /** rail 状态本体（源会话 + 成员快照）。 */
  rail: CronRailState;
  /** 快照 id 里当前仍绑定源会话的任务（实时状态：改名/停用/删除跟随）。 */
  tasks: RemoteCronTask[];
}

/** 行条可见性（SessionPage 参与 rails 容器空壳守卫）：未表态 + 候选实时存在。 */
export function useCronRailView(sessionId: string): CronRailView | null {
  const rail = useRemoteStore((s) => s.sessions.find((m) => m.id === sessionId)?.cronRail);
  const crons = useRemoteStore((s) => s.crons);
  return useMemo(() => {
    if (!rail || rail.decision) return null;
    const tasks = rail.taskIds
      .map((id) => crons.find((c) => c.id === id))
      .filter((x): x is RemoteCronTask => !!x && x.sessionId === rail.from);
    return tasks.length ? { rail, tasks } : null;
  }, [rail, crons]);
}

/**
 * 输入框上方行条：单行纯触发器（同 WorktreeMergeBar/LiveScreenPill 范式：px-3 py-1、
 * 20px 定宽居中图标槽 + gap-1.5），整行点按呼起「定时任务去向」抽屉。
 */
export function CronRail({
  sessionId,
  separator = false,
  onSheetVisibilityChange,
}: {
  sessionId: string;
  separator?: boolean;
  /** 抽屉/ drain 期可见性上抛，保证 RailStack 不会在表态后提前卸载本组件。 */
  onSheetVisibilityChange?: (visible: boolean) => void;
}): JSX.Element | null {
  const t = useT();
  const view = useCronRailView(sessionId);
  const [open, setOpen] = useState(false);
  // 表态成功后候选即消失（view → null）：行条立即收掉，抽屉则借 drain 窗口把离场
  // 动画播完，避免点完动作整层硬切闪没（Sheet 的离场由它自己的状态机接管）。
  const [draining, setDraining] = useState(false);
  const cacheRef = useRef<CronRailView | null>(null);
  const drainTimerRef = useRef<number>(0);
  const previousSessionRef = useRef(sessionId);
  useEffect(() => {
    if (previousSessionRef.current === sessionId) return;
    previousSessionRef.current = sessionId;
    window.clearTimeout(drainTimerRef.current);
    setOpen(false);
    setDraining(false);
    cacheRef.current = null;
  }, [sessionId]);
  useEffect(() => {
    if (view) cacheRef.current = view;
  }, [view]);
  useEffect(() => {
    onSheetVisibilityChange?.(open || draining);
  }, [open, draining, onSheetVisibilityChange]);
  useEffect(() => () => onSheetVisibilityChange?.(false), [onSheetVisibilityChange]);

  useEffect(() => () => window.clearTimeout(drainTimerRef.current), []);

  const finishDrain = (): void => {
    setDraining(true);
    window.clearTimeout(drainTimerRef.current);
    drainTimerRef.current = window.setTimeout(() => setDraining(false), 420);
  };
  useEffect(() => {
    // 候选被外部删除或被其他分支取走时，与用户表态一样走 drain，别留过期抽屉。
    if (!view && open && !draining) {
      setOpen(false);
      finishDrain();
    }
  }, [view, open, draining]);

  const shown = view ?? ((open || draining) ? cacheRef.current : null);
  if (!view && !shown) return null;

  return (
    <>
      {view && (
        <RailShell separator={separator}>
          <RailHeaderRow
            icon={<CalendarClock size={12} style={{ color: 'var(--accent)' }} />}
            title={t('cronRailTitle', { n: view.tasks.length })}
            summary={view.tasks.map((x) => x.name).join(' · ')}
            trailing={
              <span className="shrink-0 font-medium" style={{ color: 'var(--accent)' }}>
                {t('cronRailAct')}
              </span>
            }
            onClick={() => {
              haptics.impact('light');
              setOpen(true);
            }}
          />
        </RailShell>
      )}
      {shown && (
        <CronRailSheet
          sessionId={sessionId}
          view={shown}
          open={open}
          onClose={() => setOpen(false)}
          onResolved={finishDrain}
        />
      )}
    </>
  );
}

/** 去向按钮：三档层级（实心主按钮 / 描边次按钮 / 无框第三选择）。刻意去掉图标
 *  方块与右侧箭头 —— 那是任务卡片与「点进去看」的视觉语言，会和上方任务清单
 *  混淆，也会让立即生���的动作看起来像导航项。 */
function ActionRow({
  icon,
  title,
  hint,
  variant = 'secondary',
  warn = false,
  disabled = false,
  busy = false,
  onClick,
}: {
  icon: JSX.Element;
  title: string;
  hint: string;
  variant?: 'primary' | 'secondary' | 'ghost';
  warn?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
}): JSX.Element {
  const isPrimary = variant === 'primary';
  const titleColor = isPrimary ? '#fff' : variant === 'ghost' ? 'var(--ink-soft)' : 'var(--ink)';
  const hintColor = isPrimary ? 'rgba(255,255,255,0.82)' : warn ? 'var(--warn)' : 'var(--ink-faint)';
  const surface: CSSProperties = isPrimary
    ? { background: 'var(--accent)', border: '1px solid var(--accent)' }
    : variant === 'secondary'
      ? { background: 'transparent', border: '1px solid var(--line)' }
      : { background: 'color-mix(in srgb, var(--bg-active) 65%, transparent)', border: '1px solid transparent' };
  return (
    <button
      type="button"
      disabled={disabled || busy}
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-2xl px-4 py-3 text-left transition active:opacity-85 disabled:opacity-45"
      style={surface}
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center" style={{ color: titleColor }}>
        {busy ? <BrandSpinner size={14} color={isPrimary ? '#fff' : 'var(--accent)'} /> : icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-semibold" style={{ color: titleColor }}>
          {title}
        </span>
        <span className="mt-0.5 block text-[11.5px] leading-[16px]" style={{ color: hintColor }}>
          {hint}
        </span>
      </span>
    </button>
  );
}

/** 「定时任务去向」抽屉：候选清单 + 三个去向动作（桌面同源语义，主进程原子处理）。 */
function CronRailSheet({
  sessionId,
  view,
  open,
  onClose,
  onResolved,
}: {
  sessionId: string;
  view: CronRailView;
  open: boolean;
  onClose: () => void;
  onResolved: () => void;
}): JSX.Element {
  const t = useT();
  const lang = useI18nStore((s) => s.locale);
  const target = useRemoteStore((s) => s.sessions.find((m) => m.id === sessionId));
  const source = useRemoteStore((s) => s.sessions.find((m) => m.id === view.rail.from));
  const actCronRail = useRemoteStore((s) => s.actCronRail);
  const showToast = useRemoteStore((s) => s.showToast);
  const [busy, setBusy] = useState<CronRailDecision | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useBackIntercept(open, onClose, { modal: 'cron-rail' });

  // 一次性任务不参与复制：同一时刻会双份触发（已到期未触发的还会双份补跑）。
  const copyBlocked = view.tasks.some((x) => x.onceAt != null);
  const engineChanged = !!target && !!source && target.engine !== source.engine;
  const engineName = target ? engineDisplayLabel(target.engine) : '';

  const act = (decision: CronRailDecision): void => {
    if (busy) return;
    haptics.impact('light');
    setBusy(decision);
    setNotice(null);
    void actCronRail(sessionId, decision)
      .then((r) => {
        if (!r.resolved) {
          // 部分成功：执行中的任务留在源会话，行条继续挂着等下次（抽屉留在原地说明原因）。
          const running = r.skipped.filter((x) => x.reason === 'running').length;
          setNotice(
            running > 0
              ? t('cronRailRunningLeft', { n: running })
              : t('cronRailLeft', { n: r.remaining.length }),
          );
          return;
        }
        haptics.notification('success');
        if (decision === 'move') showToast(t('cronRailMovedToast', { n: r.applied.length }));
        else if (decision === 'copy') showToast(t('cronRailCopiedToast', { n: r.applied.length }));
        else showToast(t('cronRailKeepToast'));
        onClose();
        onResolved();
      })
      .catch(() => {
        haptics.notification('error');
        showToast(t('cronRailFailed'));
        setNotice(t('cronRailFailed'));
      })
      .finally(() => setBusy(null));
  };

  return (
    <Sheet open={open} onClose={onClose} dock dismissable portal cardClassName="px-4 pb-4 pt-3.5">
      <div className="flex shrink-0 items-center gap-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full" style={{ background: 'color-mix(in srgb, var(--accent) 15%, transparent)', color: 'var(--accent)' }}>
          <CalendarClock size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold" style={{ color: 'var(--ink)' }}>
            {t('cronRailSheetTitle')}
          </div>
          <div className="mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
            {t('cronRailSheetSub', { n: view.tasks.length })}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover"
          style={{ color: 'var(--ink-faint)' }}
        >
          <X size={16} />
        </button>
      </div>

      {/* 候选清单（信息区）：扁平列表 + 极淡底色、无描边 —— 与下方三个去向按钮
          刻意拉开层级，避免「任务条和按钮长得一样」。 */}
      <div className="mt-3.5 rounded-xl" style={{ background: 'color-mix(in srgb, var(--bg-panel) 60%, transparent)' }}>
        <div className="max-h-[38vh] min-h-0 overflow-y-auto px-2.5 py-0.5">
          {/* 行左内边距 0.5：任务行图标槽(20px)+gap 与标题行图标槽(28px)+gap 同轴，
              任务名与「定时任务去向」标题严格左对齐 */}
          {view.tasks.map((task, idx) => {
            // 无触发计划的任务：enabled 启停对它无作用（主进程 tick 永不命中），
            // 状态点与徽标按「手动」呈现，不谎报「已停用」（与列表页口径一致）。
            const noSchedule = cronTaskHasNoSchedule(task);
            return (
              <div
                key={task.id}
                className="flex items-center gap-2.5 py-2 pl-0.5 pr-1"
                style={{ borderTop: idx > 0 ? '1px solid color-mix(in srgb, var(--line) 45%, transparent)' : undefined }}
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: task.enabled || noSchedule ? 'var(--accent)' : 'var(--ink-faint)' }} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                      {task.name}
                    </span>
                    {task.onceAt != null && (
                      <span className="shrink-0 rounded-full px-1.5 text-[10px] leading-[16px]" style={{ background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)' }}>
                        {t('cronRailOnce')}
                      </span>
                    )}
                    {noSchedule && (
                      <span className="shrink-0 rounded-full px-1.5 text-[10px] leading-[16px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
                        {t('cronKindManual')}
                      </span>
                    )}
                    {!task.enabled && !noSchedule && (
                      <span className="shrink-0 rounded-full px-1.5 text-[10px] leading-[16px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
                        {task.onceAt != null && task.lastRunAt ? t('cronRailDone') : t('cronRailDisabled')}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    {task.onceAt != null
                      ? describeOnce(task.onceAt, lang)
                      : noSchedule
                        ? t('cronKindManual')
                        : describeCrons(task.crons?.length ? task.crons : [task.cron], lang)}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 去向动作：移动（主）/ 复制 / 保持原样 —— 一一写明后果，不做默认动作 */}
      <div className="mt-3 shrink-0 space-y-2">
        <ActionRow
          variant="primary"
          icon={<ArrowRightLeft size={15} />}
          title={t('cronRailMove')}
          hint={engineChanged ? t('cronRailMoveEngineHint', { engine: engineName }) : t('cronRailMoveHint')}
          busy={busy === 'move'}
          disabled={!!busy}
          onClick={() => act('move')}
        />
        <ActionRow
          variant="secondary"
          icon={<Copy size={15} />}
          title={t('cronRailCopy')}
          hint={copyBlocked ? t('cronRailCopyBlocked') : t('cronRailCopyHint')}
          warn={copyBlocked}
          busy={busy === 'copy'}
          disabled={!!busy || copyBlocked}
          onClick={() => act('copy')}
        />
        <ActionRow
          variant="ghost"
          icon={<Hand size={15} />}
          title={t('cronRailKeep')}
          hint={t('cronRailKeepHint')}
          busy={busy === 'keep'}
          disabled={!!busy}
          onClick={() => act('keep')}
        />
      </div>

      {notice && (
        <div className="mt-2 text-center text-[11.5px] leading-[16px]" style={{ color: 'var(--warn)' }}>
          {notice}
        </div>
      )}
    </Sheet>
  );
}

export default CronRail;
