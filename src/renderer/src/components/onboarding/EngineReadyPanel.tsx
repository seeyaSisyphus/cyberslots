/**
 * EngineReadyPanel — 引擎就绪检查面板（04-48）：
 *  - 接入 `useEngineConfigsSnapshot()` + `@shared/onboarding` 区分三态：
 *    `ready`（CLI + 凭据就绪）/ `needs-auth`（已装 CLI 待登录或配置）/ `missing`（未检测到）
 *  - `mode="adaptive"`（默认）：至少有 1 个就绪引擎时居中展示就绪引擎徽章与待配置引擎，
 *    把未检测到引擎折叠进可展开抽屉以控制首屏高度；0 个就绪时展开可交互手风琴指引
 *  - 任意未就绪/已安装引擎行可点击展开：展示对应安装命令、登录/初始化命令（可一键复制）、
 *    本地配置路径提示，以及直达「设置 → 对应引擎页」的深链按钮
 */

import { useState } from 'react';
import { Check, ChevronDown, Copy, RotateCcw, Settings2, Terminal, TriangleAlert, X } from 'lucide-react';

import {
  resolveOnboardingInstallCmd,
  summarizeOnboardingEngines,
  type OnboardingEngineEntry,
} from '@shared/onboarding';
import type { EngineId } from '@shared/types';
import { engineHintTooltip, useT } from '../../i18n';
import { useCopyFeedback } from '../../hooks/useCopyFeedback';
import { useChatStore } from '../../store/chatStore';
import { useEngineConfigsSnapshot } from '../../store/engineConfigsSnapshot';
import { BrandSpinner } from '../brand';
import { EngineIcon, ENGINE_LABELS, useEngineOrder } from '../EngineIcon';

interface EngineReadyPanelProps {
  /** adaptive: ≥1 个就绪引擎时折叠未检测到引擎；full: 全部列出。 */
  mode?: 'adaptive' | 'full';
  /** 跳转到设置页前的回调（WelcomeOverlay 用于收起遮罩并记录完成状态）。 */
  onBeforeNavigate?: () => void;
}

function detectPlatform(): string | undefined {
  if (typeof window !== 'undefined' && window.cyberslots?.platform) {
    return window.cyberslots.platform;
  }
  if (typeof navigator !== 'undefined' && /win/i.test(navigator.userAgent ?? '')) {
    return 'win32';
  }
  return undefined;
}

