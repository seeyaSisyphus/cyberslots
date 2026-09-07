import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, Check, ChevronRight, ChevronUp, Folder, FolderPlus, Monitor, X } from 'lucide-react';

import type { RemoteFsListing } from '@shared/remote';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { useOverlayTransition, MODAL_DURATION } from '../hooks/useOverlayTransition';
import { useEscClose } from '../hooks/useEscClose';

export interface FolderBrowserModalProps {
  open: boolean;
  onClose: () => void;
  onPick: (folders: string[]) => void;
  title?: string;
}

export function FolderBrowserModal({
  open,
  onClose,
  onPick,
  title,
}: FolderBrowserModalProps): JSX.Element | null {
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
  useEscClose(open, onClose);

  const [listing, setListing] = useState<RemoteFsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [cart, setCart] = useState<Map<string, { name: string; path: string }>>(() => new Map());
  const [cartOpen, setCartOpen] = useState(false);

  const load = useCallback((p?: string): void => {
    setLoading(true);
    setError('');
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
      setCartOpen(false);
      void load();
    }
  }, [open, load]);

  const atRoots = listing != null && listing.path === '';
  const canPick = listing != null && !atRoots && !loading;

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

  const handleConfirm = (): void => {
    if (cart.size > 0) {
      const all = Array.from(cart.values()).map((item) => item.path);
      onPick(all);
    } else if (canPick) {
      onPick([listing!.path]);
    }
    onClose();
  };

  if (!mounted) return null;

  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';

  return createPortal(
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/40 ${backdropCls}`}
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
              className="rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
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
              onClick={() => {
                if (!loading && !atRoots) load();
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
              {loading && <BrandSpinner size={12} />}
            </div>
          </Tip>
        </div>

        {/* 目录列表展示区 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">
          {loading && listing == null && (
            <div className="flex items-center justify-center gap-2 py-16 text-ui text-ink-faint">
              <BrandSpinner size={14} /> 正在读取…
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

          {listing && listing.dirs.length > 0 && (
            <div
              className={`space-y-1 transition-opacity duration-150 ${
                loading ? 'pointer-events-none opacity-40' : 'opacity-100'
              }`}
            >
              {listing.dirs.map((d) => {
                const isSelected = cart.has(d.path);
                return (
                  <div
                    key={d.path}
                    className={`group flex items-center rounded-xl transition ${
                      isSelected ? 'bg-accent/10' : 'hover:bg-bg-panel/70'
                    }`}
                  >
                    {/* 圆形 Checkbox */}
                    <button
                      type="button"
                      onClick={(e) => toggleSelect(d, e)}
                      aria-label={isSelected ? `取消勾选 ${d.name}` : `勾选 ${d.name}`}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-transform active:scale-90"
                    >
                      <span
                        className={`flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-all ${
                          isSelected
                            ? 'border-accent bg-accent text-bg shadow-sm'
                            : 'border-line/90 bg-bg-panel/40 group-hover:border-ink-soft/60'
                        }`}
                      >
                        {isSelected && <Check size={11} strokeWidth={3} />}
                      </span>
                    </button>

                    {/* 下钻进入主体 */}
                    <Tip content={d.name} onlyOverflow>
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => load(d.path)}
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
                        <ChevronRight size={14} className="shrink-0 text-ink-faint/40 group-hover:text-ink-soft" />
                      </button>
                    </Tip>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 购物车抽屉 */}
        {cartOpen && cart.size > 0 && (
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
          {cart.size > 0 ? (
            <>
              <button
                type="button"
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
              <Tip content={listing?.path} onlyOverflow disabled={!listing?.path}>
                <div className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
                  {canPick ? `当前: ${listing!.path}` : '双击或点右侧进入目标文件夹'}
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
                  disabled={!canPick}
                  onClick={handleConfirm}
                  className="rounded-lg bg-ink px-4 py-1.5 text-ui font-medium text-bg transition hover:opacity-85 disabled:opacity-40"
                >
                  选择此文件夹
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
