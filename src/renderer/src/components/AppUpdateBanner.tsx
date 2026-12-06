/**
 * AppUpdateBanner — 检测到新版本时的程序内公告卡（顶部居中，与 Toast 同区）。
 *
 * 非模态、不抢焦点：只占顶部通知位（`topOverlayStore` 单槽仲裁，优先级最低），
 * 30 秒后自动收起成标题栏徽标；悬停期间不倒数。决策只有三个 —— 立即下载 / 稍后提醒 /
 * 跳过此版本，另有「查看详情」打开 AppUpdateDialog。
 *
 * 水平位置：居中于**内容列**。右侧内置浏览器 Dock 是主进程原生 `WebContentsView`，
 * DOM 画不到它上面 —— 卡片按 `[data-web-dock-placeholder]` 左缘收窄水平范围，
 * 避免窄窗 + 宽 Dock 时右侧按钮被盖住（不隐藏网页，只让位）。
 */

import { useEffect, useLayoutEffect, useState } from 'react';
import { ArrowUpCircle, X } from 'lucide-react';

import { classifyAssets, cleanReleaseNotes } from '@shared/appUpdate';
import { dockRect, useLayoutWake } from '../hooks/useAirspaceIntersection';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useT } from '../i18n';
import { useAppUpdateStore } from '../store/appUpdateStore';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { IconButton } from './IconButton';

/** 公告卡自动收起时长（收起后由标题栏徽标承接）。 */
const CARD_AUTO_HIDE_MS = 30_000;
/** dock 让位重测间隔（与 `useAirspaceIntersection` 的布局轮询同口径）。 */
const DOCK_POLL_MS = 250;

/** 更新说明摘要：跳过标题 / 引用 / 表格 / 围栏，取第一条列表项或段落，去掉行内强调标记。 */
function notesSnippet(notes: string): string {
  for (const raw of notes.split('\n')) {
    const line = raw.trim();
    if (!line || /^#{1,6}\s/.test(line) || /^>/.test(line) || /^\|/.test(line) || /^```/.test(line)) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) continue;
    const cleaned = line
      .replace(/^[-*+]\s+/, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
      .trim();
    // 纯图片行清洗后为空：继续找下一条正文，不要提前返回空摘要。
    if (!cleaned) continue;
    return cleaned;
  }
  return '';
}

const SECONDARY_BTN =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.98]';
const PRIMARY_BTN =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition hover:opacity-90 active:scale-[0.98]';
const TEXT_BTN =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl px-2 py-1 text-[12px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-[0.98]';

export default function AppUpdateBanner({ suppressed }: { suppressed: boolean }): JSX.Element | null {
  const t = useT();
  const state = useAppUpdateStore((s) => s.state);
  const dialogOpen = useAppUpdateStore((s) => s.dialogOpen);
  const snooze = useAppUpdateStore((s) => s.snooze);
  const hideCard = useAppUpdateStore((s) => s.hideCard);
  const skip = useAppUpdateStore((s) => s.skip);
  const openDownload = useAppUpdateStore((s) => s.openDownload);
  const openRelease = useAppUpdateStore((s) => s.openRelease);
  const openDialog = useAppUpdateStore((s) => s.openDialog);

  const open = state?.cardVisible === true && !suppressed && !dialogOpen;
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 以下 Hook 必须在所有 early return 之前（Hooks 顺序红线）。
  const granted = useTopOverlaySlot('appUpdate', menuOpen);
  const [hovered, setHovered] = useState(false);
  const [dockInset, setDockInset] = useState(0);
  const wake = useLayoutWake();

  // 30 秒自动收起：只在真正拿到顶部槽位且未悬停时倒数（被更高优先级通知压住期间不计时）。
  useEffect(() => {
    if (!open || !granted) {
      // 卡片卸载 / 被抢占不会触发 mouseleave；必须显式复位，否则下次出现永久不计时。
      setHovered(false);
      return;
    }
    if (hovered) return;
    const timer = setTimeout(() => void hideCard(), CARD_AUTO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [open, granted, hovered, hideCard]);

  // dock 让位：布局变化即时重测 + 250ms 轮询兜底（侧栏收展 / dock focus 是纯位移动画）。
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const measure = (): void => {
      const dock = dockRect();
      setDockInset(dock ? Math.max(0, window.innerWidth - dock.left) : 0);
    };
    measure();
    const timer = window.setInterval(measure, DOCK_POLL_MS);
    return () => window.clearInterval(timer);
  }, [menuOpen, wake]);

  if (!menuOpen || !granted) return null;
  // 离场动画期间 state 仍在（只是 cardVisible 翻 false），内容直接取 state，不会闪空。
  const release = state?.release;
  if (!state || !release) return null;

  const recommended = classifyAssets(release.assets, state.host).recommended[0];
  const snippet = notesSnippet(cleanReleaseNotes(release.body));
  const onDownload = (): void => {
    if (recommended) void openDownload(recommended.asset.url);
    else void openRelease();
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed left-0 top-12 z-[70] flex justify-center px-4 select-none"
      style={{ right: dockInset }}
    >
      <div
        data-app-update-banner
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className={`w-full max-w-[560px] rounded-[20px] border border-line bg-bg-panel shadow-2xl ${
          leaving ? 'pop-out pointer-events-none' : 'pointer-events-auto pop-in'
        }`}
      >
        <div className="flex items-start gap-2 px-4 pt-3 pb-2">
          <ArrowUpCircle size={15} className="mt-0.5 shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-[12.5px] font-semibold leading-[18px] text-ink">{t('appUpdateTitle')}</span>
              <span className="font-mono text-[11.5px] text-ink-soft">
                {t('appUpdateVersionRange', { from: state.currentVersion, to: release.version })}
              </span>
            </div>
            {/* line-clamp 自带 overflow: hidden → 安全行高 + 底部缓冲（契约 270）。 */}
            {snippet && (
              <p className="mt-0.5 line-clamp-2 pb-0.5 text-[11.5px] leading-normal text-ink-soft">{snippet}</p>
            )}
          </div>
          <IconButton
            bare
            onClick={() => void hideCard()}
            label={t('close')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={12} />
          </IconButton>
        </div>

        {/* 按钮各自 whitespace-nowrap + shrink-0：窄卡片下整颗换行，不被压缩成竖排（契约 567）。 */}
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
          <button type="button" data-app-update-download onClick={onDownload} className={PRIMARY_BTN}>
            {t('appUpdateDownloadNow')}
          </button>
          <button type="button" data-app-update-details onClick={openDialog} className={SECONDARY_BTN}>
            {t('appUpdateViewDetails')}
          </button>
          <button type="button" data-app-update-later onClick={() => void snooze()} className={TEXT_BTN}>
            {t('appUpdateLater')}
          </button>
          <button type="button" data-app-update-skip onClick={() => void skip(release.version)} className={TEXT_BTN}>
            {t('appUpdateSkipVersion')}
          </button>
        </div>
      </div>
    </div>
  );
}
