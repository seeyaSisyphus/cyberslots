/**
 * SettingsAboutPane — 设置页「关于」分栏：品牌标识、动态版本与运行环境、
 * 全量已接入引擎清单（派生自共享引擎注册表）、核心能力概览与新手引导重放。
 */

import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  CircleAlert,
  Copy,
  ExternalLink,
  Flag,
  GitBranch,
  Globe,
  MessagesSquare,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Sparkles,
} from 'lucide-react';

import { compareVersions, isAppUpdateAvailable, type AppUpdateErrorCode } from '@shared/appUpdate';
import { formatBuildTime } from '@shared/dates';
import { timeAgoHuman } from '@shared/format';
import type { AppRuntimeInfo } from '@shared/ipc';
import { useT, type MsgKey } from '../i18n';
import { useAppUpdateStore } from '../store/appUpdateStore';
import { useChatStore } from '../store/chatStore';
import { BrandHero, BrandMark, BrandSpinner } from './brand';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from './EngineIcon';
import { SettingGroup, SettingInfoTip, SettingRow, Toggle } from './SettingRow';
import { Section } from './SettingsPrimitives';
import { Tip } from './Tip';

/** 手动检查失败的结构化原因 → 文案键（主进程只回码，不回用户可见字符串）。 */
const UPDATE_ERROR_KEY: Record<AppUpdateErrorCode, MsgKey> = {
  offline: 'appUpdateErrorOffline',
  rateLimited: 'appUpdateErrorRateLimited',
  http: 'appUpdateErrorHttp',
  invalidResponse: 'appUpdateErrorInvalidResponse',
  unknown: 'appUpdateErrorUnknown',
};

const ABOUT_CAPABILITIES: ReadonlyArray<{ icon: typeof Flag; titleKey: MsgKey; descKey: MsgKey }> = [
  { icon: MessagesSquare, titleKey: 'aboutCapMultiEngineTitle', descKey: 'aboutCapMultiEngineDesc' },
  { icon: Flag, titleKey: 'aboutCapRaceTitle', descKey: 'aboutCapRaceDesc' },
  { icon: Smartphone, titleKey: 'aboutCapRemoteTitle', descKey: 'aboutCapRemoteDesc' },
  { icon: Globe, titleKey: 'aboutCapBrowserDesktopTitle', descKey: 'aboutCapBrowserDesktopDesc' },
  { icon: GitBranch, titleKey: 'aboutCapGitWorktreeTitle', descKey: 'aboutCapGitWorktreeDesc' },
  { icon: Sparkles, titleKey: 'aboutCapWorkspaceToolsTitle', descKey: 'aboutCapWorkspaceToolsDesc' },
];

/** 更新操作条按钮共享样式（定高 28px 整数行盒，与同行状态指示垂直居中对齐）。 */
const UPDATE_BTN_BASE_CLS =
  'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[12px] font-medium transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60';
const UPDATE_BTN_GHOST_CLS = `${UPDATE_BTN_BASE_CLS} border border-line bg-bg text-ink-soft hover:bg-bg-hover hover:text-ink`;
const UPDATE_BTN_ACCENT_CLS = `${UPDATE_BTN_BASE_CLS} bg-accent text-white hover:opacity-90`;

const PLATFORM_LABELS: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

function formatPlatformLabel(platform: string, arch: string): string {
  const osName = PLATFORM_LABELS[platform] ?? platform;
  return arch ? `${osName} (${arch})` : osName;
}

