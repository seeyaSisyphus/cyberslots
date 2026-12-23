/**
 * EditorTabBar — 工作区文件面板多开标签栏（VS Code 风格）：
 *  - 左侧按需呈现「展开文件树」按钮（文件树主动收起或窄态单栏时露出）；
 *  - 中间横向滚动标签条（滚轮横滑 + 两端渐隐 + 同名目录消歧 + 脏点/关闭定宽防抖槽位）；
 *  - 支持中键关闭、右键上下文菜单（关闭 / 关闭其他 / 关闭右侧 / 关闭已保存 / 关闭全部 /
 *    在文件树中定位 / 复制相对路径）；
 *  - 右侧「全部已开文件」下拉菜单兜底（PopoverSurface 跨 WebContentsView 安全逃逸）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Copy, FolderTree, Lock, PanelLeftOpen, X } from 'lucide-react';

import { pathBaseName } from '@shared/remote';
import type { WorkspaceFileView } from '../../store/chatStoreTypes';
import { findOwnerRoot, isPathSameOrUnder, panelPathEq } from '../../store/rightPanelMemoryStore';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useEdgeFade } from '../../hooks/useEdgeFade';
import { formatShortcutText } from '../../shortcuts';
import { Tip } from '../Tip';
import PopoverSurface from '../PopoverSurface';
import { EdgeFade } from '../FadeScroll';
import FileIcon from './fileIcons';
import { computeDisambiguatedDirs } from './workspaceTabs';

const STRIP_FADE = 16;

interface Props {
  sessionId: string;
  tabs: readonly WorkspaceFileView[];
  activePath: string | null;
  roots: readonly string[];
  dirtyPaths: ReadonlySet<string>;
  /** 所在面板不可见（如切到 changes tab 或窄态显示列表）时自动收起浮层，避免 portal 残留。 */
  hidden?: boolean;
  /** 为真时在标签栏最左渲染「展开文件树」按钮（主动收起或窄态单栏）。 */
  showExpandTree: boolean;
  /** true = 宽屏主动收起态（Tooltip 带 Ctrl+B）；false = 窄态单栏回切树。 */
  treeCollapsed: boolean;
  onExpandTree: () => void;
  onSelectTab: (path: string) => void;
  onRequestClose: (paths: string[]) => void;
  onCloseSaved: () => void;
  onRevealInTree: (path: string) => void;
  onCopyRelPath: (path: string) => void;
}

interface CtxMenuState {
  x: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  path: string;
}

function parentFolderHint(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx <= 0) return '';
  return pathBaseName(cleaned.slice(0, idx));
}

