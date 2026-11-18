/**
 * WorkspaceSheet — 手机端会话级工作区调整（对应桌面 SessionWorkspaceDialog）。
 *
 * 查看/切换工作目录/移除目录/经 fs.browse 浏览添加；全部动作走
 * session.workspaceUpdate 唯一入口（桌面侧含信任门、指纹绑定工作区实体、
 * 引擎热重启续接）。ambiguous = 同集合命中多个工作区实体，选一个重试；
 * untrusted = 新根未过信任门，确认后 trust.confirm 再重试原动作。
 * 展示与交互三条纪律：① 隔离会话的检出路径一律经 worktreeEntries 换回源仓库名/源路径
 * （cs-MMDD-xxxx 检出目录名对用户无意义）；② 切目录引发的后台引擎热重启对用户透明——
 * 反馈内聚到目标行（副标题「正在同步引擎…」500ms 防闪），抽屉布局零位移，绝不插入
 * 底部动态行把弹窗顶起再跌落；③ RPC 返回即乐观 patchSession 写回 cwd/status，消除
 * refreshSessions 回流前的旧态空窗（旧实现 acting=false 撞上 store 旧 idle → 二连闪）。
 */

import { useEffect, useRef, useState } from 'react';

import type { RemoteSessionWorkspaceUpdateResult, RemoteWorkspaceEntry, SafeSessionMeta } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { baseName } from '@shared/format';
import { BrandSpinner } from './BrandSpinner';
import { FolderBrowser } from './FolderBrowser';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useSheetTrack } from '../hooks/useSheetTrack';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useKeyboardInset } from '../hooks/useKeyboardInset';

/** 与桌面 SessionWorkspaceDialog 同口径的路径比较键。 */
const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 「同步引擎」防闪定时器句柄的具名契约（模块内自用，禁止 ReturnType<typeof> 裸露）。 */
type SyncDelayTimer = ReturnType<typeof setTimeout>;

interface UpdateArgs {
  members?: string[];
  activeCwd?: string;
  workspaceId?: string;
}