function formatRuntimeSummary(info: AppRuntimeInfo | null): string {
  if (!info) return '';
  return [
    info.electron ? `Electron ${info.electron}` : '',
    info.chrome ? `Chromium ${info.chrome}` : '',
    info.node ? `Node ${info.node}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function AboutPane(): JSX.Element {
  const t = useT();
  const engineOrder = useEngineOrder();
  const availability = useChatStore((s) => s.engineAvailability);
  const [appInfo, setAppInfo] = useState<AppRuntimeInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  // 应用更新：主进程权威状态（App 根 init 已订阅）；本组件只读 + 转发动作。
  const updateState = useAppUpdateStore((s) => s.state);
  const checkForUpdate = useAppUpdateStore((s) => s.check);
  const setAutoCheck = useAppUpdateStore((s) => s.setAutoCheck);
  const skipVersion = useAppUpdateStore((s) => s.skip);
  const openUpdateDialog = useAppUpdateStore((s) => s.openDialog);
  const updateAvailable = updateState ? isAppUpdateAvailable(updateState) : false;
  const updateChecking = updateState?.status === 'checking';
  const updateErrorKey = updateState?.error ? UPDATE_ERROR_KEY[updateState.error] : null;
  // 跳过态只对「仍高于当前版本」的跳过项展示；用户升级后不再长期残留。
  const showSkipped =
    !updateAvailable &&
    !!updateState?.skippedVersion &&
    compareVersions(updateState.skippedVersion, updateState.currentVersion) === 1;

  useEffect(() => {
    let alive = true;
    const loader = window.cyberslots?.appInfoGet;
    if (typeof loader === 'function') {
      void loader()
        .then((info) => {
          if (alive && info && typeof info.version === 'string') setAppInfo(info);
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const fallbackVersion = typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '0.1.0';
  const version = appInfo?.version || fallbackVersion;
  const buildTime = formatBuildTime(typeof __BUILD_AT__ === 'string' ? __BUILD_AT__ : '');
  const appAuthor = typeof __APP_AUTHOR__ === 'string' && __APP_AUTHOR__ ? __APP_AUTHOR__ : 'seeyaSisyphus';
  const appLicense = typeof __APP_LICENSE__ === 'string' && __APP_LICENSE__ ? __APP_LICENSE__ : 'MIT';
  const appRepoUrl =
    typeof __APP_REPO_URL__ === 'string' && __APP_REPO_URL__
      ? __APP_REPO_URL__
      : 'https://github.com/seeyaSisyphus/cyberslots';
  const repoDisplay = appRepoUrl.replace(/^https?:\/\//i, '');
  const runtimeSummary = formatRuntimeSummary(appInfo);
  const platformSummary = appInfo?.platform ? formatPlatformLabel(appInfo.platform, appInfo.arch) : '';

  const copyVersionInfo = async (): Promise<void> => {
    const lines = [
      `CyberSlots v${version}`,
      buildTime ? `Build: ${buildTime}` : '',
      runtimeSummary ? `Runtime: ${runtimeSummary}` : '',
      platformSummary ? `Platform: ${platformSummary}` : '',
      `Engines (${engineOrder.length}): ${engineOrder.map((id) => ENGINE_LABELS[id]).join(', ')}`,
    ].filter(Boolean);
    try {
      await navigator.clipboard?.writeText(lines.join('\n'));
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard unavailable in restricted headless contexts; fail silently without throwing.
    }
  };

  return (
    <div className="space-y-7 text-ui text-ink-soft">
      {/* 品牌头部卡：完整拉霸仪式动效 + 定位文案 + 快捷入口 + 紧邻同排的应用更新条 */}
      <div className="divide-y divide-line/60 overflow-clip rounded-xl border border-line bg-bg-panel">
        <div
          data-settings-row
          className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-start sm:gap-5"
        >
          <div className="flex shrink-0 items-center justify-center rounded-xl border border-line/70 bg-bg p-2">
            <BrandHero size={68} />
          </div>
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <BrandMark size={20} className="shrink-0 text-accent" />
              <span className="text-lg font-semibold leading-6 text-ink">{t('aboutTitle')}</span>
              <span
                data-testid="about-version-badge"
                className="rounded-full border border-line bg-bg px-2 py-0.5 font-mono text-[11px] font-medium text-ink-soft"
              >
                v{version}
              </span>
              <span className="rounded-full border border-line/70 bg-bg px-2 py-0.5 font-mono text-[10.5px] text-ink-faint">
                {appLicense}
              </span>
            </div>
            <p className="text-ui leading-5 text-ink-soft">{t('aboutText')}</p>
            {/* 重看新手引导（04-48）：重开欢迎层并强刷引擎探测（force 绕过 TTL 缓存）。
                不预清 onboardingCompleted —— 关闭欢迎层时幂等重写已完成标记。 */}
            <div className="flex flex-wrap items-center gap-2 pt-1.5">
              <button
                type="button"
                onClick={() => {
                  void useChatStore
                    .getState()
                    .refreshEngineConfigs(true)
                    .catch(() => undefined);
                  useChatStore.getState().closeShellView('settings');
                  useChatStore.setState({ onboardingOpen: true });
                }}
                className="flex items-center gap-1.5 rounded-lg border border-line bg-bg px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <RotateCcw size={13} />
                {t('onboardingReplay')}
              </button>
              <button
                type="button"
                onClick={() => void copyVersionInfo()}
                className="flex items-center gap-1.5 rounded-lg border border-line bg-bg px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {copied ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
                {copied ? t('aboutCopied') : t('aboutCopyInfo')}
              </button>
              <a
                href={appRepoUrl}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1.5 rounded-lg border border-line bg-bg px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <ExternalLink size={13} />
                GitHub
              </a>
            </div>
          </div>
        </div>

        {/* 统一应用更新条：检查按钮、后续动作、检查结果与自动检查开关集中一处，消除「顶端点按钮、底部看结果」的视线断裂。 */}
        <div
          role="region"
          aria-label={t('appUpdateRowLabel')}
          data-settings-row
          data-settings-hint={t('appUpdateAutoCheckHint')}
          data-about-update-strip
          className="group/row flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 bg-bg/45 px-5 py-3"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {updateAvailable && (
                <button
                  type="button"
                  data-about-view-update
                  onClick={openUpdateDialog}
                  className={UPDATE_BTN_ACCENT_CLS}
                >
                  {t('appUpdateViewUpdate')}
                </button>
              )}
              {showSkipped && (
                <button
                  type="button"
                  data-about-unskip
                  onClick={() => void skipVersion(null)}
                  className={UPDATE_BTN_GHOST_CLS}
                >
                  {t('appUpdateUnskip')}
                </button>
              )}
              {!updateChecking && (updateState?.status === 'error' || (updateAvailable && updateErrorKey)) ? (
                <button
                  type="button"
                  data-about-retry
                  onClick={() => void checkForUpdate()}
                  className={UPDATE_BTN_GHOST_CLS}
                >
                  <RefreshCw size={13} />
                  {t('appUpdateRetry')}
                </button>
              ) : (
                <button
                  type="button"
                  data-about-check-update
                  disabled={updateChecking}
                  onClick={() => void checkForUpdate()}
                  className={UPDATE_BTN_GHOST_CLS}
                >
                  {updateChecking ? <BrandSpinner size={13} /> : <RefreshCw size={13} />}
                  {updateChecking ? t('appUpdateChecking') : t('appUpdateCheckNow')}
                </button>
              )}
            </div>

            {/* 应用更新状态如实呈现（未检查 / 检查中 / 有新版 / 失败 / 已跳过），不伪造成功；紧邻按钮展示。 */}
            <div
              data-about-update-status
              aria-live="polite"
              className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] leading-5 text-ink-soft"
            >
              {updateAvailable ? (
                <>
                  <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-accent/10 px-2 text-[11px] font-medium text-accent">
                    <ArrowUpCircle size={12} className="shrink-0" />
                    {t('appUpdateTitle')} v{updateState?.release?.version}
                  </span>
                  {/* 已知新版时手动检查失败也要如实报出，不能被新版胶囊吞掉。 */}
                  {!updateChecking && updateErrorKey && (
                    <span className="inline-flex items-start gap-1 text-err">
                      <CircleAlert size={13} className="mt-[3.5px] shrink-0" />
                      <span>{t('appUpdateCheckFailedReason', { reason: t(updateErrorKey) })}</span>
                    </span>
                  )}
                </>
              ) : updateChecking ? (
                showSkipped ? (
                  <span className="inline-flex items-center gap-1.5 text-ink-faint">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-faint" />
                    <span>{t('appUpdateSkipped', { version: updateState?.skippedVersion ?? '' })}</span>
                  </span>
                ) : updateState?.lastCheckedAt ? (
                  <span className="text-ink-faint">
                    {t('appUpdateLastChecked', { time: timeAgoHuman(updateState.lastCheckedAt, t) })}
                  </span>
                ) : null
              ) : updateState?.status === 'error' ? (
                <span className="inline-flex items-start gap-1 text-err">
                  <CircleAlert size={13} className="mt-[3.5px] shrink-0" />
                  <span>{t('appUpdateCheckFailedReason', { reason: t(UPDATE_ERROR_KEY[updateState.error ?? 'unknown']) })}</span>
                </span>
              ) : showSkipped ? (
                <span className="inline-flex items-center gap-1.5 text-ink-soft">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-faint" />
                  <span>{t('appUpdateSkipped', { version: updateState?.skippedVersion ?? '' })}</span>
                </span>
              ) : updateState?.lastCheckedAt ? (
                <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className="inline-flex items-center gap-1 whitespace-nowrap text-ink">
                    <CheckCircle2 size={13} className="shrink-0 text-ok" />
                    <span>{t('appUpdateUpToDate')}</span>
                  </span>
                  <span className="text-ink-faint">
                    · {t('appUpdateLastChecked', { time: timeAgoHuman(updateState.lastCheckedAt, t) })}
                  </span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-ink-faint">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-faint/45" />
                  <span>{t('appUpdateNeverChecked')}</span>
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <SettingInfoTip content={t('appUpdateAutoCheckHint')} side="top" align="end" />
            <span className="whitespace-nowrap text-[12px] leading-5 text-ink-soft">
              {t('appUpdateAutoCheck')}
            </span>
            <Toggle
              checked={updateState?.autoCheck ?? true}
              onChange={(v) => void setAutoCheck(v)}
              ariaLabel={t('appUpdateAutoCheck')}
            />
          </div>
        </div>
      </div>

      {/* 全量引擎支持矩阵（动态派生自注册表顺序） */}
      <Section title={t('aboutEnginesTitle', { count: engineOrder.length })} hint={t('aboutEnginesHint')}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {engineOrder.map((id) => {
            const state = availability?.[id];
            const statusText =
              !availability || state === undefined
                ? t('onboardingEngineChecking')
                : state
                  ? t('onboardingEngineReady')
                  : t('onboardingEngineMissing');
            return (
              <div
                key={id}
                data-settings-row
                data-about-engine={id}
                className="flex items-center gap-2 rounded-xl border border-line bg-bg-panel px-3 py-2.5"
              >
                <EngineIcon engine={id} size={15} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{ENGINE_LABELS[id]}</span>
                <Tip content={statusText}>
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        state ? 'bg-accent' : 'bg-ink-faint/35'
                      }`}
                    />
                  </span>
                </Tip>
              </div>
            );
          })}
        </div>
      </Section>

      {/* 核心能力概览 */}
      <Section title={t('aboutCapabilitiesTitle')}>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {ABOUT_CAPABILITIES.map(({ icon: Icon, titleKey, descKey }) => (
            <div
              key={titleKey}
              data-settings-row
              className="flex items-start gap-3 rounded-xl border border-line bg-bg-panel px-3.5 py-3"
            >
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
                <Icon size={15} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-semibold text-ink">{t(titleKey)}</div>
                <p className="mt-0.5 text-[11.5px] leading-4 text-ink-soft">{t(descKey)}</p>
              </div>
            </div>
          ))}
        </div>
      </Section>

      {/* 版本与运行环境 */}
      <Section title={t('aboutInfoTitle')}>
        <SettingGroup>
          <SettingRow label={t('aboutVersion')}>
            <span className="font-mono text-[12px] text-ink">v{version}</span>
          </SettingRow>
          {buildTime && (
            <SettingRow label={t('aboutBuildTime')}>
              <span className="font-mono text-[12px] text-ink-soft">{buildTime}</span>
            </SettingRow>
          )}
          {runtimeSummary && (
            <SettingRow label={t('aboutRuntime')}>
              <span className="font-mono text-[12px] text-ink-soft">{runtimeSummary}</span>
            </SettingRow>
          )}
          {platformSummary && (
            <SettingRow label={t('aboutPlatform')}>
              <span className="font-mono text-[12px] text-ink-soft">{platformSummary}</span>
            </SettingRow>
          )}
          <SettingRow label={t('aboutAuthor')}>
            <span className="font-mono text-[12px] text-ink-soft">{appAuthor}</span>
          </SettingRow>
          <SettingRow label={t('aboutLicense')}>
            <span className="font-mono text-[12px] text-ink-soft">{appLicense}</span>
          </SettingRow>
          <SettingRow label={t('aboutRepository')}>
            <a
              href={appRepoUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-mono text-[12px] text-accent transition hover:underline"
            >
              <span>{repoDisplay}</span>
              <ExternalLink size={12} />
            </a>
          </SettingRow>
        </SettingGroup>
      </Section>
    </div>
  );
}