export default function EngineReadyPanel({
  mode = 'adaptive',
  onBeforeNavigate,
}: EngineReadyPanelProps): JSX.Element {
  const t = useT();
  const availability = useChatStore((s) => s.engineAvailability);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const openSettings = useChatStore((s) => s.openSettings);
  const snap = useEngineConfigsSnapshot();
  const engineOrder = useEngineOrder();

  const [probing, setProbing] = useState(false);
  const [expandedId, setExpandedId] = useState<EngineId | null>(null);
  const [showMissing, setShowMissing] = useState(false);
  const { isCopied, copy } = useCopyFeedback();

  const summary = summarizeOnboardingEngines(engineOrder, availability, snap);
  const platform = detectPlatform();
  const isFastPath = mode === 'adaptive' && !summary.checking && summary.ready.length > 0;

  const reprobe = async (): Promise<void> => {
    if (probing) return;
    setProbing(true);
    try {
      await refreshEngineConfigs(true);
    } catch {
      // 主进程忙/异常：保留现有探测结果，面板照常可用。
    }
    setProbing(false);
  };

  const goEngineSettings = (id: EngineId): void => {
    onBeforeNavigate?.();
    openSettings({ engine: id });
  };

  const toggleExpand = (id: EngineId): void => {
    setExpandedId((cur) => (cur === id ? null : id));
  };

  const renderStatusBadge = (entry: OnboardingEngineEntry): JSX.Element => {
    if (entry.status === 'checking') {
      return (
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-ink-faint">
          <BrandSpinner size={12} color="var(--accent)" /> {t('onboardingEngineChecking')}
        </span>
      );
    }
    if (entry.status === 'ready') {
      return (
        <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-accent">
          <Check size={13} />
          {entry.version ? `v${entry.version} · ` : ''}
          {t('onboardingEngineReady')}
        </span>
      );
    }
    if (entry.status === 'needs-auth') {
      return (
        <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-warn">
          <TriangleAlert size={13} />
          {entry.version ? `v${entry.version} · ` : ''}
          {t('onboardingEngineNeedsAuth')}
        </span>
      );
    }
    return (
      <span className="flex shrink-0 items-center gap-1 text-[11px] text-ink-faint">
        <X size={13} /> {t('onboardingEngineMissing')}
      </span>
    );
  };

  const renderAccordionRow = (entry: OnboardingEngineEntry): JSX.Element => {
    const { id, spec, status } = entry;
    const expanded = expandedId === id;
    const installCmd = resolveOnboardingInstallCmd(spec, platform);
    const installCopyKey = `${id}:install`;
    const loginCopyKey = `${id}:login`;

    return (
      <div key={id} data-testid={`engine-row-${id}`} className="border-b border-line last:border-b-0">
        <button
          type="button"
          onClick={() => toggleExpand(id)}
          aria-expanded={expanded}
          className="flex w-full items-center gap-2.5 px-4 py-2 text-left transition hover:bg-bg-hover/60"
        >
          <EngineIcon engine={id} size={15} />
          <span className="w-24 shrink-0 text-[12.5px] font-medium text-ink">{ENGINE_LABELS[id]}</span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{engineHintTooltip(t, id)}</span>
          {renderStatusBadge(entry)}
          {!summary.checking && (
            <ChevronDown
              size={13}
              className={`shrink-0 text-ink-faint transition-transform duration-150 ${expanded ? 'rotate-180 text-ink' : ''}`}
            />
          )}
        </button>

        {expanded && !summary.checking && (
          <div className="space-y-2 border-t border-line/60 bg-bg/50 px-4 py-3 text-[11.5px]">
            {status === 'needs-auth' && (
              <div className="flex items-center gap-1.5 text-warn">
                <TriangleAlert size={12} className="shrink-0" />
                <span>{t('onboardingNeedsAuthHint')}</span>
              </div>
            )}

            {installCmd ? (
              <div className="flex items-center gap-2">
                <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('onboardingInstallCmdLabel')}</span>
                <code className="min-w-0 flex-1 truncate rounded-md border border-line/70 bg-bg-input px-2.5 py-1 font-mono text-[11px] text-ink">
                  {installCmd}
                </code>
                <button
                  type="button"
                  onClick={() => void copy(installCmd, installCopyKey)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-bg-input px-2 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {isCopied(installCopyKey) ? <Check size={11} className="text-accent" /> : <Copy size={11} />}
                  <span>{isCopied(installCopyKey) ? t('onboardingCopiedCmd') : t('onboardingCopyCmd')}</span>
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                <Terminal size={12} className="shrink-0" />
                <span>{t('onboardingNativeBinaryHint')}</span>
              </div>
            )}

            {spec.loginCmd && (
              <div className="flex items-center gap-2">
                <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('onboardingLoginCmdLabel')}</span>
                <code className="min-w-0 flex-1 truncate rounded-md border border-line/70 bg-bg-input px-2.5 py-1 font-mono text-[11px] text-ink">
                  {spec.loginCmd}
                </code>
                <button
                  type="button"
                  onClick={() => void copy(spec.loginCmd!, loginCopyKey)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-bg-input px-2 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {isCopied(loginCopyKey) ? <Check size={11} className="text-accent" /> : <Copy size={11} />}
                  <span>{isCopied(loginCopyKey) ? t('onboardingCopiedCmd') : t('onboardingCopyCmd')}</span>
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                <span>{t('onboardingConfigDirLabel')}:</span>
                <code className="rounded bg-bg-input px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft">
                  {spec.configHint}
                </code>
              </div>
              <button
                type="button"
                onClick={() => goEngineSettings(id)}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink-soft transition hover:border-accent/40 hover:bg-bg-hover hover:text-ink"
              >
                <Settings2 size={11} />
                <span>{t('onboardingGoEngineSettings')}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  // 分组排序：ready → needs-auth → missing（各组内保持 engineOrder 顺序）
  const orderedEntries = isFastPath
    ? [
        ...summary.entries.filter((e) => e.status === 'needs-auth'),
        ...(showMissing ? summary.entries.filter((e) => e.status === 'missing') : []),
      ]
    : [
        ...summary.entries.filter((e) => e.status === 'ready'),
        ...summary.entries.filter((e) => e.status === 'needs-auth'),
        ...summary.entries.filter((e) => e.status === 'missing'),
        ...summary.entries.filter((e) => e.status === 'checking'),
      ];

  const readyEntries = summary.entries.filter((e) => e.status === 'ready');

  return (
    <div className="w-full space-y-2.5">
      {isFastPath && (
        <div
          data-testid="onboarding-ready-strip"
          className="flex flex-col items-center gap-2 rounded-xl border border-line bg-bg-panel px-4 py-3 text-center"
        >
          <span className="text-[11px] font-medium text-ink-soft">
            {t('onboardingEngineReadySummary', { n: readyEntries.length })}
          </span>
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {readyEntries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => goEngineSettings(entry.id)}
                className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 px-2.5 py-1 text-[11.5px] font-medium text-ink transition hover:border-accent/60 hover:bg-accent/15"
              >
                <EngineIcon engine={entry.id} size={13} />
                <span>{ENGINE_LABELS[entry.id]}</span>
                {entry.version && <span className="font-mono text-[10px] text-ink-faint">v{entry.version}</span>}
                <Check size={11} className="text-accent" />
              </button>
            ))}
          </div>
        </div>
      )}

      {orderedEntries.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-line bg-bg-panel">
          {orderedEntries.map((entry) => renderAccordionRow(entry))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-center gap-3">
        {isFastPath && summary.missing.length > 0 && (
          <button
            type="button"
            data-testid="onboarding-toggle-missing"
            onClick={() => setShowMissing((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronDown
              size={13}
              className={`transition-transform duration-150 ${showMissing ? 'rotate-180' : ''}`}
            />
            <span>
              {showMissing
                ? t('onboardingHideOtherEngines')
                : t('onboardingShowOtherEngines', { n: summary.missing.length })}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={() => void reprobe()}
          disabled={probing}
          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
        >
          {probing ? <BrandSpinner size={12} color="var(--accent)" /> : <RotateCcw size={12} />}
          {t('onboardingReprobe')}
        </button>
      </div>

      <p className="text-center text-[11px] leading-4 text-ink-faint">{t('onboardingEngineMissingHelp')}</p>
    </div>
  );
}
