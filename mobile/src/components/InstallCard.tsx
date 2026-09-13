/** InstallCard — 设置页「安装到桌面」卡片：把 Chrome 的异步安装链路显式化，
 *  可一键触发时给按钮，不可用时给分步引导，杜绝「点了没反应」。 */

import { useEffect, useState } from 'react';

import { installState, requestInstall, subscribeInstall, type InstallState } from '../install';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';

export function InstallCard(): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const [state, setState] = useState<InstallState>(() => installState());
  const [busy, setBusy] = useState(false);

  useEffect(() => subscribeInstall(() => setState(installState())), []);

  const onInstall = (): void => {
    if (busy) return;
    setBusy(true);
    // 必须在用户手势内直接调用 prompt()，不能先 await 其它异步动作
    void requestInstall()
      .then((outcome) => {
        if (outcome === 'accepted') showToast(t('installSubmittedToast'));
        else if (outcome === 'dismissed') showToast(t('installDismissedToast'));
        else showToast(t('installUnavailableToast'));
      })
      .finally(() => {
        setBusy(false);
        setState(installState());
      });
  };

  const statusText =
    state === 'installed' ? t('installStatusInstalled') : state === 'ready' ? t('installStatusReady') : t('installStatusManual');

  return (
    <div className="mt-4 rounded-2xl bg-bg-panel/75 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">{t('installTitle')}</span>
        <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          {statusText}
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        {state === 'installed' ? t('installInstalledHint') : state === 'ready' ? t('installReadyHint') : t('installManualHint')}
      </p>
      {state === 'ready' && (
        <button
          onClick={onInstall}
          disabled={busy}
          className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-[12.5px] font-medium text-white transition active:scale-[0.99]"
          style={{ background: 'var(--accent)', opacity: busy ? 0.55 : 1 }}
        >
          {busy && <BrandSpinner size={12} color="#fff" />}
          {busy ? t('installBtnPending') : t('installBtn')}
        </button>
      )}
      {state === 'manual' && (
        <p
          className="mt-2 rounded-xl px-2.5 py-2 text-[11px] leading-relaxed"
          style={{ background: 'color-mix(in srgb, var(--ink) 4%, transparent)', color: 'var(--ink-soft)' }}
        >
          {t('installManualTip')}
        </p>
      )}
    </div>
  );
}
