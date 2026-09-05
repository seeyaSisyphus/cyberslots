/**
 * FolderBrowser — 手机端远程目录浏览器（新建对话弹层的「浏览电脑文件夹」入口）。
 *
 * 数据源 fs.browse（桌面 RpcHandler）：缺省 path 列根层盘符，逐层点入；
 * 选定具体目录后经 onPick 回传 cwd，由 HomePage 走既有 session.create 创建
 * （未受信任目录仍会被桌面信任门拦截并提示）。只读浏览，不含文件。
 */

import { useCallback, useEffect, useState } from 'react';

import type { RemoteFsListing } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useKeyboardInset } from '../hooks/useKeyboardInset';

export function FolderBrowser({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (cwd: string) => void }): JSX.Element | null {
  const [listing, setListing] = useState<RemoteFsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // 进/离场动画：关闭先播滑出，播完才卸载（open 由父级驱动）
  const { mounted, leaving } = useEnterLeave(open, 240);
  const kbInset = useKeyboardInset();

  const load = useCallback((p?: string): void => {
    setLoading(true);
    setError('');
    client
      .call<RemoteFsListing>('fs.browse', p === undefined ? {} : { path: p })
      .then(setListing)
      .catch((err) => {
        const code = (err as { code?: number }).code;
        setError(code === -32602 ? '目录不可访问或已被移动' : '读取失败（连接可能已断开）');
      })
      .finally(() => setLoading(false));
  }, []);

  // 组件常驻保活挂动画状态机：仅在 open 翻真时拉取（首挂不白打 RPC，
  // 重开永远刷新；loading 期间旧 listing 不渲染，无陈旧内容闪现）。
  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const atRoots = listing != null && listing.path === '';
  // 根层只是盘符列表，必须落到具体目录才能选定。
  const canPick = listing != null && !atRoots && !loading;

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
            disabled={loading || atRoots}
            onClick={() => load()}
            title="此电脑（盘符列表）"
            className="shrink-0 rounded-xl bg-bg-panel px-2.5 py-1.5 text-[13px] transition active:scale-95 active:bg-bg-hover"
            style={{ opacity: loading || atRoots ? 0.4 : 1 }}
          >
            💻
          </button>
          <button
            disabled={loading || !listing?.parent}
            onClick={() => listing?.parent && load(listing.parent)}
            title="上级"
            className="shrink-0 rounded-xl bg-bg-panel px-3 py-1.5 text-[13px] transition active:scale-95 active:bg-bg-hover"
            style={{ opacity: loading || !listing?.parent ? 0.4 : 1 }}
          >
            ↑
          </button>
          <div
            className="min-w-0 flex-1 truncate rounded-xl bg-bg-panel px-3 py-1.5 font-mono text-[11.5px]"
            style={{ color: atRoots ? 'var(--ink-faint)' : 'var(--ink)' }}
            title={listing?.path}
          >
            {listing == null ? '…' : atRoots ? '此电脑' : listing.path}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-1">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-8 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
              <BrandSpinner size={14} /> 正在读取…
            </div>
          )}
          {!loading && error && (
            <div className="py-6 text-center">
              <div className="mb-3 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                {error}
              </div>
              <button
                className="rounded-lg px-3 py-1.5 text-[12px]"
                style={{ border: '1px solid var(--line)' }}
                onClick={() => load(listing?.path || undefined)}
              >
                重试
              </button>
            </div>
          )}
          {!loading && !error && listing && listing.dirs.length === 0 && (
            <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
              没有子文件夹了
            </div>
          )}
          {!loading && !error && listing && listing.dirs.length > 0 && (
            <>
              <div className="grid grid-cols-3 gap-1.5">
                {listing.dirs.map((d) => (
                  <button
                    key={d.path}
                    disabled={loading}
                    onClick={() => load(d.path)}
                    title={d.name}
                    className="truncate rounded-xl bg-bg-panel px-2.5 py-2 text-left text-[12px] font-medium text-ink transition active:scale-95 active:bg-bg-hover"
                  >
                    📁 {d.name}
                  </button>
                ))}
              </div>
              {listing.truncated && (
                <div className="pt-1.5 text-center text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                  子目录过多，仅显示前 1000 个
                </div>
              )}
            </>
          )}
        </div>

        {/* 底部选定条 */}
        <div className="flex items-center gap-2 px-4 pb-5 pt-3">
          <div className="min-w-0 flex-1 truncate text-[11px]" style={{ color: 'var(--ink-faint)' }} title={listing?.path}>
            {canPick ? `已选 ${listing!.path}` : '进入目标文件夹后点「选择」'}
          </div>
          <button
            disabled={!canPick}
            onClick={() => canPick && onPick(listing!.path)}
            className="shrink-0 rounded-lg px-4 py-1.5 text-[12.5px] font-medium text-white"
            style={{ background: 'var(--accent)', opacity: canPick ? 1 : 0.4 }}
          >
            选择此文件夹
          </button>
        </div>
      </div>
    </div>
  );
}
