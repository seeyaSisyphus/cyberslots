import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, ArrowUpDown, Check, ChevronRight, ChevronUp, Folder, FolderPlus, LayoutGrid, List, Monitor, X } from 'lucide-react';

import type { RemoteFsListing } from '@shared/remote';
import { formatMtime } from '@shared/format';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import OverlaySurface from './OverlaySurface';
import { useOverlayTransition, MODAL_DURATION } from '../hooks/useOverlayTransition';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';

export interface FolderBrowserModalProps {
  open: boolean;
  onClose: () => void;
  onPick: (folders: string[]) => void;
  title?: string;
  /** 是否支持多选与购物车；false 为严格单选模式（隐藏勾选框与购物车） */
  multi?: boolean;
}

export type FolderViewMode = 'details' | 'grid';
export type FolderSortMode = 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc';

const STORAGE_VIEW_KEY = 'cyberslots:folder-browser:view';
const STORAGE_SORT_KEY = 'cyberslots:folder-browser:sort';

const SORT_OPTIONS: Array<{ id: FolderSortMode; label: string }> = [
  { id: 'name-asc', label: '名称 (A 到 Z)' },
  { id: 'name-desc', label: '名称 (Z 到 A)' },
  { id: 'mtime-desc', label: '修改时间 (从新到旧)' },
  { id: 'mtime-asc', label: '修改时间 (从旧到新)' },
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

export function FolderBrowserModal({
  open,
  onClose,
  onPick,
  title,
  multi = true,
}: FolderBrowserModalProps): JSX.Element | null {
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
  useEscClose(open, onClose);

  const [listing, setListing] = useState<RemoteFsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [cart, setCart] = useState<Map<string, { name: string; path: string }>>(() => new Map());
  const [selectedDir, setSelectedDir] = useState<{ name: string; path: string } | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [viewMode, setViewMode] = useState<FolderViewMode>(readSavedView);
  const [sortMode, setSortMode] = useState<FolderSortMode>(readSavedSort);
  const [sortOpen, setSortOpen] = useState(false);
  const sortBtnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen: sortMenuOpen, leaving: sortMenuLeaving } = useMenuAnimation(sortOpen);

  useEffect(() => {
    if (!sortOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setSortOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sortOpen]);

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

  const load = useCallback((p?: string): void => {
    setLoading(true);
    setError('');
    setSelectedDir(null);
    window.cyberslots
      .fsBrowse(p)
      .then(setListing)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg || '读取失败');
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (open) {
      setCart(new Map());
      setSelectedDir(null);
      setCartOpen(false);
      setViewMode(readSavedView());
      setSortMode(readSavedSort());
      void load();
    }
  }, [open, load]);

  const atRoots = listing != null && listing.path === '';
  const canPick = listing != null && !atRoots && !loading;
  const canConfirm = multi ? (cart.size > 0 || canPick) : (selectedDir != null || canPick);
  const toggleSelect = (dir: { name: string; path: string }, e?: React.MouseEvent): void => {
    e?.stopPropagation();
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
    setSelectedDir((prev) => (prev?.path === dir.path ? null : dir));
  };

  const removeFromCart = (path: string, e?: React.MouseEvent): void => {
    e?.stopPropagation();
    setCart((prev) => {
      const next = new Map(prev);
      next.delete(path);
      return next;
    });
  };

  const clearCart = (): void => {
    setCart(new Map());
    setCartOpen(false);
  };

  const handleConfirm = useCallback((): void => {
    if (multi && cart.size > 0) {
      const all = Array.from(cart.values()).map((item) => item.path);
      onPick(all);
    } else if (!multi && selectedDir != null) {
      onPick([selectedDir.path]);
    } else if (canPick) {
      onPick([listing!.path]);
    }
    onClose();
  }, [multi, cart, selectedDir, canPick, listing, onPick, onClose]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && canConfirm && !sortOpen) {
        e.preventDefault();
        handleConfirm();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, canConfirm, sortOpen, handleConfirm]);

  if (!mounted) return null;

  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      source="folder.browser"
      className={`flex items-center justify-center bg-black/40 ${backdropCls}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-[600px] max-h-[85vh] w-[540px] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
      >
        {/* 顶部标题栏 */}
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <div className="flex items-center gap-2">
            <FolderPlus size={16} className="shrink-0 text-accent" />
            <span className="text-[14px] font-semibold text-ink">
              {title || '选择文件夹'}
            </span>
          </div>
          <Tip content="关闭">
            <button
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              aria-label="关闭"
            >
              <X size={16} />
            </button>
          </Tip>
        </div>

        {/* 导航面包屑 */}
        <div className="flex items-center gap-2 px-5 pb-3 pt-1">
          <Tip content="此电脑（盘符列表）">
            <button
              type="button"
              aria-disabled={loading || atRoots}
              aria-label="此电脑（盘符列表）"
              onClick={() => {
                // '' 哨兵 = 显式回根层（与首开缺省不同：首开缺省跟随「起始位置」设置）。
                if (!loading && !atRoots) load('');
              }}
              className={`flex size-8 shrink-0 items-center justify-center rounded-xl border border-line bg-bg-panel text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95 ${
                loading || atRoots ? 'cursor-not-allowed opacity-40' : ''
              }`}
            >
              <Monitor size={15} />
            </button>
          </Tip>
          <Tip content="上级目录">
            <button
              type="button"
              aria-disabled={loading || !listing?.parent}
              onClick={() => {
                if (!loading && listing?.parent) load(listing.parent);
              }}
              className={`flex size-8 shrink-0 items-center justify-center rounded-xl border border-line bg-bg-panel text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95 ${
                loading || !listing?.parent ? 'cursor-not-allowed opacity-40' : ''
              }`}
            >
              <ArrowUp size={15} />
            </button>
          </Tip>
          <Tip content={listing?.path} onlyOverflow disabled={!listing?.path}>
            <div
              className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl border border-line bg-bg-panel px-3 py-1.5 font-mono text-[12px]"
              style={{ color: atRoots ? 'var(--ink-faint)' : 'var(--ink)' }}
            >
              <span className="truncate">{listing == null ? '…' : atRoots ? '此电脑' : listing.path}</span>
              {loading && <BrandSpinner size={12} color="var(--accent)" />}
            </div>
          </Tip>

          {/* 排序下拉触发按钮 */}
          <Tip content="排序方式">
            <button
              ref={sortBtnRef}
              type="button"
              onClick={() => setSortOpen((v) => !v)}
              className={`flex size-8 shrink-0 items-center justify-center rounded-xl border transition active:scale-95 ${
                sortOpen
                  ? 'border-accent/50 bg-accent/10 text-accent font-medium'
                  : 'border-line bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink'
              }`}
              aria-label="排序方式"
            >
              <ArrowUpDown size={14} />
            </button>
          </Tip>
          {/* 视图切换按钮（大图标 / 详细信息） */}
          <Tip content={viewMode === 'grid' ? '切换为详细信息' : '切换为大图标'}>
            <button
              type="button"
              onClick={() => {
                const next: FolderViewMode = viewMode === 'grid' ? 'details' : 'grid';
                setViewMode(next);
                try {
                  localStorage.setItem(STORAGE_VIEW_KEY, next);
                } catch {
                  /* ignore */
                }
              }}
              className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-line bg-bg-panel text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
              aria-label={viewMode === 'grid' ? '详细信息视图' : '大图标视图'}
            >
              {viewMode === 'grid' ? <List size={14} /> : <LayoutGrid size={14} />}
            </button>
          </Tip>
        </div>

        {/* 目录列表展示区 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">
          {loading && listing == null && (
            <div className="flex items-center justify-center gap-2 py-16 text-ui text-ink-faint">
              <BrandSpinner size={14} color="var(--accent)" /> 正在读取…
            </div>
          )}

          {!loading && error && (
            <div className="py-12 text-center">
              <div className="mb-3 text-ui text-err">{error}</div>
              <button
                className="rounded-lg border border-line bg-bg-panel px-3 py-1.5 text-ui transition hover:bg-bg-hover"
                onClick={() => load(listing?.path || undefined)}
              >
                重试
              </button>
            </div>
          )}

          {!loading && !error && listing && listing.dirs.length === 0 && (
            <div className="rounded-xl px-4 py-12 text-center text-ui text-ink-faint">
              没有子文件夹了
            </div>
          )}

          {listing && sortedDirs.length > 0 && (
            <div
              className={`transition-opacity duration-150 ${
                loading ? 'pointer-events-none opacity-40' : 'opacity-100'
              }`}
            >
              {viewMode === 'grid' ? (
                <div className="grid grid-cols-4 gap-2.5 p-1">
                  {sortedDirs.map((d) => {
                    const isSelected = multi ? cart.has(d.path) : selectedDir?.path === d.path;
                    return (
                      <div
                        key={d.path}
                        className={`group relative flex flex-col items-center justify-between rounded-xl border p-2.5 text-center transition ${
                          isSelected
                            ? 'border-accent/40 bg-accent/10 shadow-sm'
                            : 'border-transparent bg-bg-panel/40 hover:border-line hover:bg-bg-panel/90'
                        }`}
                      >
                        {/* 勾选 / 单选按钮（大图标模式） */}
                        <button
                          type="button"
                          onClick={(e) => (multi ? toggleSelect(d, e) : toggleRadio(d, e))}
                          aria-label={
                            multi
                              ? isSelected
                                ? `取消勾选 ${d.name}`
                                : `勾选 ${d.name}`
                              : isSelected
                                ? `取消选择 ${d.name}`
                                : `选择 ${d.name}`
                          }
                          className="absolute left-1.5 top-1.5 z-10 flex size-6 items-center justify-center rounded-md transition-transform active:scale-90"
                        >
                          {multi ? (
                            <span
                              className={`flex size-[16px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent text-bg shadow-sm'
                                  : 'border-line/90 bg-bg/80 opacity-60 group-hover:border-ink-soft/60 group-hover:opacity-100'
                              }`}
                            >
                              {isSelected && <Check size={10} strokeWidth={3} />}
                            </span>
                          ) : (
                            <span
                              className={`flex size-[16px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent/20'
                                  : 'border-line/90 bg-bg/80 opacity-60 group-hover:border-ink-soft/60 group-hover:opacity-100'
                              }`}
                            >
                              {isSelected && <span className="size-1.5 rounded-full bg-accent shadow-sm" />}
                            </span>
                          )}
                        </button>

                        {/* 卡片下钻主体 */}
                        <Tip content={d.name + (d.mtime ? `\n修改时间：${formatMtime(d.mtime)}` : '')}>
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() => load(d.path)}
                            className="flex w-full flex-col items-center gap-1.5 pt-1 text-center transition active:scale-[0.98]"
                          >
                            <Folder
                              size={38}
                              strokeWidth={1.5}
                              className={`transition-colors ${
                                isSelected ? 'text-accent' : 'text-accent/80 group-hover:text-accent'
                              }`}
                            />
                            <div className="w-full">
                              <div className="line-clamp-2 break-all text-[12px] font-medium leading-normal pb-0.5 text-ink">
                                {d.name}
                              </div>
                              {d.mtime && (
                                <div className="mt-1 font-mono text-[10px] text-ink-faint">
                                  {formatMtime(d.mtime).split(' ')[0]}
                                </div>
                              )}
                            </div>
                          </button>
                        </Tip>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-1">
                  {sortedDirs.map((d) => {
                    const isSelected = multi ? cart.has(d.path) : selectedDir?.path === d.path;
                    return (
                      <div
                        key={d.path}
                        className="group flex items-center rounded-xl transition hover:bg-bg-panel/70"
                      >
                        {/* 圆形 Checkbox / Radio 按钮（详细信息模式） */}
                        <button
                          type="button"
                          onClick={(e) => (multi ? toggleSelect(d, e) : toggleRadio(d, e))}
                          aria-label={
                            multi
                              ? isSelected
                                ? `取消勾选 ${d.name}`
                                : `勾选 ${d.name}`
                              : isSelected
                                ? `取消选择 ${d.name}`
                                : `选择 ${d.name}`
                          }
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-transform active:scale-90"
                        >
                          {multi ? (
                            <span
                              className={`flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent text-bg shadow-sm'
                                  : 'border-line/90 bg-bg-panel/40 group-hover:border-ink-soft/60'
                              }`}
                            >
                              {isSelected && <Check size={11} strokeWidth={3} />}
                            </span>
                          ) : (
                            <span
                              className={`flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-all ${
                                isSelected
                                  ? 'border-accent bg-accent/20'
                                  : 'border-line/90 bg-bg-panel/40 group-hover:border-ink-soft/60'
                              }`}
                            >
                              {isSelected && <span className="size-2 rounded-full bg-accent shadow-sm" />}
                            </span>
                          )}
                        </button>

                        {/* 下钻进入主体 */}
                        <Tip content={d.name} onlyOverflow>
                          <button
                            disabled={loading}
                            onClick={() => load(d.path)}
                            onDoubleClick={() => load(d.path)}
                            className="flex min-h-[40px] min-w-0 flex-1 items-center gap-2.5 py-1.5 pr-3 text-left transition active:scale-[0.99]"
                          >
                            <Folder
                              size={16}
                              className={`shrink-0 transition-colors ${
                                isSelected ? 'text-accent' : 'text-ink-soft group-hover:text-ink'
                              }`}
                            />
                            <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">
                              {d.name}
                            </span>
                            {d.mtime && (
                              <span className="mr-1 shrink-0 font-mono text-[11px] text-ink-faint">
                                {formatMtime(d.mtime)}
                              </span>
                            )}
                            <ChevronRight size={14} className="shrink-0 text-ink-faint/40 group-hover:text-ink-soft" />
                          </button>
                        </Tip>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 购物车抽屉（仅在多选模式下启用） */}
        {multi && cartOpen && cart.size > 0 && (
          <div className="mx-5 mb-2 flex max-h-[36vh] flex-col rounded-2xl border border-line bg-bg-panel p-3 shadow-xl">
            <div className="flex items-center justify-between pb-2">
              <span className="text-[12px] font-semibold text-ink">
                已选文件夹 ({cart.size})
              </span>
              <button
                type="button"
                onClick={clearCart}
                className="rounded-lg px-2 py-0.5 text-[11px] text-ink-faint transition hover:text-err"
              >
                清空
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5 scroll-quiet">
              {Array.from(cart.values()).map((item) => (
                <div
                  key={item.path}
                  className="flex items-center gap-2 rounded-xl bg-bg px-3 py-1.5"
                >
                  <Folder size={14} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <Tip content={item.name} onlyOverflow>
                      <div className="truncate text-ui font-medium text-ink">{item.name}</div>
                    </Tip>
                    <Tip content={item.path} onlyOverflow>
                      <div className="truncate font-mono text-[10.5px] text-ink-faint">{item.path}</div>
                    </Tip>
                  </div>
                  <Tip content="移除">
                    <button
                      type="button"
                      onClick={(e) => removeFromCart(item.path, e)}
                      aria-label={`移除 ${item.name}`}
                      className="flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint transition hover:text-ink active:scale-90"
                    >
                      <X size={13} />
                    </button>
                  </Tip>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 底部操作条 */}
        <div className="flex items-center justify-between border-t border-line px-5 py-3.5">
          {multi && cart.size > 0 ? (
            <>
              <button
                onClick={() => setCartOpen((v) => !v)}
                className="flex items-center gap-1.5 rounded-xl border border-line bg-bg-panel px-3 py-1.5 text-ui font-medium text-ink transition hover:bg-bg-hover active:scale-95"
              >
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-accent text-[10px] font-bold text-bg">
                  {cart.size}
                </span>
                <span>已选文件夹</span>
                <ChevronUp
                  size={13}
                  className={`shrink-0 text-ink-faint transition-transform duration-200 ${
                    cartOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={handleConfirm}
                  className="rounded-lg bg-ink px-4 py-1.5 text-ui font-medium text-bg transition hover:opacity-85 active:scale-95"
                >
                  确认选择 ({cart.size})
                </button>
              </div>
            </>
          ) : (
            <>
              <Tip content={selectedDir?.path || listing?.path} onlyOverflow disabled={!selectedDir && !listing?.path}>
                <div className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
                  {selectedDir ? (
                    <span className="font-medium text-accent">已选: {selectedDir.name}</span>
                  ) : canPick ? (
                    `当前: ${listing!.path}`
                  ) : (
                    '双击或点右侧进入目标文件夹'
                  )}
                </div>
              </Tip>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!canConfirm}
                  onClick={handleConfirm}
                  className="rounded-lg bg-ink px-4 py-1.5 text-ui font-medium text-bg transition hover:opacity-85 disabled:opacity-40"
                >
                  {selectedDir ? `选择 "${selectedDir.name}"` : '选择此文件夹'}
                </button>
              </div>
            </>
          )}
        </div>

        {/* 排序方式下拉菜单（Portal 到 body，避免弹窗内部裁剪） */}
        {sortMenuOpen &&
        createPortal(
          <>
            <div
              data-airspace-safe="folder-browser-sort-menu"
              className={`fixed inset-0 z-[60] ${sortMenuLeaving ? 'overlay-out pointer-events-none' : 'overlay-in'}`}
              onClick={() => setSortOpen(false)}
            />
            <div
              style={(() => {
                const r = sortBtnRef.current?.getBoundingClientRect();
                if (!r) return {};
                return {
                  position: 'fixed',
                  top: r.bottom + 6,
                  right: window.innerWidth - r.right,
                  zIndex: 61,
                };
              })()}
              className={`w-48 overflow-hidden rounded-xl border border-line bg-bg-panel p-1 shadow-2xl ${
                sortMenuLeaving ? 'pop-out pointer-events-none' : 'pop-in'
              }`}
            >
              <div className="px-2.5 py-1 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase">
                排序方式
              </div>
              {SORT_OPTIONS.map((opt) => {
                const active = sortMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    onClick={() => {
                      setSortMode(opt.id);
                      try {
                        localStorage.setItem(STORAGE_SORT_KEY, opt.id);
                      } catch {
                        /* ignore */
                      }
                      setSortOpen(false);
                    }}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-ui transition ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-ink hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    <span>{opt.label}</span>
                    {active && <Check size={13} className="shrink-0 text-accent" />}
                  </button>
                );
              })}
            </div>
          </>,
          document.body,
        )}
      </div>
    </OverlaySurface>
  );
}
