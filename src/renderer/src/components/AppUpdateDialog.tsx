/**
 * AppUpdateDialog — 新版本详情弹窗：更新说明 + 按当前平台推荐的下载 + 安装指引。
 *
 * 只读无输入 → 允许 click-outside 关闭；Esc = 关闭；焦点默认落「稍后提醒」
 * （`data-autofocus`，与引擎升级弹窗一致，破坏性/跳过的动作绝不误放行）。
 *
 * 更新说明来自 GitHub release body（仓库所有者可控，按不可信输入处理）：
 * 先经 `cleanReleaseNotes` 剥掉脚本 / 排版标签 / 徽章 / 下载表，再交给默认 Markdown
 * 管线（不解析原始 HTML）；链接一律 `target="_blank"`（主进程 `setWindowOpenHandler`
 * 转系统浏览器并拒绝应用内开窗），图片不渲染（外图无意义且是隐私面）。
 */

import { useEffect, useMemo, type ReactNode } from 'react';
import { ArrowUpCircle, ChevronRight, Download, ExternalLink, X } from 'lucide-react';

import {
  classifyAssets,
  cleanReleaseNotes,
  isAppUpdateAvailable,
  type AppUpdateAssetEntry,
  type AppUpdateAssetKind,
} from '@shared/appUpdate';
import { fmtBytes } from '@shared/format';
import { useT, type MsgKey } from '../i18n';
import { useAppUpdateStore } from '../store/appUpdateStore';
import DialogFrame from './DialogFrame';
import { IconButton } from './IconButton';
import { MdRender } from './MdRender';
import { Tip } from './Tip';

const KIND_LABEL_KEY: Record<AppUpdateAssetKind, MsgKey> = {
  exe: 'appUpdateKindSetup',
  zip: 'appUpdateKindPortable',
  dmg: 'appUpdateKindDmg',
  appimage: 'appUpdateKindAppImage',
  deb: 'appUpdateKindDeb',
  targz: 'appUpdateKindTarGz',
};

/** 更新说明里的外链：只渲染 http(s)，一律新窗口（主进程转系统浏览器）。 */
function ReleaseLink({ href, children }: { href?: string; children?: ReactNode }): JSX.Element {
  if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-accent hover:underline">
      {children}
    </a>
  );
}

/** 外图一律不渲染（shields 徽章等纯装饰，且会向第三方发请求）。 */
function ReleaseImage(): null {
  return null;
}

function AssetRow({
  entry,
  primary,
  onDownload,
}: {
  entry: AppUpdateAssetEntry;
  primary: boolean;
  onDownload: (url: string) => void;
}): JSX.Element {
  const t = useT();
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 text-[12px] font-medium text-ink">{t(KIND_LABEL_KEY[entry.kind])}</span>
          {primary && (
            <span className="shrink-0 rounded-md bg-accent/10 px-1.5 py-px text-[10.5px] font-medium text-accent">
              {t('appUpdateRecommended')}
            </span>
          )}
        </div>
        <Tip content={entry.asset.name} onlyOverflow>
          <span className="block truncate font-mono text-[11px] text-ink-faint">{entry.asset.name}</span>
        </Tip>
      </div>
      <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">{fmtBytes(entry.asset.size)}</span>
      <button
        type="button"
        data-app-update-asset={entry.asset.name}
        onClick={() => onDownload(entry.asset.url)}
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-accent px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
      >
        <Download size={12} />
        {t('appUpdateDownload')}
      </button>
    </div>
  );
}

