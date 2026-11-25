/**
 * EngineCliUpdateDialog — 引擎 CLI 升级 / 回退确认弹窗（双模式复用同一弹窗壳）。
 *
 * 为什么每次都要确认（不像 cc-switch 只在多处安装时确认）：本动作会
 * **停掉该引擎全部进程**并执行系统级写操作（npm 全局安装、本地备份替换，或运行引擎
 * 自带更新器替换用户机器上的 CLI），属于本程序最重的写操作之一。用户有权在动手前看清四件事：
 *   ① 从哪个版本升/退到哪个版本；② 装的是哪个包 / 哪种方式；③ **动的是哪一份安装**
 *   （锚定路径）；④ 将执行的命令原文。
 *
 * 方案 A 升级提示：不再拦截未认证版本，而是在本弹窗内一步呈现温和兼容提示（同代新版中性提示、
 * 跨大版本/未知目标/曾回退离开的坏版本琥珀色提醒），点一次确认直接执行。
 *
 * 弹窗无输入框 → 允许 click-outside 关闭（项目弹窗策略）；Esc = 取消；
 * 焦点默认落在「取消」按钮（`data-autofocus`），破坏性操作绝不误放行。
 */

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpCircle, Info, RotateCcw } from 'lucide-react';

import type { EngineCliRollbackTarget, EngineCliVersionInfo, EngineId } from '@shared/types';
import { assessUpgradeCompatibility } from '@shared/engineCertification';
import { useT } from '../i18n';
import DialogFrame from './DialogFrame';
import { ENGINE_LABELS, EngineIcon } from './EngineIcon';

export type EngineCliDialogMode = 'upgrade' | 'rollback';

