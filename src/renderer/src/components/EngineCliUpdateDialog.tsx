/**
 * EngineCliUpdateDialog — 引擎 CLI 升级确认弹窗。
 *
 * 为什么每次都要确认（不像 cc-switch 只在多处安装时确认）：本动作会
 * **停掉该引擎全部进程**并执行系统级写操作（npm 全局安装，或运行引擎自带更新器
 * 替换用户机器上的 CLI），属于本程序最重的写操作之一。用户有权在动手前看清四件事：
 *   ① 从哪个版本升到哪个版本；② 装的是哪个包 / 哪个更新器；③ **动的是哪一份安装**
 *   （锚定路径）；④ 将执行的命令原文。
 *
 * 弹窗无输入框 → 允许 click-outside 关闭（项目弹窗策略）；Esc = 取消。
 * 关闭一律按取消兑现（破坏性操作绝不误放行）。
 */

import { useRef } from 'react';
import { ArrowUpCircle } from 'lucide-react';

import type { EngineCliVersionInfo, EngineId } from '@shared/types';
import { useT } from '../i18n';
import DialogFrame from './DialogFrame';
import { ENGINE_LABELS, EngineIcon } from './EngineIcon';

export function EngineCliUpdateDialog({
  open,
  info,
  from,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  info: EngineCliVersionInfo | undefined;
  from: string | undefined;
  /** 确认键文案（从失败卡「继续下载」进入时复用同一文案）。 */
  confirmLabel?: string;
  onConfirm: (engine: EngineId) => void;
  onCancel: () => void;
}): JSX.Element | null {
  const t = useT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  // 离场期间 info 已置 undefined：留最后一帧内容防闪空。
  const last = useRef<{ info: EngineCliVersionInfo | undefined; from: string | undefined }>({ info, from });
  if (open) last.current = { info, from };
  const view = open ? { info, from } : last.current;
  const target = view.info;
  const isSelf = target?.updateMethod === 'self';

  const rows: Array<{ label: string; value: string; mono?: boolean }> = target
    ? [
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
      ariaLabel={t('cliDialogTitle')}
      className="w-[460px] rounded-2xl border border-line bg-bg p-5 shadow-2xl"
    >
      {target && (
        <>
          <div className="mb-3 flex items-center gap-2">
            <ArrowUpCircle size={17} className="shrink-0 text-accent" />
            <span className="text-sm font-semibold">{t('cliDialogTitle')}</span>
          </div>

          <div className="mb-3 flex items-center gap-2 text-ui">
            <EngineIcon engine={target.engine} size={15} />
            <span className="font-medium">{ENGINE_LABELS[target.engine]}</span>
          </div>

          <div className="mb-3 space-y-1.5 rounded-xl border border-line bg-bg-panel px-3 py-2.5">
            {rows.map((r) => (
              <div key={r.label} className="flex items-start gap-3">
                <span className="w-[68px] shrink-0 pt-px text-[11px] text-ink-faint">{r.label}</span>
                <span className={`min-w-0 flex-1 break-all text-[11px] text-ink ${r.mono ? 'font-mono' : ''}`}>
                  {r.value}
                </span>
              </div>
            ))}
          </div>

          <p className={`text-[11.5px] leading-5 text-ink-soft ${target.resumable ? 'mb-1' : 'mb-4'}`}>
            {isSelf ? t('cliDialogWarningSelf') : t('cliDialogWarning')}
          </p>
          {/* 可续传形态：明确告诉用户「中断不用从零开始」，否则慢网下没人敢点。 */}
          {target.resumable && (
            <p className="mb-4 text-[11px] leading-5 text-ink-faint">{t('cliDialogResumeHint')}</p>
          )}

          <div className="flex flex-col gap-2">
            <button
              onClick={() => onConfirm(target.engine)}
              className="w-full rounded-xl bg-accent px-3 py-2 text-ui font-medium text-white transition hover:opacity-90"
            >
              {confirmLabel ?? t('cliDialogConfirm')}
            </button>
            <button
              ref={cancelRef}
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