export default function EditorTabBar({
  sessionId,
  tabs,
  activePath,
  roots,
  dirtyPaths,
  hidden = false,
  showExpandTree,
  treeCollapsed,
  onExpandTree,
  onSelectTab,
  onRequestClose,
  onCloseSaved,
  onRevealInTree,
  onCopyRelPath,
}: Props): JSX.Element {
  const t = useT();
  const stripFade = useEdgeFade<HTMLDivElement>('x');
  const stripRef = stripFade.ref;

  const [allOpen, setAllOpen] = useState(false);
  const allBtnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen: allShown, leaving: allLeaving } = useMenuAnimation(allOpen);
  const closeAll = useCallback((): void => setAllOpen(false), []);
  useEscClose(allOpen, closeAll);

  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  const [ctxShown, setCtxShown] = useState(false);
  const ctxAnchorRef = useRef<HTMLSpanElement | null>(null);
  const ctxAnchorRect = useMemo(() => {
    if (!ctxMenu) return null;
    const y = ctxMenu.bottom !== undefined ? window.innerHeight - ctxMenu.bottom : (ctxMenu.top ?? 0);
    return { left: ctxMenu.x, right: ctxMenu.x, top: y, bottom: y };
  }, [ctxMenu]);
  const { menuOpen: ctxOpen, leaving: ctxLeaving } = useMenuAnimation(ctxShown);
  const closeCtx = useCallback((): void => setCtxShown(false), []);
  useEscClose(ctxShown, closeCtx);

  useEffect(() => {
    if (!hidden) return;
    setAllOpen(false);
    setCtxShown(false);
  }, [hidden]);

  const disambig = useMemo(() => computeDisambiguatedDirs(tabs.map((item) => item.path)), [tabs]);
  const pathOptsOf = useCallback(
    (p: string) => ({ root: findOwnerRoot(p, roots, sessionId), sessionId }),
    [roots, sessionId],
  );

  // 纵向滚轮转横向滚动（VS Code 同款），未溢出时放行默认滚动。
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY === 0) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [stripRef]);

  const openContextMenu = (e: React.MouseEvent<HTMLElement>, targetPath: string): void => {
    e.preventDefault();
    const MENU_W = 188;
    const MENU_H = 248;
    const MARGIN = 8;
    const GAP = 4;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(MARGIN, Math.min(e.clientX, window.innerWidth - MENU_W - MARGIN));
    const availBelow = Math.max(0, window.innerHeight - rect.bottom - GAP - MARGIN);
    const availAbove = Math.max(0, rect.top - GAP - MARGIN);
    const openUp = availBelow < MENU_H && availAbove > availBelow;
    setCtxMenu(
      openUp
        ? {
            x,
            bottom: Math.max(MARGIN, window.innerHeight - rect.top + GAP),
            maxHeight: Math.max(112, availAbove),
            path: targetPath,
          }
        : {
            x,
            top: Math.max(MARGIN, rect.bottom + GAP),
            maxHeight: Math.max(112, availBelow),
            path: targetPath,
          },
    );
    setCtxShown(true);
  };

  const ctxIndex = ctxMenu
    ? tabs.findIndex((item) => panelPathEq(item.path, ctxMenu.path, pathOptsOf(ctxMenu.path)))
    : -1;
  // 与 FileTree 定位使用同一根归属判据，防止 Linux 大小写不同路径下菜单可点却定位无效。
  const ctxInWorkspace = ctxMenu
    ? isPathSameOrUnder(ctxMenu.path, findOwnerRoot(ctxMenu.path, roots, sessionId), pathOptsOf(ctxMenu.path))
    : false;

  const isDirtyPath = (p: string, opts = pathOptsOf(p)): boolean => {
    for (const dp of dirtyPaths) {
      if (panelPathEq(dp, p, opts)) return true;
    }
    return false;
  };

  const focusTabByIndex = (nextIdx: number): void => {
    const target = tabs[nextIdx];
    if (!target) return;
    onSelectTab(target.path);
    const strip = stripRef.current;
    if (!strip) return;
    const tabEls = strip.querySelectorAll<HTMLElement>('[role="tab"]');
    tabEls[nextIdx]?.focus();
  };

  return (
    <div
      data-editor-tab-bar=""
      className="flex h-10 min-w-0 shrink-0 items-end bg-bg px-2"
    >
      {showExpandTree && (
        <div data-tab-bar-leading="" data-topbar-group="workspace-row" className="mr-0.5 flex h-8 shrink-0 items-center">
          <Tip content={treeCollapsed ? formatShortcutText(t('wsExpandFileTree')) : t('wsShowFileTree')}>
            <button
              type="button"
              data-action="show-list"
              aria-label={t('wsShowFileTree')}
              onClick={onExpandTree}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <PanelLeftOpen size={14} />
            </button>
          </Tip>
        </div>
      )}

      <div className="relative flex h-full min-w-0 flex-1 items-end">
        <div
          ref={stripRef}
          role="tablist"
          aria-label={t('tabFiles')}
          className="no-scrollbar flex h-full min-w-0 flex-1 items-end gap-1 overflow-x-auto pt-1.5"
        >
          {tabs.map((tab, idx) => {
            const opts = pathOptsOf(tab.path);
            const active = activePath !== null && panelPathEq(tab.path, activePath, opts);
            const dirty = isDirtyPath(tab.path, opts);
            const inWorkspace = isPathSameOrUnder(tab.path, opts.root, opts);
            const name = pathBaseName(tab.path) || tab.path;
            const hint = disambig[tab.path];
            return (
              <EditorTabItem
                key={tab.path}
                path={tab.path}
                name={name}
                dirHint={hint}
                active={active}
                dirty={dirty}
                readOnly={!inWorkspace}
                onSelect={() => onSelectTab(tab.path)}
                onClose={() => onRequestClose([tab.path])}
                onContextMenu={(e) => openContextMenu(e, tab.path)}
                onNavigate={(dir) => {
                  if (tabs.length <= 1) return;
                  if (dir === 'first') focusTabByIndex(0);
                  else if (dir === 'last') focusTabByIndex(tabs.length - 1);
                  else if (dir === 'prev') focusTabByIndex((idx - 1 + tabs.length) % tabs.length);
                  else focusTabByIndex((idx + 1) % tabs.length);
                }}
              />
            );
          })}
        </div>
        <EdgeFade axis="x" from="main" start={stripFade.start} end={stripFade.end} />
      </div>

      {/* 全部已开文件下拉 */}
      <div data-tab-bar-trailing="" data-topbar-group="workspace-row" className="ml-0.5 flex h-8 shrink-0 items-center">
        <Tip content={t('wsAllOpenFiles', { n: tabs.length })}>
          <button
            ref={allBtnRef}
            type="button"
            data-action="all-open-files"
            aria-label={t('wsAllOpenFiles', { n: tabs.length })}
            aria-haspopup="menu"
            aria-expanded={allOpen}
            onClick={() => setAllOpen((v) => !v)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronDown size={13} />
          </button>
        </Tip>
        <PopoverSurface
          open={allShown}
          leaving={allLeaving}
          anchorRef={allBtnRef}
          align="bottom-end"
          gap={4}
          fitViewport
          z="z-30"
          backdropZ="z-20"
          onDismiss={() => setAllOpen(false)}
          source="workspace.allOpenFiles"
          className="max-h-[min(70vh,var(--popover-avail-h,70vh))] min-w-52 max-w-[min(20rem,calc(100vw-16px))] overflow-y-auto overscroll-contain scroll-quiet rounded-lg border border-line bg-bg-input py-1 shadow-lg"
        >
          <div data-menu="all-open-files" role="menu">
            {tabs.map((tab) => {
              const opts = pathOptsOf(tab.path);
              const active = activePath !== null && panelPathEq(tab.path, activePath, opts);
              const dirty = isDirtyPath(tab.path, opts);
              const inWorkspace = isPathSameOrUnder(tab.path, opts.root, opts);
              const name = pathBaseName(tab.path) || tab.path;
              const hint = disambig[tab.path] || parentFolderHint(tab.path);
              return (
                <div
                  key={tab.path}
                  className={`group flex items-center gap-1 pr-1.5 transition hover:bg-bg-hover ${active ? 'text-accent' : 'text-ink'}`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAllOpen(false);
                      onSelectTab(tab.path);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2.5 text-left text-[12px]"
                  >
                    <FileIcon name={name} size={13} className="shrink-0" />
                    <span className={`min-w-0 truncate ${active ? 'font-medium' : ''}`}>{name}</span>
                    {!inWorkspace && (
                      <>
                        <Lock
                          size={10}
                          data-menu-readonly=""
                          aria-hidden="true"
                          className="shrink-0 text-ink-faint"
                        />
                        <span className="sr-only">{t('fpReadOnlyBadge')}</span>
                      </>
                    )}
                    {dirty && <span aria-label={t('fpUnsavedBadge')} className="h-[5px] w-[5px] shrink-0 rounded-full bg-accent" />}
                    {hint && <span className="ml-auto shrink-0 text-[10.5px] text-ink-faint">{hint}</span>}
                  </button>
                  <Tip content={t('wsTabClose')}>
                    <button
                      type="button"
                      aria-label={t('wsTabClose')}
                      onClick={(e) => {
                        e.stopPropagation();
                        setAllOpen(false);
                        onRequestClose([tab.path]);
                      }}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
                    >
                      <X size={11} />
                    </button>
                  </Tip>
                </div>
              );
            })}
            <div className="mx-2 my-1 h-px bg-line" />
            <button
              type="button"
              role="menuitem"
              data-action="all-close-saved"
              onClick={() => {
                setAllOpen(false);
                onCloseSaved();
              }}
              className="flex w-full items-center px-2.5 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
            >
              {t('wsTabCloseSaved')}
            </button>
            <button
              type="button"
              role="menuitem"
              data-action="all-close-all"
              onClick={() => {
                setAllOpen(false);
                onRequestClose(tabs.map((item) => item.path));
              }}
              className="flex w-full items-center px-2.5 py-1.5 text-left text-[12px] text-err transition hover:bg-err/10"
            >
              {t('wsTabCloseAll')}
            </button>
          </div>
        </PopoverSurface>
      </div>

      {/* 标签右键上下文菜单：走统一 PopoverSurface（直接传精确视口坐标锚点，零额外 portal） */}
      <PopoverSurface
        open={ctxOpen && !!ctxMenu}
        leaving={ctxLeaving}
        anchorRef={ctxAnchorRef}
        anchorRect={ctxAnchorRect}
        align={ctxMenu?.bottom !== undefined ? 'top-start' : 'bottom-start'}
        gap={0}
        z="z-50"
        backdropZ="z-40"
        panelStyle={ctxMenu ? { maxHeight: ctxMenu.maxHeight } : undefined}
        onDismiss={closeCtx}
        source="workspace.editorTab.ctx"
        className="min-w-44 overflow-y-auto overscroll-contain rounded-lg border border-line bg-bg-input py-1 shadow-lg scroll-quiet"
      >
        {ctxMenu && (
          <div data-menu="editor-tab-ctx" role="menu">
              <button
                type="button"
                role="menuitem"
                data-action="ctx-close"
                onClick={() => {
                  closeCtx();
                  onRequestClose([ctxMenu.path]);
                }}
                className="flex w-full items-center px-3 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
              >
                {t('wsTabClose')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="ctx-close-others"
                disabled={tabs.length <= 1}
                onClick={() => {
                  closeCtx();
                  const opts = pathOptsOf(ctxMenu.path);
                  onRequestClose(tabs.filter((item) => !panelPathEq(item.path, ctxMenu.path, opts)).map((item) => item.path));
                }}
                className="flex w-full items-center px-3 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:pointer-events-none disabled:opacity-40"
              >
                {t('wsTabCloseOthers')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="ctx-close-right"
                disabled={ctxIndex < 0 || ctxIndex >= tabs.length - 1}
                onClick={() => {
                  closeCtx();
                  if (ctxIndex >= 0) {
                    onRequestClose(tabs.slice(ctxIndex + 1).map((item) => item.path));
                  }
                }}
                className="flex w-full items-center px-3 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:pointer-events-none disabled:opacity-40"
              >
                {t('wsTabCloseRight')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="ctx-close-saved"
                onClick={() => {
                  closeCtx();
                  onCloseSaved();
                }}
                className="flex w-full items-center px-3 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
              >
                {t('wsTabCloseSaved')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="ctx-close-all"
                onClick={() => {
                  closeCtx();
                  onRequestClose(tabs.map((item) => item.path));
                }}
                className="flex w-full items-center px-3 py-1.5 text-left text-[12px] text-err transition hover:bg-err/10"
              >
                {t('wsTabCloseAll')}
              </button>
              <div className="mx-2 my-1 h-px bg-line" />
              <button
                type="button"
                role="menuitem"
                data-action="ctx-reveal"
                disabled={!ctxInWorkspace}
                onClick={() => {
                  closeCtx();
                  onRevealInTree(ctxMenu.path);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:pointer-events-none disabled:opacity-40"
              >
                <FolderTree size={13} className="shrink-0 text-ink-soft" />
                {t('wsTabRevealInTree')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="ctx-copy-rel"
                onClick={() => {
                  closeCtx();
                  onCopyRelPath(ctxMenu.path);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
              >
                <Copy size={13} className="shrink-0 text-ink-soft" />
                {t('treeCopyRelPath')}
              </button>
          </div>
        )}
      </PopoverSurface>
    </div>
  );
}

function EditorTabItem({
  path,
  name,
  dirHint,
  active,
  dirty,
  readOnly = false,
  onSelect,
  onClose,
  onContextMenu,
  onNavigate,
}: {
  path: string;
  name: string;
  dirHint?: string;
  active: boolean;
  dirty: boolean;
  readOnly?: boolean;
  onSelect: () => void;
  onClose: () => void;
  onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void;
  onNavigate: (dir: 'prev' | 'next' | 'first' | 'last') => void;
}): JSX.Element {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);

  // 激活标签自动滚入视野（避开两端渐隐区）。
  useEffect(() => {
    const el = ref.current;
    const strip = el?.parentElement;
    if (!active || !el || !strip) return;
    const sr = strip.getBoundingClientRect();
    const tr = el.getBoundingClientRect();
    const left = sr.left + STRIP_FADE;
    const right = sr.right - STRIP_FADE;
    if (tr.left < left) strip.scrollLeft += tr.left - left;
    else if (tr.right > right) strip.scrollLeft += tr.right - right;
  }, [active]);

  const tipParts = [path];
  if (readOnly) tipParts.push(t('fpReadOnlyBadge'));
  if (dirty) tipParts.push(t('fpUnsavedBadge'));
  const tipText = tipParts.join(' · ');

  return (
    <Tip content={tipText} delay={450}>
      <div
        ref={ref}
        role="tab"
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        data-editor-tab={path}
        data-active={active ? 'true' : undefined}
        data-dirty={dirty ? 'true' : undefined}
        data-readonly={readOnly ? 'true' : undefined}
        onClick={onSelect}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
            e.preventDefault();
            onSelect();
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            onNavigate('prev');
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            onNavigate('next');
          } else if (e.key === 'Home') {
            e.preventDefault();
            onNavigate('first');
          } else if (e.key === 'End') {
            e.preventDefault();
            onNavigate('last');
          }
        }}
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onClose();
          }
        }}
        onContextMenu={onContextMenu}
        className={`group relative flex h-8 max-w-[220px] shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-2.5 text-[12px] transition-colors ${
          active
            ? 'bg-bg-active font-medium text-ink'
            : 'text-ink-soft hover:bg-bg-hover/70 hover:text-ink'
        }`}
      >
        <FileIcon name={name} size={13} className="shrink-0" />
        <span className="max-w-[140px] truncate leading-4">{name}</span>
        {readOnly && (
          <>
            <Lock
              size={10}
              data-tab-readonly=""
              aria-hidden="true"
              className="shrink-0 text-ink-faint"
            />
            <span className="sr-only">{t('fpReadOnlyBadge')}</span>
          </>
        )}
        {dirHint && (
          <span data-tab-disambig="" className="max-w-[84px] truncate font-normal text-[10.5px] text-ink-faint">
            {dirHint}
          </span>
        )}
        {/* 定宽 16×16 槽位：脏点与关闭按钮原地互换，hover 绝不引发标签宽度抖动 */}
        <span className="relative ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
          {dirty && (
            <span
              data-tab-dirty-dot=""
              aria-label={t('fpUnsavedBadge')}
              className="h-[6px] w-[6px] rounded-full bg-accent group-hover:hidden group-focus-within:hidden"
            />
          )}
          <button
            type="button"
            data-close-tab={path}
            aria-label={`${t('wsTabClose')} ${name}`}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className={`relative h-4 w-4 items-center justify-center rounded text-ink-faint transition before:absolute before:-inset-1 before:content-[''] hover:bg-bg-active hover:text-ink ${
              dirty
                ? 'hidden group-hover:flex group-focus-within:flex focus:flex'
                : active
                  ? 'flex opacity-70 hover:opacity-100'
                  : 'flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100'
            }`}
          >
            <X size={11} />
          </button>
        </span>
      </div>
    </Tip>
  );
}