export function EngineCliUpdateDialog({
  open,
  mode = 'upgrade',
  info,
  from,
  confirmLabel,
  initialRollbackVersion,
  onConfirm,
  onConfirmRollback,
  onCancel,
}: {
  open: boolean;
  mode?: EngineCliDialogMode;
  info: EngineCliVersionInfo | undefined;
  from: string | undefined;
  /** 确认键文案（从失败卡「继续下载」进入时复用同一文案）。 */
  confirmLabel?: string;
  /** 失败重试时保留用户先前选中的回退目标版本。 */
  initialRollbackVersion?: string;
  onConfirm: (engine: EngineId) => void;
  onConfirmRollback?: (engine: EngineId, targetVersion: string) => void;
  onCancel: () => void;
}): JSX.Element | null {
  const t = useT();
  const targetLabelId = useId();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // 离场期间 info/confirmLabel 已置 undefined：留最后一帧内容防退场过渡闪空或闪回旧文案。
  const last = useRef<{
    info: EngineCliVersionInfo | undefined;
    from: string | undefined;
    mode: EngineCliDialogMode;
    confirmLabel: string | undefined;
  }>({ info, from, mode, confirmLabel });
  if (open) last.current = { info, from, mode, confirmLabel };

  const [selectedRollback, setSelectedRollback] = useState<string>('');
  const prevOpen = useRef(false);

  // 打开边沿或切换引擎/模式时同步复位选中项（useLayoutEffect 消除首帧闪回上次选择）。
  useLayoutEffect(() => {
    const justOpened = open && !prevOpen.current;
    prevOpen.current = open;
    if (open && mode === 'rollback' && (justOpened || selectedRollback === '')) {
      const list = info?.rollbackTargets ?? [];
      const preferred =
        initialRollbackVersion && list.some((item) => item.version === initialRollbackVersion)
          ? initialRollbackVersion
          : (list[0]?.version ?? '');
      setSelectedRollback(preferred);
    }
  }, [open, mode, info?.engine, initialRollbackVersion]);

  const view = open ? { info, from, mode, confirmLabel } : last.current;
  const target = view.info;
  const isRollback = view.mode === 'rollback';
  const isSelf = target?.updateMethod === 'self';

  const rollbackTargets: readonly EngineCliRollbackTarget[] = target?.rollbackTargets ?? [];
  const activeRollback =
    rollbackTargets.find((item) => item.version === selectedRollback) ?? rollbackTargets[0];

  // 方案 A：在升级确认弹窗内一步给出兼容提示（非阻塞）；不高于基线（below-tested）绝不谎称「高于」。
  const upgradeNotice: { tone: 'neutral' | 'warn'; text: string } | null = (() => {
    if (!target || isRollback) return null;
    if (target.rolledBackFrom && target.latest && target.rolledBackFrom === target.latest) {
      return {
        tone: 'warn',
        text: t('cliDialogRolledBackBefore', { version: target.latest }),
      };
    }
    const compat = assessUpgradeCompatibility(target.engine, view.from, target.latest);
    if (compat.tier === 'major-jump' && target.latest && compat.latestTested) {
      return {
        tone: 'warn',
        text: t('cliDialogMajorJump', { version: target.latest, tested: compat.latestTested }),
      };
    }
    if (compat.tier === 'unknown-target' && compat.latestTested) {
      return {
        tone: 'warn',
        text: t('cliDialogUnknownTarget', { tested: compat.latestTested }),
      };
    }
    if (compat.tier === 'untested-compatible' && target.latest && compat.latestTested) {
      return {
        tone: 'neutral',
        text: t('cliDialogUntestedCompatible', { version: target.latest, tested: compat.latestTested }),
      };
    }
    return null;
  })();

  const rows: Array<{ label: string; value: string; mono?: boolean }> = target
    ? isRollback
      ? [
          {
            label: t('cliDialogVersion'),
            value: `${view.from ?? '—'} → ${activeRollback?.version ?? '—'}`,
            mono: true,
          },
          {
            label: t('cliRollbackDialogMethodLabel'),
            value:
              activeRollback?.method === 'backup'
                ? t('cliRollbackDialogMethodBackup')
                : t('cliRollbackDialogMethodNpm'),
          },
          ...(activeRollback?.method !== 'backup' && target.package
            ? [
                {
                  label: t('cliDialogPackage'),
                  value: target.package,
                  mono: true,
                },
              ]
            : []),
          ...(activeRollback?.method !== 'backup' && target.registry
            ? [
                {
                  label: t('cliDialogRegistry'),
                  value: target.registry,
                  mono: true,
                },
              ]
            : []),
          {
            label: t('cliDialogTarget'),
            value:
              activeRollback?.method === 'backup'
                ? (target.anchorEntry ?? '—')
                : (target.anchorRoot ?? target.anchorEntry ?? '—'),
            mono: true,
          },
          {
            label: t('cliDialogCommand'),
            value: activeRollback?.command ?? '—',
            mono: true,
          },
        ]
      : [
          {
            label: t('cliDialogVersion'),
            value: `${view.from ?? '—'} → ${
              target.latest ?? (isSelf ? t('cliDialogLatestByUpdater') : '—')
            }`,
            mono: true,
          },
          {
            label: isSelf ? t('cliDialogUpdater') : t('cliDialogPackage'),
            // self 形态不展示 npm 包名（避免把 npm 分发误当目标）。
            value: isSelf ? t('cliDialogSelfUpdater') : (target.package ?? '—'),
            mono: true,
          },
          ...(!isSelf && target.registry
            ? [
                {
                  label: t('cliDialogRegistry'),
                  value: target.registry,
                  mono: true,
                },
              ]
            : []),
          {
            label: t('cliDialogTarget'),
            value:
              target.anchorRoot ??
              target.anchorEntry ??
              (target.channel === 'path' ? t('cliDialogTargetPath') : '—'),
            mono: true,
          },
          {
            label: t('cliDialogCommand'),
            // 主进程下发的展示命令是单一真源；旧快照没有该字段时回退 npm 拼装。
            value:
              target.updateCommand ??
              (!isSelf && target.package && target.anchorRoot
                ? `npm install -g --prefix "${target.anchorRoot}" ${target.package}@latest`
                : '—'),
            mono: true,
          },
        ]
    : [];

  return (
    <DialogFrame
      open={open}
      onClose={onCancel}
      closeOnBackdrop
      ariaLabel={isRollback ? t('cliRollbackDialogTitle') : t('cliDialogTitle')}
      className="w-[460px] rounded-2xl border border-line bg-bg p-5 shadow-2xl"
    >
      {target && (
        <>
          <div className="mb-3 flex items-center gap-2">
            {isRollback ? (
              <RotateCcw size={16} className="shrink-0 text-warn" />
            ) : (
              <ArrowUpCircle size={17} className="shrink-0 text-accent" />
            )}
            <span className="text-sm font-semibold">
              {isRollback ? t('cliRollbackDialogTitle') : t('cliDialogTitle')}
            </span>
          </div>

          <div className="mb-3 flex items-center gap-2 text-ui">
            <EngineIcon engine={target.engine} size={15} />
            <span className="font-medium">{ENGINE_LABELS[target.engine]}</span>
          </div>

          <div className="mb-3 space-y-1.5 rounded-xl border border-line bg-bg-panel px-3 py-2.5">
            {isRollback && rollbackTargets.length > 1 && (
              <div className="mb-2 border-b border-line pb-2">
                <div id={targetLabelId} className="mb-1.5 text-[11px] text-ink-faint">
                  {t('cliRollbackDialogTargetLabel')}
                </div>
                <div role="radiogroup" aria-labelledby={targetLabelId} className="space-y-1">
                  {rollbackTargets.map((item, idx) => {
                    const checked = activeRollback?.version === item.version;
                    return (
                      <button
                        key={item.version}
                        ref={(el) => {
                          radioRefs.current[idx] = el;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        tabIndex={checked ? 0 : -1}
                        onClick={() => setSelectedRollback(item.version)}
                        onKeyDown={(e) => {
                          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                          e.preventDefault();
                          const nextIdx =
                            (idx + (e.key === 'ArrowDown' ? 1 : -1) + rollbackTargets.length) %
                            rollbackTargets.length;
                          const nextItem = rollbackTargets[nextIdx];
                          if (!nextItem) return;
                          setSelectedRollback(nextItem.version);
                          radioRefs.current[nextIdx]?.focus();
                        }}
                        className={`flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[11px] transition ${
                          checked
                            ? 'border-warn/50 bg-warn/10 text-ink'
                            : 'border-transparent hover:bg-bg-hover/70 text-ink-soft'
                        }`}
                      >
                        <span
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                            checked ? 'border-warn' : 'border-ink-faint/50'
                          }`}
                        >
                          {checked && <span className="h-1.5 w-1.5 rounded-full bg-warn" />}
                        </span>
                        <span className="shrink-0 whitespace-nowrap font-mono font-medium text-ink">
                          {item.version}
                        </span>
                        <span className="min-w-0 truncate text-ink-faint">
                          {item.source === 'previous'
                            ? t('cliRollbackSourcePrevious')
                            : t('cliRollbackSourceTested')}
                        </span>
                        {item.method === 'backup' && (
                          <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-bg-hover px-1.5 py-0.5 text-[9.5px] text-ink-faint">
                            {t('cliRollbackSourceBackupTag')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {rows.map((r) => (
              <div key={r.label} className="flex items-start gap-3">
                <span className="w-[68px] shrink-0 pt-px text-[11px] text-ink-faint">{r.label}</span>
                <span className={`min-w-0 flex-1 break-all text-[11px] text-ink ${r.mono ? 'font-mono' : ''}`}>
                  {r.value}
                </span>
              </div>
            ))}
          </div>

          {/* 文字用 text-ink + 图标用 text-warn，确保浅色米色肤/纯白肤与深色肤均满足 WCAG AA 对比度。 */}
          {upgradeNotice && (
            <div
              className={`mb-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-[11px] leading-4 ${
                upgradeNotice.tone === 'warn'
                  ? 'border-warn/40 bg-warn/10 text-ink'
                  : 'border-line bg-bg-hover/50 text-ink-soft'
              }`}
            >
              {upgradeNotice.tone === 'warn' ? (
                <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />
              ) : (
                <Info size={13} className="mt-0.5 shrink-0 text-ink-faint" />
              )}
              <span className="min-w-0 flex-1">{upgradeNotice.text}</span>
            </div>
          )}

          <p className={`text-[11.5px] leading-5 text-ink-soft ${!isRollback && target.resumable ? 'mb-1' : 'mb-4'}`}>
            {isRollback
              ? t('cliRollbackDialogWarning')
              : isSelf
                ? t('cliDialogWarningSelf')
                : t('cliDialogWarning')}
          </p>
          {/* 可续传形态：明确告诉用户「中断不用从零开始」，否则慢网下没人敢点。 */}
          {!isRollback && target.resumable && (
            <p className="mb-4 text-[11px] leading-5 text-ink-faint">{t('cliDialogResumeHint')}</p>
          )}

          <div className="flex flex-col gap-2">
            {isRollback ? (
              <button
                type="button"
                disabled={!activeRollback}
                onClick={() => activeRollback && onConfirmRollback?.(target.engine, activeRollback.version)}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-warn/50 bg-warn/15 px-3 py-2 text-ui font-medium text-ink transition hover:bg-warn/25 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw size={13} className="shrink-0 text-warn" />
                <span>
                  {activeRollback
                    ? t('cliRollbackDialogConfirm', { version: activeRollback.version })
                    : t('cliRollbackDialogTitle')}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onConfirm(target.engine)}
                className="w-full rounded-xl bg-accent px-3 py-2 text-ui font-medium text-white transition hover:opacity-90"
              >
                {view.confirmLabel ?? t('cliDialogConfirm')}
              </button>
            )}
            <button
              type="button"
              data-autofocus
              onClick={onCancel}
              className="w-full rounded-xl border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
            >
              {t('cancel')}
            </button>
          </div>
        </>
      )}
    </DialogFrame>
  );
}
