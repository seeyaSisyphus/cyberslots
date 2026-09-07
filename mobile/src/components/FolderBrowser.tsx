/**
 * FolderBrowser — 手机端远程目录浏览器（新建对话弹层的「浏览电脑文件夹」入口）。
 *
 * 数据源 fs.browse（桌面 RpcHandler）：缺省 path 列根层盘符，逐层点入；
 * 选定具体目录后经 onPick 回传 cwd，由 HomePage 走既有 session.create 创建
 * （未受信任目录仍会被桌面信任门拦截并提示）。只读浏览，不含文件。
 */

import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, Check, ChevronRight, ChevronUp, Folder, Monitor, X } from 'lucide-react';

import type { RemoteFsListing } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';

export function FolderBrowser({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (cwd: string, allSelected?: string[]) => void;
}): JSX.Element | null {
  const [listing, setListing] = useState<RemoteFsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [cart, setCart] = useState<Map<string, { name: string; path: string }>>(() => new Map());
  const [cartOpen, setCartOpen] = useState(false);

  // 进/离场动画：关闭先播滑出，播完才卸载（open 由父级驱动）
  const { mounted, leaving } = useEnterLeave(open, 240);
  const kbInset = useKeyboardInset();

  const atRoots = listing != null && listing.path === '';
  const canPick = listing != null && !atRoots && !loading;
  const canGoUp = listing != null && !atRoots && Boolean(listing.parent);

  // 系统返回键拦截：
  // 1. 购物车展开时优先收起购物车
  // 2. 在子目录中时返回上一级目录
  // 3. 已经在顶层（根目录）时才关闭整个目录浏览器
  useBackIntercept(open && cartOpen, () => setCartOpen(false), { modal: 'folder-browser-cart' });
  useBackIntercept(
    open && !cartOpen && canGoUp,
    () => {
      if (listing?.parent) void load(listing.parent);
    },
    { modal: 'folder-browser-up' },
  );
  useBackIntercept(open && !cartOpen && !canGoUp, onClose, { modal: 'folder-browser' });
  const load = useCallback((p?: string): void => {
    setLoading(true);
    setError('');
    client
      .call<RemoteFsListing>('fs.browse', p === undefined ? {} : { path: p })
      .then(setListing)
      .catch((err: unknown) => {
        const code = err && typeof err === 'object' && 'code' in err ? Number((err as { code: unknown }).code) : undefined;
        setError(code === -32602 ? '目录不可访问或已被移动' : '读取失败（连接可能已断开）');
      })
      .finally(() => setLoading(false));
  }, []);

  // 组件常驻保活挂动画状态机：仅在 open 翻真时拉取并重置购物车
  useEffect(() => {
    if (open) {
      setCart(new Map());
      setCartOpen(false);
      void load();
    }
  }, [open, load]);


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
    if (cart.size > 0) {
      const all = Array.from(cart.values()).map((item) => item.path);
      onPick(all[0]!, all);
    } else if (canPick) {
      onPick(listing!.path, [listing!.path]);
    }
  };
  if (!mounted) return null;
  return (
    <div
      className={`fixed inset-0 z-50 flex items-end justify-center bg-black/40 ${leaving ? 'sheet-overlay-out' : 'sheet-overlay-in'}`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      onClick={onClose}
    >
      <div
        className={`flex max-h-[82vh] w-full max-w-md flex-col rounded-t-[20px] ${leaving ? 'sheet-dock-out' : 'sheet-dock-in'}`}
        style={{
          background: 'var(--bg)',
          marginBottom: kbInset || undefined,
          maxHeight: kbInset ? `calc(82vh - ${kbInset}px)` : undefined,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 pb-2 pt-3">
          <span className="text-[13px] font-medium">选择电脑上的文件夹</span>
          <button onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink" aria-label="关闭">
            ✕
          </button>
        </div>

        {/* 导航条：根层（此电脑）/ 上级 / 当前路径 */}
        <div className="flex items-center gap-2 px-4 pb-2">
          <button
            type="button"
            disabled={loading || atRoots}
            onClick={() => load()}
            title="此电脑（盘符列表）"
            className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-bg-panel text-ink-soft transition active:scale-95 active:bg-bg-hover hover:text-ink disabled:opacity-40"
          >
            <Monitor size={15} />
          </button>
          <button
            type="button"
            disabled={loading || !listing?.parent}
            onClick={() => listing?.parent && load(listing.parent)}
            title="上级"
            className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-bg-panel text-ink-soft transition active:scale-95 active:bg-bg-hover hover:text-ink disabled:opacity-40"
          >
            <ArrowUp size={15} />
          </button>
          <div
            className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-xl bg-bg-panel px-3 py-1.5 font-mono text-[11.5px]"
            style={{ color: atRoots ? 'var(--ink-faint)' : 'var(--ink)' }}
            title={listing?.path}
          >
            <span className="truncate">{listing == null ? '…' : atRoots ? '此电脑' : listing.path}</span>
            {loading && <BrandSpinner size={12} />}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-1">
          {loading && listing == null && (
            <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-ink-faint">
              <BrandSpinner size={14} /> 正在读取…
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
                重试
              </button>
            </div>
          )}
          {!loading && !error && listing && listing.dirs.length === 0 && (
            <div className="rounded-xl px-3 py-6 text-center text-[12px] text-ink-faint">
              没有子文件夹了
            </div>
          )}
          {listing && listing.dirs.length > 0 && (
            <>
              <div
                className={`space-y-1 transition-opacity duration-150 ${
                  loading ? 'opacity-40 pointer-events-none' : 'opacity-100'
                }`}
              >
                {listing.dirs.map((d) => {
                  const isSelected = cart.has(d.path);
                  return (
                    <div
                      key={d.path}
                      className={`group flex items-center rounded-xl transition ${
                        isSelected ? 'bg-accent/10' : 'hover:bg-bg-panel/60 active:bg-bg-panel/90'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={(e) => toggleSelect(d, e)}
                        aria-label={isSelected ? `取消勾选 ${d.name}` : `勾选 ${d.name}`}
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-transform active:scale-90"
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
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => load(d.path)}
                        className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 py-2 pr-3 text-left transition active:scale-[0.99]"
                      >
                        <Folder
                          size={16}
                          className={`shrink-0 transition-colors ${
                            isSelected ? 'text-accent' : 'text-ink-soft group-hover:text-ink'
                          }`}
                        />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                          {d.name}
                        </span>
                        <ChevronRight size={14} className="shrink-0 text-ink-faint/40 group-hover:text-ink-soft" />
                      </button>
                    </div>
                  );
                })}
              </div>
              {listing.truncated && (
                <div className="pt-2 text-center text-[10.5px] text-ink-faint">
                  子目录过多，仅显示前 1000 个
                </div>
              )}
            </>
          )}
        </div>

        {/* 购物车已选面板（展开时展示） */}
        {cartOpen && cart.size > 0 && (
          <div className="mx-4 mb-2 flex max-h-[36vh] flex-col rounded-2xl bg-bg-panel p-3 shadow-xl">
            <div className="flex items-center justify-between pb-2">
              <span className="text-[12px] font-semibold text-ink">
                已选文件夹 ({cart.size})
              </span>
              <button
                type="button"
                onClick={clearCart}
                className="rounded-lg px-2 py-0.5 text-[11px] text-ink-faint transition hover:text-err active:bg-bg-hover"
              >
                清空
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
                    aria-label={`移除 ${item.name}`}
                    className="flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint transition hover:text-ink active:scale-90"
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 底部操作条 */}
        <div className="flex items-center gap-2 px-4 pb-5 pt-3">
          {cart.size > 0 ? (
            <>
              <button
                type="button"
                onClick={() => setCartOpen((v) => !v)}
                className="flex min-w-0 flex-1 items-center gap-1.5 truncate rounded-xl bg-bg-panel px-3 py-2 text-[12px] font-medium text-ink transition active:scale-95"
              >
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-accent text-[10px] font-bold text-bg">
                  {cart.size}
                </span>
                <span className="truncate">已选文件夹</span>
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
                className="shrink-0 rounded-xl bg-accent px-4 py-2 text-[12.5px] font-medium text-white shadow-sm transition active:scale-95"
              >
                确认选择 ({cart.size})
              </button>
            </>
          ) : (
            <>
              <div
                className="min-w-0 flex-1 truncate text-[11px] text-ink-faint"
                title={listing?.path}
              >
                {canPick ? `当前: ${listing!.path}` : '点击文件夹进入'}
              </div>
              <button
                type="button"
                disabled={!canPick}
                onClick={handleConfirm}
                className="shrink-0 rounded-xl bg-accent px-4 py-2 text-[12.5px] font-medium text-white transition active:scale-95"
                style={{ opacity: canPick ? 1 : 0.4 }}
              >
                选择此文件夹
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
