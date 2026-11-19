/**
 * FolderBrowser — 手机端远程目录浏览器（新建对话弹层的「浏览电脑文件夹」入口）。
 *
 * 数据源 fs.browse（桌面 RpcHandler）：缺省 path 列「起始位置」设置的起点（主目录 / 根层），
 * 逐层点入；根层按钮显式发 `path: ''`，不随设置漂移；
 * 选定具体目录后经 onPick 回传 cwd，由 HomePage 走既有 session.create 创建
 * （未受信任目录仍会被桌面信任门拦截并提示）。只读浏览，不含文件。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowUp, ArrowUpDown, Check, ChevronRight, ChevronUp, Folder, HardDrive, LayoutGrid, List, Monitor, X } from 'lucide-react';

import type { RemoteFsListing } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useSheetTrack } from '../hooks/useSheetTrack';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { formatMtime } from '@shared/format';
import { useT, type MobileMsgKey } from '../i18n';
import { haptics } from '../services/haptics';

export type FolderViewMode = 'details' | 'grid';
export type FolderSortMode = 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc';

const STORAGE_VIEW_KEY = 'cyberslots:folder-browser:view';
const STORAGE_SORT_KEY = 'cyberslots:folder-browser:sort';

const SORT_OPTIONS: Array<{ id: FolderSortMode; labelKey: MobileMsgKey }> = [
  { id: 'name-asc', labelKey: 'folderBrowserSortNameAsc' },
  { id: 'name-desc', labelKey: 'folderBrowserSortNameDesc' },
  { id: 'mtime-desc', labelKey: 'folderBrowserSortMtimeDesc' },
  { id: 'mtime-asc', labelKey: 'folderBrowserSortMtimeAsc' },
];

const readSavedView = (): FolderViewMode => {
  try {
    const saved = localStorage.getItem(STORAGE_VIEW_KEY);
    return saved === 'grid' ? 'grid' : 'details';
  } catch {
    return 'details';
  }
};

const readSavedSort = (): FolderSortMode => {
  try {
    const saved = localStorage.getItem(STORAGE_SORT_KEY) as FolderSortMode;
    if (saved && ['name-asc', 'name-desc', 'mtime-desc', 'mtime-asc'].includes(saved)) return saved;
  } catch {
    /* ignore */
  }
  return 'name-asc';
};