export default function AppUpdateDialog(): JSX.Element | null {
  const t = useT();
  const state = useAppUpdateStore((s) => s.state);
  const dialogOpen = useAppUpdateStore((s) => s.dialogOpen);
  const closeDialog = useAppUpdateStore((s) => s.closeDialog);
  const openDownload = useAppUpdateStore((s) => s.openDownload);
  const openRelease = useAppUpdateStore((s) => s.openRelease);
  const snooze = useAppUpdateStore((s) => s.snooze);
  const skip = useAppUpdateStore((s) => s.skip);

  // 关闭走离场动画期间 state 仍在（只是 dialogOpen / available 翻 false），内容直接取 state。
  const release = state?.release ?? null;
  const host = state?.host;
  const groups = useMemo(
    () => (release && host ? classifyAssets(release.assets, host) : { recommended: [], others: [] }),
    [release, host],
  );
  const notes = useMemo(() => cleanReleaseNotes(release?.body ?? ''), [release?.body]);
  const available = state ? isAppUpdateAvailable(state) : false;

  // 因跳过 / 已升级等外部状态变化而关闭时，必须同步消费 dialogOpen：
  // 否则它留在 true，未来更高版本出现会让弹窗不请自开。
  useEffect(() => {
    if (dialogOpen && state && !available) closeDialog();
  }, [available, closeDialog, dialogOpen, state]);

  if (!state || !release) return null;
  const platform = host?.platform;
  const onDownload = (url: string): void => void openDownload(url);

  return (
    <DialogFrame
      open={dialogOpen && available}
      onClose={closeDialog}
      closeOnBackdrop
      ariaLabel={t('appUpdateTitle')}
      className="flex max-h-[calc(100vh-48px)] w-[600px] max-w-[calc(100vw-32px)] flex-col rounded-2xl border border-line bg-bg p-5 shadow-2xl"
    >
      {/* 顶栏：图标 + 标题 + 版本迁移 + 1:1 正圆关闭钮（契约 234）；无 border-b（契约 491）。 */}
      <div className="mb-3 flex shrink-0 items-center gap-2">
        <ArrowUpCircle size={17} className="shrink-0 text-accent" />
        <span className="text-sm font-semibold text-ink">{t('appUpdateTitle')}</span>
        <span className="font-mono text-[11.5px] text-ink-soft">
          {t('appUpdateVersionRange', { from: state.currentVersion, to: release.version })}
        </span>
        <IconButton
          bare
          onClick={closeDialog}
          label={t('close')}
          className="ml-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          <X size={14} />
        </IconButton>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain scroll-quiet">
        {notes ? (
          <section>
            <div className="mb-1.5 text-[11px] text-ink-faint">{t('appUpdateReleaseNotes')}</div>
            <div className="rounded-xl border border-line bg-bg-panel px-3 py-2.5">
              <MdRender text={notes} className="md-body text-[12.5px]" a={ReleaseLink} img={ReleaseImage} />
            </div>
          </section>
        ) : (
          <p className="text-[11.5px] leading-5 text-ink-soft">{t('appUpdateNoNotes')}</p>
        )}

        <section>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink-faint">{t('appUpdateDownloads')}</span>
            <button
              type="button"
              data-app-update-github
              onClick={() => void openRelease()}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-0.5 text-[11px] text-accent transition hover:bg-bg-hover"
            >
              {t('appUpdateViewOnGithub')}
              <ExternalLink size={11} />
            </button>
          </div>
          {groups.recommended.length > 0 ? (
            <div data-app-update-recommended className="divide-y divide-line/60 rounded-xl border border-line bg-bg-panel">
              {groups.recommended.map((entry, i) => (
                <AssetRow key={entry.asset.name} entry={entry} primary={i === 0} onDownload={onDownload} />
              ))}
            </div>
          ) : (
            <p className="text-[11.5px] leading-5 text-ink-soft">{t('appUpdateNoAssets')}</p>
          )}
          {groups.others.length > 0 && (
            <details className="group mt-1.5 rounded-xl border border-line bg-bg-panel">
              <summary className="flex cursor-pointer list-none items-center gap-1 px-3 py-2 text-[11.5px] text-ink-soft">
                <ChevronRight size={12} className="shrink-0 transition-transform group-open:rotate-90" />
                {t('appUpdateOtherDownloads', { n: groups.others.length })}
              </summary>
              <div data-app-update-others className="divide-y divide-line/60 border-t border-line/60">
                {groups.others.map((entry) => (
                  <AssetRow key={entry.asset.name} entry={entry} primary={false} onDownload={onDownload} />
                ))}
              </div>
            </details>
          )}
        </section>

        {platform === 'darwin' && (
          <section className="rounded-xl border border-line bg-bg-panel px-3 py-2.5">
            <div className="mb-1 text-[11px] text-ink-faint">{t('appUpdateInstallSteps')}</div>
            <ol className="list-decimal space-y-0.5 pl-4 text-[11.5px] leading-5 text-ink-soft">
              <li>{t('appUpdateMacStepMount')}</li>
              <li>{t('appUpdateMacStepReplace')}</li>
              <li>{t('appUpdateMacStepGatekeeper')}</li>
            </ol>
            <p className="mt-1.5 text-[11px] leading-4 text-ink-faint">{t('appUpdateMacPermNote')}</p>
          </section>
        )}
        {platform === 'win32' && (
          <p className="text-[11.5px] leading-5 text-ink-soft">{t('appUpdateWinHint')}</p>
        )}
        {platform === 'linux' && (
          <p className="text-[11.5px] leading-5 text-ink-soft">{t('appUpdateLinuxHint')}</p>
        )}
      </div>

      {/* 底栏：两个中性按钮；主操作是列表里的「下载」，避免出现两个主按钮。 */}
      <div className="mt-3 flex shrink-0 items-center justify-end gap-2">
        <button
          type="button"
          data-app-update-skip
          onClick={() => {
            void skip(release.version);
            closeDialog();
          }}
          className="rounded-xl border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover active:scale-[0.98]"
        >
          {t('appUpdateSkipVersion')}
        </button>
        <button
          type="button"
          data-autofocus
          data-app-update-later
          onClick={() => {
            void snooze();
            closeDialog();
          }}
          className="rounded-xl border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover active:scale-[0.98]"
        >
          {t('appUpdateLater')}
        </button>
      </div>
    </DialogFrame>
  );
}
