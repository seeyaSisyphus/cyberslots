/**
 * EngineReadyPanel — 引擎就绪检查面板（04-48）：按 engineOrder 逐行展示
 * 各引擎的本机探测状态（chatStore.engineAvailability，null = 探测中），
 * 已装打勾、未装给「未检测到」标记与一句话简介；「重新探测」走
 * refreshEngineConfigs(true) 强刷主进程快照（force 绕过 5 分钟失败缓存）。
 * 独立组件 —— WelcomeOverlay 与 NewSessionView 全引擎未装横幅共用。
 */

import { useState } from 'react';
import { Check, RotateCcw, X } from 'lucide-react';

import { engineHintTooltip, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { EngineIcon, ENGINE_LABELS, useEngineOrder } from '../EngineIcon';

export default function EngineReadyPanel(): JSX.Element {
  const t = useT();
  const availability = useChatStore((s) => s.engineAvailability);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const engineOrder = useEngineOrder();
  // 「重新探测」在途标记：按钮转圈 + 防重入（force 直发 IPC，不走 in-flight 合并）。
  const [probing, setProbing] = useState(false);
  const reprobe = async (): Promise<void> => {
    if (probing) return;
    setProbing(true);
    try {
      await refreshEngineConfigs(true);
    } catch {
      // 主进程忙/异常：保留现有探测结果，面板照常可用（下次再探）。
    }
    setProbing(false);
  };

  return (
    <div className="w-full">
      <div className="overflow-hidden rounded-xl border border-line bg-bg-panel">
        {engineOrder.map((id) => {
          // availability 为 null 表示首拉未返回 —— 全部行显示探测中；
          // 非 null 时每行必有值（主进程整表覆盖写入）。
          const state = availability?.[id];
          return (
            <div key={id} className="flex items-center gap-2.5 border-b border-line px-4 py-2 last:border-b-0">
              <EngineIcon engine={id} size={15} />
              <span className="w-24 shrink-0 text-[12.5px] font-medium text-ink">{ENGINE_LABELS[id]}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{engineHintTooltip(t, id)}</span>
              {!availability ? (
                <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-ink-faint">
                  <BrandSpinner size={12} color="var(--accent)" /> {t('onboardingEngineChecking')}
                </span>
              ) : state ? (
                <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-accent">
                  <Check size={13} /> {t('onboardingEngineReady')}
                </span>
              ) : (
                <span className="flex shrink-0 items-center gap-1 text-[11px] text-ink-faint">
                  <X size={13} /> {t('onboardingEngineMissing')}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex items-start justify-between gap-3">
        <p className="min-w-0 flex-1 text-[11px] leading-4 text-ink-faint">{t('onboardingEngineMissingHelp')}</p>
        <button
          onClick={() => void reprobe()}
          disabled={probing}
          className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
        >
          {probing ? <BrandSpinner size={12} color="var(--accent)" /> : <RotateCcw size={12} />}
          {t('onboardingReprobe')}
        </button>
      </div>
    </div>
  );
}