export function FolderBrowser({
  open,
  onClose,
  onPick,
  multi = true,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (cwd: string, allSelected?: string[]) => void;
  /** 是否支持多选与购物车；false 为严格单选模式（隐藏勾选框与购物车） */
  multi?: boolean;
}): JSX.Element | null {
  const t = useT();
  const [listing, setListing] = useState<RemoteFsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [cart, setCart] = useState<Map<string, { name: string; path: string }>>(() => new Map());
  const [selectedDir, setSelectedDir] = useState<{ name: string; path: string } | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [viewMode, setViewMode] = useState<FolderViewMode>(readSavedView);
  const [sortMode, setSortMode] = useState<FolderSortMode>(readSavedSort);
  const [sortOpen, setSortOpen] = useState(false);

  // 进/离场动画：关闭先播滑出，播完才卸载（open 由父级驱动）
  const { mounted, leaving } = useEnterLeave(open, 240);
  const { trackRef, cardRef, measured } = useSheetTrack(mounted);
  const kbInset = useKeyboardInset();

  const atRoots = listing != null && listing.path === '';
  const canPick = listing != null && !atRoots && !loading;
  const canConfirm = multi ? (cart.size > 0 || canPick) : (selectedDir != null || canPick);
  const canGoUp = listing != null && !atRoots && Boolean(listing.parent);
  // 系统返回键拦截：
  // 1. 购物车展开时优先收起购物车
  // 2. 在子目录中时返回上一级目录
  // 3. 已经在顶层（根目录）时才关闭整个目录浏览器
  useBackIntercept(open && multi && cartOpen, () => setCartOpen(false), { modal: 'folder-browser-cart' });
  useBackIntercept(
    open && (!multi || !cartOpen) && canGoUp,
    () => {
      if (listing?.parent) void load(listing.parent);
    },
    { modal: 'folder-browser-up' },
  );
  useBackIntercept(open && (!multi || !cartOpen) && !canGoUp, onClose, { modal: 'folder-browser' });
  const load = useCallback((p?: string): void => {
    setLoading(true);
    setError('');
    setSelectedDir(null);
    client
      .call<RemoteFsListing>('fs.browse', p === undefined ? {} : { path: p })
      .then(setListing)
      .catch((err: unknown) => {
        const code = err && typeof err === 'object' && 'code' in err ? Number((err as { code: unknown }).code) : undefined;
        setError(code === -32602 ? t('folderBrowserDirUnavailable') : t('folderBrowserReadFailed'));
      })
      .finally(() => setLoading(false));
  }, []);

  // 组件常驻保活挂动画状态机：仅在 open 翻真时拉取并重置购物车与记忆配置
  useEffect(() => {
    if (open) {
      setCart(new Map());
      setSelectedDir(null);
      setCartOpen(false);
      setSortOpen(false);
      setViewMode(readSavedView());
      setSortMode(readSavedSort());
      void load();
    }
  }, [open, load]);

  const sortedDirs = useMemo(() => {
    if (!listing?.dirs) return [];
    const copy = [...listing.dirs];
    copy.sort((a, b) => {
      if (sortMode === 'name-asc') {
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      }
      if (sortMode === 'name-desc') {
        return b.name.localeCompare(a.name, undefined, { sensitivity: 'base', numeric: true });
      }
      if (sortMode === 'mtime-desc') {
        const ma = a.mtime ?? 0;
        const mb = b.mtime ?? 0;
        if (ma !== mb) return mb - ma;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      }
      if (sortMode === 'mtime-asc') {
        const ma = a.mtime ?? 0;
        const mb = b.mtime ?? 0;
        if (ma !== mb) return ma - mb;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      }
      return 0;
    });
    return copy;
  }, [listing?.dirs, sortMode]);

  const toggleSelect = (dir: { name: string; path: string }, e?: React.MouseEvent): void => {
    e?.stopPropagation();
    haptics.selection();
    setCart((prev) => {
      const next = new Map(prev);
      if (next.has(dir.path)) {
        next.delete(dir.path);
      } else {
        next.set(dir.path, dir);
      }
      return next;
    });
  };

  const toggleRadio = (dir: { name: string; path: string }, e?: React.MouseEvent): void => {
    e?.stopPropagation();
    haptics.selection();
    setSelectedDir((prev) => (prev?.path === dir.path ? null : dir));
  };
  const removeFromCart = (path: string, e?: React.MouseEvent): void => {
    e?.stopPropagation();
    haptics.selection();
    setCart((prev) => {
      const next = new Map(prev);
      next.delete(path);
      return next;
    });
  };

  const clearCart = (): void => {
    haptics.selection();
    setCart(new Map());
    setCartOpen(false);
  };

  const handleConfirm = (): void => {
    if (multi && cart.size > 0) {
      const all = Array.from(cart.values()).map((item) => item.path);
      onPick(all[0]!, all);
    } else if (!multi && selectedDir != null) {
      onPick(selectedDir.path, [selectedDir.path]);
    } else if (canPick) {
      onPick(listing!.path, [listing!.path]);
    }
  };
  if (!mounted) return null;
  return (
    <div
      className={`fixed inset-0 z-50 bg-black/50 backdrop-blur-sm ${leaving ? 'sheet-overlay-out' : 'sheet-overlay-in'}`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      onClick={onClose}
    >
      <div
        ref={trackRef}
        className={`sheet-track absolute inset-0 flex items-end justify-center ${leaving ? 'sheet-dock-out' : measured ? 'sheet-dock-in' : ''}`}
      >
      <div
        ref={cardRef}
        className="relative flex h-[88vh] max-h-[88vh] w-full max-w-md flex-col rounded-t-sheet shadow-2xl border-t border-white/10 sheet-layer"
          style={{
            background: 'var(--bg)',
            marginBottom: kbInset || undefined,
            height: kbInset ? `calc(88vh - ${kbInset}px)` : '88vh',
            maxHeight: kbInset ? `calc(88vh - ${kbInset}px)` : '88vh',
          }}
          onClick={(e) => e.stopPropagation()}
        >
        {/* 顶部 Header：字重与操作对称平衡 */}
        <div className="flex items-center justify-between px-4 pb-2.5 pt-3.5">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold text-ink">{t('folderBrowserTitle')}</span>
            {listing && !atRoots && (
              <span className="rounded-md bg-bg-panel px-1.5 py-0.5 text-[10.5px] font-mono text-ink-faint">
                {t('folderBrowserSubdirCount', { n: sortedDirs.length })}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-full bg-bg-panel text-ink-soft transition active:scale-90 active:bg-bg-hover hover:text-ink"
            aria-label={t('close')}
          >
            <X size={14} />
          </button>
        </div>

        {/* 导航条：根层（此电脑）/ 上级 / 当前路径 */}
        <div className="flex items-center gap-1.5 px-4 pb-2.5">
          <button
            type="button"
            disabled={loading || atRoots}
            // '' 哨兵 = 显式回根层（与首开缺省不同：首开缺省跟随桌面「起始位置」设置）。
            onClick={() => load('')}
            title={t('folderBrowserThisPcTitle')}
            className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-line/40 bg-bg-panel/80 text-ink-soft transition active:scale-95 active:bg-bg-hover hover:text-ink disabled:opacity-35"
          >
            <Monitor size={14} />
          </button>
          <button
            type="button"
            disabled={loading || !listing?.parent}
            onClick={() => listing?.parent && load(listing.parent)}
            title={t('folderBrowserUp')}
            className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-line/40 bg-bg-panel/80 text-ink-soft transition active:scale-95 active:bg-bg-hover hover:text-ink disabled:opacity-35"
          >
            <ArrowUp size={14} />
          </button>
          <div
            className="flex h-8 min-w-0 flex-1 items-center justify-between gap-1.5 rounded-xl border border-line/40 bg-bg-panel/60 px-3 font-mono text-[11.5px]"
            style={{ color: atRoots ? 'var(--ink-faint)' : 'var(--ink)' }}
            title={listing?.path}
          >
            <div className="flex min-w-0 items-center gap-1.5 truncate">
              {atRoots ? (
                <HardDrive size={13} className="shrink-0 text-ink-soft" />
              ) : (
                <Folder size={13} className="shrink-0 text-ink-soft" />
              )}
              <span className="truncate">{listing == null ? '…' : atRoots ? t('folderBrowserThisPc') : listing.path}</span>
            </div>
            {loading && <BrandSpinner size={12} color="var(--accent)" />}
          </div>
          {/* 排序触发按钮与下拉浮层 */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                haptics.selection();
                setSortOpen((v) => !v);
              }}
              title={t('folderBrowserSortBy')}
              className={`flex size-8 shrink-0 items-center justify-center rounded-xl border transition active:scale-95 ${
                sortOpen
                  ? 'border-accent/40 bg-accent/10 text-accent font-medium'
                  : 'border-line/40 bg-bg-panel/80 text-ink-soft hover:text-ink'
              }`}
            >
              <ArrowUpDown size={14} />
            </button>

            {/* 排序浮动菜单（绝对定位 Popover，悬浮于列表上方，零文档流挤占，不改变弹窗高度与列表位置） */}
            {sortOpen && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSortOpen(false);
                  }}
                />
                <div
                  className="absolute right-0 top-full mt-2 z-40 w-48 overflow-hidden rounded-2xl border border-line p-1 shadow-2xl pop-in"
                  style={{
                    background: 'color-mix(in srgb, var(--bg-panel) 94%, transparent)',
                    backdropFilter: 'blur(20px)',
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-3 py-1.5 text-[10px] font-semibold tracking-wider text-ink-faint uppercase">
                    {t('folderBrowserSortBy')}
                  </div>
                  <div className="space-y-0.5">
                    {SORT_OPTIONS.map((opt) => {
                      const active = sortMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            haptics.selection();
                            setSortMode(opt.id);
                            try {
                              localStorage.setItem(STORAGE_SORT_KEY, opt.id);
                            } catch {
                              /* ignore */
                            }
                            setSortOpen(false);
                          }}
                          className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-[12px] transition active:scale-[0.98] ${
                            active
                              ? 'bg-accent/10 font-medium text-accent'
                              : 'text-ink active:bg-bg-hover'
                          }`}
                        >
                          <span>{t(opt.labelKey)}</span>
                          {active && <Check size={13} className="shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
          {/* 视图切换按钮（大图标 / 详细信息） */}
          <button
            type="button"
            onClick={() => {
              haptics.selection();
              const next: FolderViewMode = viewMode === 'grid' ? 'details' : 'grid';
              setViewMode(next);
              try {
                localStorage.setItem(STORAGE_VIEW_KEY, next);
              } catch {
                /* ignore */
              }
            }}
            title={viewMode === 'grid' ? t('folderBrowserDetails') : t('folderBrowserLargeIcons')}
            className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-line/40 bg-bg-panel/80 text-ink-soft transition active:scale-95 hover:text-ink"
          >
            {viewMode === 'grid' ? <List size={14} /> : <LayoutGrid size={14} />}
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-1">
          {loading && listing == null && (
            <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-ink-faint">
              <BrandSpinner size={14} color="var(--accent)" /> {t('folderBrowserLoading')}
            </div>
          )}
          {!loading && error && (
            <div className="py-6 text-center">
              <div className="mb-3 text-[12px] text-ink-faint">
                {error}
              </div>
              <button
                className="rounded-lg border border-line px-3 py-1.5 text-[12px]"
                onClick={() => load(listing?.path || undefined)}
              >
                {t('retry')}
              </button>
            </div>
          )}
          {!loading && !error && listing && listing.dirs.length === 0 && (
            <div className="rounded-xl px-3 py-6 text-center text-[12px] text-ink-faint">
              {t('folderBrowserEmpty')}
            </div>
          )}
          {listing && sortedDirs.length > 0 && (
            <>
              <div
                className={`transition-opacity duration-150 ${
                  loading ? 'opacity-40 pointer-events-none' : 'opacity-100'
                }`}
              >
                {viewMode === 'grid' ? (
                  <div className="grid grid-cols-2 gap-2.5 p-1">
                    {sortedDirs.map((d) => {
                    const isSelected = multi ? cart.has(d.path) : selectedDir?.path === d.path;
                    return (
                      <div
                        key={d.path}
                        className={`group relative flex min-h-[58px] items-center rounded-2xl border p-2.5 transition ${
                          isSelected
                            ? 'border-accent/40 bg-accent/10 shadow-sm'
                            : 'border-line/40 bg-bg-panel/40 hover:bg-bg-panel/80 active:bg-bg-panel active:scale-[0.98]'
                        }`}
                      >
                        {/* 勾选 / 单选按钮（大图标模式） */}
                        <button
                          type="button"
                          onClick={(e) => (multi ? toggleSelect(d, e) : toggleRadio(d, e))}
                          aria-label={
                            multi
                              ? isSelected
                                ? t('folderBrowserUncheck', { name: d.name })
                                : t('folderBrowserCheck', { name: d.name })
                              : isSelected
                                ? t('folderBrowserDeselect', { name: d.name })
                                : t('folderBrowserSelect', { name: d.name })
                          }
                          className="absolute right-1.5 top-1.5 z-10 flex size-6 items-center justify-center rounded-full transition active:scale-90"
                        >
                          {multi ? (
                            <span
                              className={`flex size-[17px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent text-bg shadow-sm'
                                  : 'border-line/80 bg-bg/90'
                              }`}
                            >
                              {isSelected && <Check size={10} strokeWidth={3} />}
                            </span>
                          ) : (
                            <span
                              className={`flex size-[17px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent/20'
                                  : 'border-line/80 bg-bg/90'
                              }`}
                            >
                              {isSelected && <span className="size-1.5 rounded-full bg-accent shadow-sm" />}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={loading}
                          onClick={() => load(d.path)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                        >
                          <div
                            className={`flex size-10 shrink-0 items-center justify-center rounded-xl transition-transform group-hover:scale-105 ${
                              isSelected ? 'bg-accent/15 text-accent' : 'bg-bg-panel text-ink-soft'
                            }`}
                          >
                            <Folder size={20} strokeWidth={1.6} />
                          </div>
                          <div className="min-w-0 flex-1 pr-1">
                              <div className="truncate text-[12.5px] font-medium leading-snug text-ink" title={d.name}>
                                {d.name}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[10px] text-ink-faint">
                                {d.mtime ? formatMtime(d.mtime).split(' ')[0] : t('folderBrowserFolder')}
                              </div>
                            </div>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {sortedDirs.map((d) => {
                      const isSelected = multi ? cart.has(d.path) : selectedDir?.path === d.path;
                      return (
                      <div
                        key={d.path}
                        className={`group flex items-center rounded-2xl border transition ${
                          isSelected
                            ? 'border-accent/40 bg-accent/10 shadow-sm'
                            : 'border-transparent hover:bg-bg-panel/50 active:bg-bg-panel/80'
                        }`}
                      >
                        {/* 勾选 / 单选按钮（详细信息模式） */}
                        <button
                          type="button"
                          onClick={(e) => (multi ? toggleSelect(d, e) : toggleRadio(d, e))}
                          aria-label={
                            multi
                              ? isSelected
                                ? t('folderBrowserUncheck', { name: d.name })
                                : t('folderBrowserCheck', { name: d.name })
                              : isSelected
                                ? t('folderBrowserDeselect', { name: d.name })
                                : t('folderBrowserSelect', { name: d.name })
                          }
                          className="flex h-12 w-10 shrink-0 items-center justify-center pl-2"
                        >
                          {multi ? (
                            <span
                              className={`flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent text-bg shadow-sm'
                                  : 'border-line/90 bg-bg-panel/40'
                              }`}
                            >
                              {isSelected && <Check size={11} strokeWidth={3} />}
                            </span>
                          ) : (
                            <span
                              className={`flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent/20'
                                  : 'border-line/90 bg-bg-panel/40'
                              }`}
                            >
                              {isSelected && <span className="size-2 rounded-full bg-accent shadow-sm" />}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={loading}
                          onClick={() => load(d.path)}
                          className="flex min-h-[52px] min-w-0 flex-1 items-center gap-3 py-2 pr-3 text-left transition active:scale-[0.99] pl-1"
                        >
                          <div
                            className={`flex size-9 shrink-0 items-center justify-center rounded-xl transition-transform group-hover:scale-105 ${
                              isSelected ? 'bg-accent/15 text-accent' : 'bg-bg-panel text-ink-soft'
                            }`}
                          >
                            <Folder size={18} strokeWidth={1.6} />
                          </div>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13.5px] font-medium text-ink">
                                {d.name}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1 font-mono text-[10.5px] text-ink-faint">
                                {d.mtime ? formatMtime(d.mtime) : t('folderBrowserFolder')}
                              </div>
                            </div>
                            <ChevronRight size={15} className="shrink-0 text-ink-faint/50 transition-transform group-hover:translate-x-0.5 group-hover:text-ink-soft" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              {listing.truncated && (
                <div className="pt-2 text-center text-[10.5px] text-ink-faint">
                  {t('folderBrowserTruncated')}
                </div>
              )}
            </>
          )}
        </div>

        {/* 购物车已选面板（展开时展示，仅在多选模式下启用） */}
        {multi && cartOpen && cart.size > 0 && (
          <div className="mx-4 mb-2 flex max-h-[36vh] flex-col rounded-2xl bg-bg-panel p-3 shadow-xl">
            <div className="flex items-center justify-between pb-2">
              <span className="text-[12px] font-semibold text-ink">
                {t('folderBrowserSelectedCount', { n: cart.size })}
              </span>
              <button
                type="button"
                onClick={clearCart}
                className="rounded-lg px-2 py-0.5 text-[11px] text-ink-faint transition hover:text-err active:bg-bg-hover"
              >
                {t('clear')}
              </button>
            </div>
            <div className="no-scrollbar min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
              {Array.from(cart.values()).map((item) => (
                <div
                  key={item.path}
                  className="flex items-center gap-2 rounded-xl bg-bg/70 px-2.5 py-1.5"
                >
                  <Folder size={14} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-medium text-ink">{item.name}</div>
                    <div className="truncate font-mono text-[10px] text-ink-faint">{item.path}</div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => removeFromCart(item.path, e)}
                    aria-label={t('folderBrowserRemove', { name: item.name })}
                    className="flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint transition hover:text-ink active:scale-90"
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 底部一体化 Action Dock */}
        <div className="flex items-center gap-3 border-t border-line/40 bg-bg/85 px-4 pb-5 pt-3 backdrop-blur-md">
          {multi && cart.size > 0 ? (
            <>
              <button
                onClick={() => setCartOpen((v) => !v)}
                className="flex min-w-0 flex-1 items-center gap-2 truncate rounded-xl bg-bg-panel px-3 py-2 text-[12px] font-medium text-ink transition active:scale-95"
              >
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-accent text-[10px] font-bold text-bg">
                  {cart.size}
                </span>
                <span className="truncate">{t('folderBrowserSelected')}</span>
                <ChevronUp
                  size={13}
                  className={`shrink-0 text-ink-faint transition-transform duration-200 ${
                    cartOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                className="shrink-0 rounded-xl bg-accent px-5 py-2 text-[12.5px] font-medium text-white shadow-sm transition active:scale-[0.98]"
              >
                {t('folderBrowserConfirmCount', { n: cart.size })}
              </button>
            </>
          ) : (
            <>
              <div className="flex min-w-0 flex-1 items-center gap-2 truncate">
                <div className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-bg-panel text-ink-soft">
                  {selectedDir ? (
                    <Folder size={13} className="text-accent" />
                  ) : atRoots ? (
                    <HardDrive size={13} />
                  ) : (
                    <Folder size={13} />
                  )}
                </div>
                <span
                  className="truncate font-mono text-[11px] text-ink-soft"
                  title={selectedDir?.path || listing?.path}
                >
                  {selectedDir ? (
                    <span className="font-medium text-accent">{t('folderBrowserSelectedName', { name: selectedDir.name })}</span>
                  ) : canPick ? (
                    listing!.path
                  ) : (
                    t('folderBrowserPickHint')
                  )}
                </span>
              </div>
              <button
                type="button"
                disabled={!canConfirm}
                onClick={handleConfirm}
                className="shrink-0 rounded-xl bg-accent px-5 py-2 text-[12.5px] font-medium text-white shadow-sm transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {selectedDir ? t('folderBrowserSelectNamed', { name: selectedDir.name }) : t('folderBrowserSelectThis')}
              </button>
            </>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
