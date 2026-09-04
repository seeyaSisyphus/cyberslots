import { useEffect, useState } from 'react';
import { Copy, Move, X } from 'lucide-react';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { useEscClose } from '../hooks/useEscClose';
import ColumnOverlay from './ColumnOverlay';

/** fork / 切引擎产生新分支时，源对话若挂着绑定定时任务 → 弹确认框：
 *  不迁移（默认）/ 复制到新对话 / 移动到新对话；20 秒未操作自动采用默认（不迁移）。 */
const DEFAULT_SECONDS = 20;

export default function CronMigrateDialog(): JSX.Element | null {
  const t = useT();
  const data = useChatStore((s) => s.cronMigrate);
  const [left, setLeft] = useState(DEFAULT_SECONDS);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!data) return;
    setLeft(DEFAULT_SECONDS);
    const timer = setTimeout(() => useChatStore.getState().closeCronMigrate(), DEFAULT_SECONDS * 1000);
    const iv = setInterval(() => setLeft((n) => Math.max(0, n - 1)), 1000);
    return () => {
      clearTimeout(timer);
      clearInterval(iv);
    };
  }, [data]);

  // Esc = 不迁移（与应用默认一致）。
  useEscClose(!!data, () => {
    if (!busy) useChatStore.getState().closeCronMigrate();
  });

  if (!data) return null;

  const close = (): void => {
    if (busy) return;
    useChatStore.getState().closeCronMigrate();
  };
  const act = (mode: 'copy' | 'move'): void => {
    if (busy) return;
    setBusy(true);
    void useChatStore.getState().migrateCron(mode);
  };

  return (
    <ColumnOverlay z="z-50" className="flex items-center justify-center bg-black/30" onClick={close}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[420px] max-w-full rounded-[24px] border border-line bg-bg p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-2 text-sm font-semibold">
            <Copy size={15} />
            {t('cronMigrateTitle')}
          </span>
          <button onClick={close} className="rounded-full p-1 text-ink-faint hover:bg-bg-hover hover:text-ink">
            <X size={16} />
          </button>
        </div>

        <p className="mt-3 text-[12.5px] leading-5 text-ink-soft">{t('cronMigrateBody', { count: data.count })}</p>

        <div className="mt-4 space-y-1.5">
          <button
            onClick={() => act('move')}
            className="flex w-full items-center gap-2 rounded-xl border border-line px-3 py-2 text-left transition hover:border-accent hover:bg-bg-hover"
          >
            <Move size={13} className="shrink-0 self-center text-accent" />
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium text-ink">{t('cronMigrateMove')}</span>
              <span className="block text-[11px] leading-4 text-ink-faint">{t('cronMigrateMoveHint')}</span>
            </span>
          </button>
          <button
            onClick={() => act('copy')}
            className="flex w-full items-center gap-2 rounded-xl border border-line px-3 py-2 text-left transition hover:border-accent hover:bg-bg-hover"
          >
            <Copy size={13} className="shrink-0 self-center text-ink-soft" />
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium text-ink">{t('cronMigrateCopy')}</span>
              <span className="block text-[11px] leading-4 text-ink-faint">{t('cronMigrateCopyHint')}</span>
            </span>
          </button>
        </div>

        <div className="mt-4 flex items-center justify-between">
          <button
            onClick={close}
            disabled={busy}
            className="rounded-full border border-line px-3.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
          >
            {t('cronMigrateNone')}
          </button>
          <span className="text-[10.5px] text-ink-faint">{t('cronMigrateCountdown', { s: left })}</span>
        </div>
      </div>
    </ColumnOverlay>
  );
}
