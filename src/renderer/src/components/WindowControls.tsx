/**
 * WindowControls — Linux 自绘窗口三键（macOS 红绿灯，契约 144）。
 *
 * 为什么自绘：Linux 上 Electron 的 WCO（`titleBarOverlay`）三键是**固定单色形态**
 * （半透明黑圆盘 + 单色符号，`color`/`symbolColor` 之外无任何旋钮；2026-10-11 实测：
 * 聚焦/失焦完全同色、`height: 0` 与透明符号都去不掉圆盘），在苹果风桌面（WhiteSur 等）
 * 上呈现为突兀的灰圆盘。故 Linux 关掉 WCO（主进程 `usesNativeWindowControls`），
 * 由本组件自绘：固定放左（macOS 惯例，与 WhiteSur `CHM|` 同侧）、失焦转灰、悬停出
 * 符号、最大化态切图标。
 *
 * win32/darwin 渲染 `null`（由原生 WCO 承担，行为零变化）。
 * 可点性：按钮是 `<button>`，命中 `.drag button { no-drag }` 既有白名单（契约 341）；
 * 容器再显式 no-drag 兜住圆盘 span（drag 继承化后 span 会继承容器计算值）。
 */

import { useEffect, useRef, useState } from 'react';

import type { WindowChromeState } from '@shared/ipc';

import { useT } from '../i18n';

/** macOS 红绿灯标准色（Big Sur+）——固定品牌色，不随应用主题变。 */
const CLOSE_DISC = 'bg-[#FF5F57]';
const MIN_DISC = 'bg-[#FEBC2E]';
const MAX_DISC = 'bg-[#28C840]';
/** 失焦三键：中性圆盘（macOS 语义 —— 失焦不保留颜色）。 */
const IDLE_DISC = 'bg-ink/10';

/** 符号层：悬停整组时三个一起显形（macOS Big Sur+ 行为），深色半透明。 */
const GLYPH_CLS = 'text-black/55 opacity-0 transition-opacity duration-100 group-hover:opacity-100';

type GlyphKind = 'close' | 'minimize' | 'maximize' | 'restore';

/** 符号（12×12 盒 = 圆盘盒，viewBox 1 单位 = 1px）：
 *  ① **居中是结构保证** —— 符号盒与圆盘盒同尺寸（无外层 flex 偏移），且全部几何关于
 *  (6,6) 点对称（叉/杠居中，双三角互为点镜像）；
 *  ② 墨迹跨 ~6px（盘径 50%、边距 3px，macOS 比例）、笔画 1.1 —— 旧版 6px 盒 + 1.7 笔画
 *  在 1x 下两条对角线把 4×4 区域糊成实心菱形（四瓣无空隙，2026-10-11 用户反馈「没严格
 *  居中」：实测质心偏移 0.000、点对称 maxDiff ≤ 3.8/255 —— 位置本就居中，糊的是形态）；
 *  6.6px 的放大版又被反馈「图标和圆圈边缘挨着了」（2026-10-11 二轮），故收回到 6.0px。 */
function Glyph({ kind }: { kind: GlyphKind }): JSX.Element {
  return (
    <svg className={GLYPH_CLS} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      {kind === 'close' && (
        <g stroke="currentColor" strokeWidth="1.1" strokeLinecap="round">
          <path d="M3.4 3.4L8.6 8.6" />
          <path d="M8.6 3.4L3.4 8.6" />
        </g>
      )}
      {kind === 'minimize' && <path d="M3.6 6H8.4" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />}
      {kind === 'maximize' && (
        <g fill="currentColor">
          <path d="M6.1 3.1H8.9V5.9Z" />
          <path d="M5.9 8.9H3.1V6.1Z" />
        </g>
      )}
      {kind === 'restore' && (
        <g fill="currentColor">
          <path d="M3.1 3.1H5.9V5.9Z" />
          <path d="M8.9 8.9H6.1V6.1Z" />
        </g>
      )}
    </svg>
  );
}

export function WindowControls(): JSX.Element | null {
  const t = useT();
  // 平台判据 = 主进程 process.platform 直传（preload `platform`），非 UA 嗅探。
  const supported = window.cyberslots.platform === 'linux';
  const [chrome, setChrome] = useState<WindowChromeState>({ focused: true, maximized: false });
  /** 订阅后是否已收到过推送 —— 初值查询晚于推送返回时，不得用旧值覆盖新值。 */
  const pushed = useRef(false);

  useEffect(() => {
    if (!supported) return;
    const off = window.cyberslots.onWindowChromeStateChanged((s) => {
      pushed.current = true;
      setChrome(s);
    });
    void window.cyberslots.windowChromeState().then((s) => {
      if (!pushed.current) setChrome(s);
    });
    return off;
  }, [supported]);

  if (!supported) return null;

  const discCls = (color: string): string =>
    `flex h-3 w-3 items-center justify-center rounded-full ${chrome.focused ? color : IDLE_DISC}`;

  return (
    <div className="no-drag group flex shrink-0 items-center gap-1" data-window-controls="linux">
      <button
        type="button"
        aria-label={t('windowClose')}
        onClick={() => void window.cyberslots.windowClose()}
        className="flex h-4 w-4 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <span className={discCls(CLOSE_DISC)}>
          <Glyph kind="close" />
        </span>
      </button>
      <button
        type="button"
        aria-label={t('windowMinimize')}
        onClick={() => void window.cyberslots.windowMinimize()}
        className="flex h-4 w-4 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <span className={discCls(MIN_DISC)}>
          <Glyph kind="minimize" />
        </span>
      </button>
      <button
        type="button"
        aria-label={chrome.maximized ? t('windowRestore') : t('windowMaximize')}
        onClick={() => void window.cyberslots.windowToggleMaximize()}
        className="flex h-4 w-4 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <span className={discCls(MAX_DISC)}>
          <Glyph kind={chrome.maximized ? 'restore' : 'maximize'} />
        </span>
      </button>
    </div>
  );
}
