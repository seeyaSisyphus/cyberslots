/**
 * PinSheet — 接管口令输入抽屉（半屏 dock）。
 *
 * 安全约定（与主进程 InputUnlockManager 对齐）：
 * - 口令只存内存 state，提交成功/关闭即清空；**严禁进入 dualStorage/Cookie/草稿
 *  三层持久化体系**（移动端规范 20 的持久化白名单不含本组件任何字段）。
 * - 输入类弹窗禁止 click-outside 关闭（dismissable=false，防误触丢输入）。
 * - 失败红晃（key 重挂载播 shake）+ 剩余次数；锁定倒计时纯展示（主进程强制）。
 */
import { useEffect, useState } from 'react';
import { LockKeyhole, X } from 'lucide-react';

import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';

export function PinSheet({
  open,
  busy,
  error,
  lockedUntilMs,
  onSubmit,
  onClose,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  /** 主进程锁定期截止时刻（ms）；展示剩余秒数。 */
  lockedUntilMs?: number;
  onSubmit: (pin: string) => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [pin, setPin] = useState('');
  const [errNonce, setErrNonce] = useState(0);
  const [lockLeft, setLockLeft] = useState(0);

  // 打开即清草稿（绝不残留上一次输入）。
  useEffect(() => {
    if (open) setPin('');
  }, [open]);

  // 每次新错误触发红晃 + 清空重输。
  useEffect(() => {
    if (error) {
      setErrNonce((n) => n + 1);
      setPin('');
    }
  }, [error]);

  // 锁定倒计时（秒级 tick，到期清零让输入恢复可用）。
  useEffect(() => {
    if (!lockedUntilMs) {
      setLockLeft(0);
      return;
    }
    const tick = (): void => setLockLeft(Math.max(0, Math.ceil((lockedUntilMs - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [lockedUntilMs]);

  const locked = lockLeft > 0;
  const ready = /^\d{6}$/.test(pin);

  return (
    <Sheet open={open} onClose={onClose} dismissable={false} dock>
      <div className="px-5 pb-5 pt-1">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full" style={{ background: 'color-mix(in srgb, var(--accent) 14%, transparent)', color: 'var(--accent)' }}>
            <LockKeyhole size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold" style={{ color: 'var(--ink)' }}>
              {t('livePinTitle')}
            </div>
            <div className="mt-0.5 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
              {t('livePinHint')}
            </div>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full active:bg-bg-hover"
            style={{ color: 'var(--ink-soft)' }}
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>

        <div key={errNonce} className={errNonce > 0 ? 'pin-shake' : undefined}>
          <input
            type="password"
            inputMode="numeric"
            autoComplete="off"
            autoFocus
            maxLength={6}
            value={pin}
            disabled={busy || locked}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && ready && !busy && !locked) onSubmit(pin);
            }}
            placeholder="••••••"
            className="mt-4 w-full rounded-2xl px-4 py-3 text-center font-mono text-[20px] tracking-[0.5em] outline-none"
            style={{ background: 'var(--bg-input)', color: 'var(--ink)', caretColor: 'var(--accent)' }}
          />
        </div>

        {error && (
          <div className="mt-2 text-center text-[12px]" style={{ color: locked ? 'var(--warn)' : 'var(--err)' }}>
            {locked ? t('livePinLocked', { s: lockLeft }) : error}
          </div>
        )}

        <button
          onClick={() => ready && !busy && !locked && onSubmit(pin)}
          disabled={!ready || busy || locked}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-[14px] font-semibold transition active:scale-[0.98] disabled:opacity-40"
          style={{ background: 'var(--accent)', color: '#fff' }}
        >
          {busy ? <BrandSpinner size={14} color="#fff" /> : null}
          {t('livePinSubmit')}
        </button>
      </div>
    </Sheet>
  );
}

export default PinSheet;