export function WorkspaceSheet({
  open,
  meta,
  onClose,
  onChanged,
}: {
  open: boolean;
  meta: SafeSessionMeta;
  onClose: () => void;
  onChanged: (meta: SafeSessionMeta) => void;
}): JSX.Element | null {
  const showToast = useRemoteStore((s) => s.showToast);
  const patchSession = useRemoteStore((s) => s.patchSession);
  const t = useT();
  // 进/离场动画：关闭先播滑出，播完才卸载（open 由父级驱动）
  const { mounted, leaving } = useEnterLeave(open, 240);
  const { trackRef, cardRef, measured } = useSheetTrack(mounted);
  const kbInset = useKeyboardInset();
  const [roots, setRoots] = useState<string[]>(() =>
    meta.workspaceRoots?.length ? [...meta.workspaceRoots] : meta.cwd ? [meta.cwd] : [],
  );
  const [acting, setActing] = useState(false);
  /** 当前在途动作锁定的目标目录（切目录=该目录；增删=本次提交整体，null=空闲）。
   *  行内反馈与并发互斥都锚在它上面，不再用全局遮罩。 */
  const [actingRoot, setActingRoot] = useState<string | null>(null);
  /** 切目录在途超过 500ms 才亮出「正在同步引擎…」副标题——热重启通常数百毫秒内
   *  完成，瞬时不亮字消除「闪现一行又消失」的二次打扰。 */
  const [syncingSlow, setSyncingSlow] = useState(false);
  const syncTimerRef = useRef<SyncDelayTimer | null>(null);
  /** 乐观 cwd：apply 成功后立即更新徽标归属，不等 onChanged 的父级回流。 */
  const [optimisticCwd, setOptimisticCwd] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [ambiguous, setAmbiguous] = useState<RemoteWorkspaceEntry[] | null>(null);
  const [trustAsk, setTrustAsk] = useState<{ engine: string; cwd: string } | null>(null);
  /** 最近一次提交的动作：ambiguous/untrusted 解决后原样重试。 */
  const pendingRef = useRef<UpdateArgs | undefined>(undefined);
  // 工作区弹层内的二级浮层（FolderBrowser 自身已内置拦截，此处管理状态浮层）：系统返回先逐级关闭，最后才关整个工作区弹层。
  useBackIntercept(open && !!ambiguous, () => setAmbiguous(null), { modal: 'workspace-ambiguous' });
  useBackIntercept(open && !!trustAsk, () => setTrustAsk(null), { modal: 'workspace-trust' });
  // 关闭整个工作区弹层时同步收起内部二级浮层，避免历史栈里残留子级。
  const close = (): void => {
    setShowAdd(false);
    setAmbiguous(null);
    setTrustAsk(null);
    onClose();
  };

  // 状态取实时值：meta 是打开抽屉时的快照（仅 onChanged 才换），引擎热重启完成后的
  // status 回流必须走 store 订阅——否则「会话进行中」提示在重启结束后残留不消。
  const liveStatus = useRemoteStore((s) => s.sessions.find((x) => x.id === meta.id)?.status);
  const status = liveStatus ?? meta.status;
  // 交互闸门只看「回合在途」：主进程 sessionWorkspaceUpdate 对 starting/running/awaiting
  // 一律拒绝，但切目录引发的 starting 是本抽屉自己触发的后台热重启——RPC 已返回成功、
  // cwd 已落账，对用户透明即可；拦截上一轮热重启的残余窗口靠 actingRoot 乐观补丁收口
  //（patchSession 已把 status 写成 starting，此处仍要把它当可交互态，不能锁死面板）。
  const turnBusy = status === 'running' || status === 'awaiting';
  // 当前 cwd 的单一真源链：RPC 成功的乐观补丁 > 打开时的 meta 快照。
  // 徽标归属随行内反馈即时翻转，不等父级 onChanged 回流。
  const activeCwd = optimisticCwd ?? meta.cwd;
  const actionLock = acting || !!actingRoot;

  /** 隔离会话的检出路径（userData\worktrees\…\cs-MMDD-xxxx）对用户无意义：
   *  展示换回源仓库名/源路径；直通目录（非 git，未隔离）不在映射内，原样展示。 */
  const sourceOf = (root: string): string =>
    meta.worktreeEntries?.find((e) => normPath(e.path) === normPath(root))?.sourceRepo ?? root;

  // 组件常驻保活挂动画状态机：重开时按最新 meta 复位内部态
  //（原先随关闭整体卸载自然复位，现只在 open 翻真时同步；onChanged 路径已自行 setRoots）。
  useEffect(() => {
    if (!open) return;
    setRoots(meta.workspaceRoots?.length ? [...meta.workspaceRoots] : meta.cwd ? [meta.cwd] : []);
    setOptimisticCwd(null);
    setActingRoot(null);
    setShowAdd(false);
    setAmbiguous(null);
    setTrustAsk(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const clearSyncTimer = (): void => {
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    setSyncingSlow(false);
  };

  const apply = async (args: UpdateArgs): Promise<void> => {
    if (acting) return;
    setActing(true);
    // 切目录在途超 500ms 才亮副标题：热重启多数在数百毫秒内收口，瞬时不亮字。
    // 增删目录（members）走全局 acting 互斥，不锚定单行。
    if (args.activeCwd) {
      setActingRoot(args.activeCwd);
      syncTimerRef.current = setTimeout(() => setSyncingSlow(true), 500);
    }
    try {
      pendingRef.current = args;
      const r = await client.call<RemoteSessionWorkspaceUpdateResult>(
        'session.workspaceUpdate',
        { sessionId: meta.id, ...args },
        60_000,
      );
      if (r.ambiguous && r.ambiguous.length > 0) {
        setAmbiguous(r.ambiguous);
        return;
      }
      if (r.untrusted) {
        setTrustAsk({ engine: r.untrusted.engine, cwd: r.untrusted.cwd });
        return;
      }
      const nextCwd = r.meta.cwd ?? args.activeCwd ?? null;
      const nextRoots = r.meta.workspaceRoots?.length ? [...r.meta.workspaceRoots] : r.meta.cwd ? [r.meta.cwd] : [];
      setRoots(nextRoots);
      setOptimisticCwd(nextRoots.find((x) => nextCwd && normPath(x) === normPath(nextCwd)) ?? null);
      // 乐观补丁消除 store 旧态空窗：acting=false 与 refreshSessions 回流之间，
      // liveStatus 若仍停在旧 idle 会让面板把刚触发的热重启误判成「已就绪」。
      // 主进程 rehomeRuntime 在 RPC return 前已同步置 status='starting'，此补丁与其同值。
      patchSession(meta.id, {
        cwd: r.meta.cwd,
        workspaceId: r.meta.workspaceId,
        workspaceRoots: r.meta.workspaceRoots,
        status: r.meta.status,
      });
      onChanged(r.meta);
      // 切换目录给「已切到 X」的定向确认；增删目录给通用的「工作区已更新」。
      if (args.activeCwd && !args.members) {
        showToast(t('workspaceSwitchedTo', { name: baseName(sourceOf(r.meta.cwd ?? args.activeCwd)) }));
      } else {
        showToast(t('workspaceUpdated'));
      }
    } catch (err) {
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === 4009) showToast(t('workspaceBusyTurn'));
      else showToast((err instanceof Error ? err.message : '') || t('workspaceAdjustFailed'));
    } finally {
      setActing(false);
      setActingRoot(null);
      clearSyncTimer();
    }
  };

  const confirmTrust = async (): Promise<void> => {
    if (!trustAsk) return;
    setActing(true);
    try {
      await client.call('trust.confirm', { engine: trustAsk.engine, cwd: trustAsk.cwd }, 30_000);
      const args = pendingRef.current;
      setTrustAsk(null);
      if (args) await apply(args);
    } catch {
      showToast(t('trustFailed'));
    } finally {
      setActing(false);
    }
  };

  const switchActive = (root: string): void => {
    if (!actionLock && !turnBusy && normPath(root) !== normPath(activeCwd)) void apply({ activeCwd: root });
  };

  const removeRoot = (root: string): void => {
    if (actionLock || turnBusy || roots.length <= 1) return;
    void apply({ members: roots.filter((r) => normPath(r) !== normPath(root)) });
  };

  const addToRoots = (dir: string, all?: string[]): void => {
    setShowAdd(false);
    const targetDirs = all && all.length > 0 ? all : [dir];
    const toAdd = targetDirs.filter((d) => !roots.some((r) => normPath(r) === normPath(d)));
    if (toAdd.length === 0) {
      showToast(t('workspaceAlreadyIn'));
      return;
    }
    void apply({ members: [...roots, ...toAdd] });
  };

  if (!mounted) return null;
  return (
    <div
      className={`fixed inset-0 z-50 bg-black/40 ${leaving ? 'sheet-overlay-out' : 'sheet-overlay-in'}`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      onClick={close}
    >
      <div
        ref={trackRef}
        className={`sheet-track absolute inset-0 flex items-end justify-center ${leaving ? 'sheet-dock-out' : measured ? 'sheet-dock-in' : ''}`}
      >
      <div
        ref={cardRef}
        className="flex max-h-[82vh] w-full max-w-md flex-col rounded-t-sheet sheet-layer"
          style={{
            background: 'var(--bg)',
            marginBottom: kbInset || undefined,
            maxHeight: kbInset ? `calc(82vh - ${kbInset}px)` : undefined,
          }}
          onClick={(e) => e.stopPropagation()}
        >
        <div className="flex items-center justify-between px-4 pb-2 pt-3">
          <span className="text-[13px] font-medium">{t('workspace')}</span>
          <button onClick={close} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink" aria-label={t('close')}>
            ✕
          </button>
        </div>

        {ambiguous ? (
          /* 同集合命中多个工作区实体：选择后带 workspaceId 重试 */
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5">
            <p className="mb-2 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
              {t('workspaceAmbiguous')}
            </p>
            <div className="space-y-1.5">
              {ambiguous.map((w) => (
                <button
                  key={w.id}
                  disabled={acting}
                  onClick={() => {
                    setAmbiguous(null);
                    void apply({ ...(pendingRef.current ?? {}), workspaceId: w.id });
                  }}
                  className="flex w-full items-center gap-2 rounded-2xl bg-bg-panel p-3 text-left transition active:scale-[0.98] active:bg-bg-hover"
                >
                  <span className="text-[13px]">🗂</span>
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{w.name}</span>
                  <span className="shrink-0 text-[11px] text-ink-faint">
                    {t('workspaceFolderCount', { n: w.folderCount })}
                  </span>
                </button>
              ))}
            </div>
            <button
              onClick={() => setAmbiguous(null)}
              className="mt-3 w-full rounded-xl bg-bg-panel py-2.5 text-[12.5px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
            >
              {t('cancel')}
            </button>
          </div>
        ) : trustAsk ? (
          /* 新根未过信任门：确认后写信任记录并重试原动作 */
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5">
            <p className="text-[12px]" style={{ color: 'var(--ink)' }}>
              {t('trustAskTitle')}
            </p>
            <p className="mb-3 mt-1 break-all font-mono text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              {trustAsk.cwd}
            </p>
            <p className="mb-3 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
              {t('trustAskBody')}
            </p>
            <div className="flex gap-2.5">
              <button
                onClick={() => setTrustAsk(null)}
                className="flex-1 rounded-xl bg-bg-panel py-2.5 text-[12.5px] font-medium text-ink transition active:scale-[0.98] active:bg-bg-hover"
                disabled={acting}
              >
                {t('cancel')}
              </button>
              <button
                onClick={() => void confirmTrust()}
                className="flex-1 rounded-xl bg-accent py-2.5 text-[12.5px] font-medium text-white shadow-sm transition active:scale-[0.98] active:opacity-90"
                style={{ opacity: acting ? 0.5 : 1 }}
                disabled={acting}
              >
                {t('trustContinue')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-2">
              {roots.length === 0 && (
                <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
                  {t('workspaceNoRoots')}
                </div>
              )}
              <div className="space-y-1.5">
                {roots.map((r) => {
                  const isActive = normPath(r) === normPath(activeCwd);
                  const rowPending = actingRoot !== null && normPath(actingRoot) === normPath(r);
                  const rowLocked = actionLock && !rowPending;
                  return (
                    <div key={r} className="flex items-center gap-2.5 rounded-2xl bg-bg-panel p-3">
                      <span className="text-[13px]">📁</span>
                      <button className="min-w-0 flex-1 text-left" onClick={() => switchActive(r)} disabled={rowLocked || turnBusy} title={sourceOf(r)}>
                        <span className="block truncate text-[12.5px] font-medium text-ink">{baseName(sourceOf(r))}</span>
                        <span className="block truncate text-[10px] text-ink-faint">
                          {isActive ? t('workspaceCurrentDir') : rowPending && syncingSlow ? t('workspaceSyncingEngine') : sourceOf(r)}
                        </span>
                      </button>
                      {isActive ? (
                        <span className="flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium" style={{ background: 'var(--accent)', color: '#fff' }}>
                          {rowPending && <BrandSpinner size={10} color="#fff" />}
                          {t('workspaceActiveBadge')}
                        </span>
                      ) : (
                        <button
                          onClick={() => switchActive(r)}
                          disabled={rowLocked || turnBusy}
                          className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-hover px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95"
                          style={{ opacity: rowLocked || turnBusy ? 0.4 : 1 }}
                          title={t('workspaceSetActiveHint')}
                        >
                          {rowPending && <BrandSpinner size={10} color="var(--accent)" />}
                          {t('workspaceSwitch')}
                        </button>
                      )}
                      <button
                        onClick={() => removeRoot(r)}
                        disabled={rowLocked || turnBusy || roots.length <= 1}
                        className="shrink-0 p-1 text-[13px] text-ink-faint transition active:scale-90"
                        style={{ opacity: rowLocked || turnBusy || roots.length <= 1 ? 0.35 : 1 }}
                        title={roots.length <= 1 ? t('workspaceKeepOne') : t('workspaceRemove')}
                      >
                        ✕
                      </button>
                    </div>
                  );
                })}
              </div>
              <button
                onClick={() => setShowAdd(true)}
                disabled={actionLock || turnBusy}
                className="mt-1.5 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[12px]"
              >
                <span>➕</span>
                <span className="flex-1">{t('workspaceAddFolder')}</span>
              </button>
              {/* 忙碌提示常驻槽位：turnBusy 才填充，热重启（starting）与空闲同构空白。
                  高度由 leading 自然撑开但永不增删节点——抽屉布局零位移。 */}
              {turnBusy && (
                <div className="flex items-center justify-center gap-2 pt-2 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {t('workspaceBusyTurn')}
                </div>
              )}
            </div>
          </>
        )}

        <FolderBrowser open={showAdd} onClose={() => setShowAdd(false)} onPick={addToRoots} />
      </div>
      </div>
    </div>
  );
}
