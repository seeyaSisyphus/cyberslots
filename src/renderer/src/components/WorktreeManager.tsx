/**
 * WorktreeManager — 隔离工作区管理视图（设置 → 工具 → Worktree 隔离；契约 370，桌面独占）。
 *
 * 消费契约 365 归属锚点 + 契约 367 两级扫描的全量检出总览与治理：
 *   - 归属四态（活跃 / 已归档 / 孤儿 / 无归属）的单一真源在主进程（session/owner
 *     在场性组装），本组件只做标签映射，不自行反查；
 *   - 加载陈旧丢弃：每次加载/筛选切换 bump nonce，迟到的响应直接丢弃
 *    （筛选是本地过滤不重新拉取；但在途加载被作废时必须补一次新加载，
 *     否则界面会停在骨架态）；
 *   - 删除三段式闸：会话忙 → 禁用 + Tip 原因；脏/有未合流提交 → 确认框
 *    （脏文件样本全量滚动列出 + 「我了解改动将丢失」勾选门禁）后带 force 重试；
 *     分支去向按语义明示（会话引用/有未合入提交 = 保留；干净孤儿 = 连同删除）；
 *   - 删除成功乐观本地移除（dropLocal）：条目即刻消失，不等慢速全量重扫
 *    （重扫期间旧数据继续显示 = 用户感知「没有反馈」；重扫仅作对账，
 *     失败也不回灌——删除已成功，本地收敛即事实）；
 *   - 重扫在途可见：loading 且已有数据时筛选条右侧显示「正在刷新…」
 *    （刷新图标自转之外的文字级指示，删除后慢重扫期间用户可知系统在工作）；
 *   - 遗留任务分支区：托管判据 = 仓内 config branch.<name>.base（主进程口径），
 *     未合入提交删除须确认「难以找回」；挂在检出上的分支删除禁用。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, FolderOpen, GitBranch, MessageSquare, RefreshCw, Trash2 } from 'lucide-react';

import type { WorktreeManageBranch, WorktreeManageCheckout, WorktreeManageList } from '@shared/ipc';
import { pathBaseName } from '@shared/remote';

import { useLang, useT } from '../i18n';
import { copyText } from '../lib/clipboard';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';
import { IconButton } from './IconButton';
import { Section, Segmented } from './SettingsPrimitives';
import { Tip } from './Tip';

type Filter = 'all' | 'orphan' | 'pending' | 'clean';

/** 确认框目标：检出删除 / 遗留分支删除 / 批量干净孤儿清理。 */
type ConfirmTarget =
  | { kind: 'checkout'; item: WorktreeManageCheckout }
  | { kind: 'branch'; item: WorktreeManageBranch }
  | { kind: 'cleanup'; items: WorktreeManageCheckout[] };

/** 剥掉 ipcRenderer.invoke 的错误包装前缀（同 SettingsView 本地口径），只把主进程
 *  的真实原因交给用户。 */
function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /Error invoking remote method '[^']+':\s*(?:Error:\s*)?([\s\S]*)$/.exec(raw);
  return (m?.[1] || raw).trim();
}

/** 未合流提交判定（待合流胶囊 / force 闸 / 筛选共用）：有领先提交且未全并入基线。 */
function hasUnmergedCommits(c: Pick<WorktreeManageCheckout, 'commitsAhead' | 'merged'>): boolean {
  return c.commitsAhead > 0 && !c.merged;
}

/** 干净判定（「干净」筛选 / 批量清理候选）：无未提交改动且无未合流提交。 */
function isClean(c: WorktreeManageCheckout): boolean {
  return c.dirtyCount === 0 && !hasUnmergedCommits(c);
}

export function WorktreeManager(): JSX.Element {
  const t = useT();
  const lang = useLang();
  const [data, setData] = useState<WorktreeManageList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);
  const [ack, setAck] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  /** 陈旧丢弃 nonce：每次加载/筛选切换自增，迟到的响应比对不上即丢弃。 */
  const nonceRef = useRef(0);
  const loadingRef = useRef(true);
  loadingRef.current = loading;

  const load = useCallback(async () => {
    const n = ++nonceRef.current;
    setLoading(true);
    try {
      const result = await window.cyberslots.worktreeManageList();
      if (n !== nonceRef.current) return; // 迟到响应：丢弃
      setData(result);
      setError(null);
    } catch (err) {
      if (n !== nonceRef.current) return;
      setError(stripIpcError(err));
    } finally {
      if (n === nonceRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const changeFilter = useCallback(
    (id: string) => {
      setFilter(id as Filter);
      nonceRef.current += 1; // 筛选切换即作废在途加载（陈旧丢弃）
      if (loadingRef.current) void load(); // 在途结果被丢弃后必须补拉，否则会停在骨架
    },
    [load],
  );

  const withBusy = useCallback(async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusyKeys((prev) => new Set(prev).add(key));
    try {
      await fn();
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  /** 删除成功后的乐观本地移除：条目必须即刻消失，不等慢速全量重扫
   *  （重扫期间旧数据继续显示 = 用户感知「没有反馈」）。随后 load() 全量对账；
   *  重扫失败也不回灌——删除已成功，本地收敛即事实。 */
  const dropLocal = useCallback((drop: { paths?: string[]; branches?: Array<{ repoRoot: string; branch: string }> }) => {
    setData((prev) => {
      if (!prev) return prev;
      const pathSet = new Set(drop.paths ?? []);
      const branchSet = new Set((drop.branches ?? []).map((b) => `${b.repoRoot}#${b.branch}`));
      return {
        checkouts: prev.checkouts.filter((c) => !pathSet.has(c.path)),
        branches: prev.branches.filter((b) => !branchSet.has(`${b.repoRoot}#${b.branch}`)),
      };
    });
  }, []);

  const openOwnerSession = useCallback((sessionId: string) => {
    useChatStore.getState().closeNavigationOverlays();
    useChatStore.getState().selectSession(sessionId);
  }, []);

  /** CONFIRM_REQUIRED 兜底（框打开期间检出变脏/分支多了提交的竞态）：重拉列表
   *  并用新鲜数据重开对应确认框（脏态带勾选门禁）；条目已被外部删掉则收框。 */
  const reopenWithFresh = useCallback(async (target: ConfirmTarget): Promise<boolean> => {
    try {
      const fresh = await window.cyberslots.worktreeManageList();
      setData(fresh);
      setAck(false);
      if (target.kind === 'checkout') {
        const now = fresh.checkouts.find((x) => x.path === target.item.path);
        if (!now) {
          setConfirm(null);
          return true;
        }
        setConfirm({ kind: 'checkout', item: now });
        return true;
      }
      if (target.kind === 'branch') {
        const now = fresh.branches.find((x) => x.repoRoot === target.item.repoRoot && x.branch === target.item.branch);
        if (!now) {
          setConfirm(null);
          return true;
        }
        setConfirm({ kind: 'branch', item: now });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  /** 点删除检出：恒弹确认框（三态文案：干净可安全删 / 脏列文件样本 + 勾选门禁 /
   *  未合流明示分支去向）。忙会话引用由禁用态拦截（这里双保险）。 */
  const requestDeleteCheckout = useCallback((item: WorktreeManageCheckout) => {
    if (item.session?.busy) return;
    setAck(false);
    setConfirm({ kind: 'checkout', item });
  }, []);

  const requestDeleteBranch = useCallback(
    (item: WorktreeManageBranch) => {
      if (item.checkoutPath) return;
      // 干净（已合并/无新增提交且基线记录在）直删；未合入或不可知先弹确认框。
      // 直删遇 CONFIRM_REQUIRED（竞态）= 重拉数据后弹框。
      if (item.base !== null && (item.merged || item.commitsAhead === 0)) {
        void withBusy(`${item.repoRoot}#${item.branch}`, async () => {
          try {
            await window.cyberslots.worktreeManageDeleteBranch({ repoRoot: item.repoRoot, branch: item.branch });
            dropLocal({ branches: [{ repoRoot: item.repoRoot, branch: item.branch }] });
            void load();
          } catch (err) {
            if (stripIpcError(err).includes('WORKTREE_CONFIRM_REQUIRED') && (await reopenWithFresh({ kind: 'branch', item }))) return;
            showToast({ message: t('wtManageDeleteFailed', { msg: stripIpcError(err) }), kind: 'warn' });
          }
        });
      } else {
        setAck(false);
        setConfirm({ kind: 'branch', item });
      }
    },
    [dropLocal, load, reopenWithFresh, t, withBusy],
  );

  const runConfirm = useCallback(async () => {
    if (!confirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirm.kind === 'checkout') {
        // force 只给「用户在框里看过脏清单/未合流提示」的场景；干净态无 force
        // 调用，竞态变脏由服务端 CONFIRM_REQUIRED 兜底（重拉数据刷新框内容）。
        await window.cyberslots.worktreeManageRemoveCheckout({ path: confirm.item.path, force: !isClean(confirm.item) });
        dropLocal({ paths: [confirm.item.path] });
      } else if (confirm.kind === 'branch') {
        await window.cyberslots.worktreeManageDeleteBranch({ repoRoot: confirm.item.repoRoot, branch: confirm.item.branch, force: true });
        dropLocal({ branches: [{ repoRoot: confirm.item.repoRoot, branch: confirm.item.branch }] });
      } else {
        // 批量清理：逐个删除（干净候选不带 force；竞态变脏被服务端拒 = 跳过），
        // 结果汇总 toast。
        let removed = 0;
        let skipped = 0;
        const removedPaths: string[] = [];
        for (const item of confirm.items) {
          try {
            await window.cyberslots.worktreeManageRemoveCheckout({ path: item.path });
            removed += 1;
            removedPaths.push(item.path);
          } catch {
            skipped += 1;
          }
        }
        dropLocal({ paths: removedPaths });
        showToast({ message: t('wtManageCleanupResult', { removed, skipped }), kind: removed > 0 ? 'success' : 'warn' });
      }
      setConfirm(null);
      void load();
    } catch (err) {
      if (confirm.kind !== 'cleanup' && stripIpcError(err).includes('WORKTREE_CONFIRM_REQUIRED') && (await reopenWithFresh(confirm))) return;
      showToast({ message: t('wtManageDeleteFailed', { msg: stripIpcError(err) }), kind: 'warn' });
    } finally {
      setConfirmBusy(false);
    }
  }, [confirm, confirmBusy, dropLocal, load, reopenWithFresh, t]);

  const filtered = useMemo(() => {
    const all = data?.checkouts ?? [];
    if (filter === 'orphan') return all.filter((c) => !c.session);
    if (filter === 'pending') return all.filter((c) => hasUnmergedCommits(c));
    if (filter === 'clean') return all.filter(isClean);
    return all;
  }, [data, filter]);

  /** 按源项目分组（组头 = repoRoot 基名，pathBaseName 单一真源，契约 185）；
   *  repoRoot 探测失败的条目归入「未知仓库」组。组按基名字典序、组内按创建
   *  时间新在前。 */
  const groups = useMemo(() => {
    const map = new Map<string, { label: string; items: WorktreeManageCheckout[] }>();
    for (const c of filtered) {
      const key = c.repoRoot || '';
      const label = c.repoRoot ? pathBaseName(c.repoRoot) : t('wtManageGroupUnknown');
      const g = map.get(key) ?? { label, items: [] };
      g.items.push(c);
      map.set(key, g);
    }
    const out = [...map.values()];
    for (const g of out) g.items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    out.sort((a, b) => a.label.localeCompare(b.label));
    return out;
  }, [filtered, t]);

  /** 孤儿（无会话引用）计数与干净孤儿子集（批量清理候选）。 */
  const orphans = useMemo(() => (data?.checkouts ?? []).filter((c) => !c.session), [data]);
  const cleanOrphans = useMemo(() => orphans.filter(isClean), [orphans]);

  const fmtTime = (ts: number | null): string => (ts === null ? '' : new Date(ts).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US'));

  /** 状态胶囊（微角标 rounded-md，18% 无界纯色块，契约 43/77 同族口径）。 */
  const renderBadges = (c: WorktreeManageCheckout): JSX.Element => {
    const cls = 'rounded-md px-1.5 py-0.5 text-[10.5px] leading-[1.35]';
    return (
      <span className="flex flex-wrap items-center gap-1">
        {c.dirtyCount > 0 ? (
          <span className={`${cls} bg-accent/15 text-accent`}>{t('wtManageStateDirty', { n: c.dirtyCount })}</span>
        ) : (
          <span className={`${cls} bg-ok/15 text-ok`}>{t('wtManageFilterClean')}</span>
        )}
        {hasUnmergedCommits(c) && <span className={`${cls} bg-warn/15 text-warn`}>{t('wtManageStateAhead', { n: c.commitsAhead })}</span>}
        {!c.branchExists && <span className={`${cls} bg-bg-hover text-ink-faint`}>{t('wtManageBranchGone')}</span>}
      </span>
    );
  };

  const renderOwner = (c: WorktreeManageCheckout): JSX.Element => {
    if (c.session && !c.session.archived) {
      return (
        <Tip content={c.session.title} onlyOverflow>
          <button
            type="button"
            onClick={() => openOwnerSession(c.session!.id)}
            className="max-w-full truncate text-accent transition hover:underline"
          >
            {c.session.title}
          </button>
        </Tip>
      );
    }
    if (c.session) {
      return (
        <Tip content={c.session.title} onlyOverflow>
          <button
            type="button"
            onClick={() => openOwnerSession(c.session!.id)}
            className="max-w-full truncate text-ink-faint transition hover:text-ink hover:underline"
          >
            {t('wtManageOwnerArchived', { title: c.session.title })}
          </button>
        </Tip>
      );
    }
    if (c.owner) return <span className="text-warn">{t('wtManageOwnerOrphan')}</span>;
    return <span className="text-ink-faint">{t('wtManageOwnerNone')}</span>;
  };

  const renderCheckoutCard = (c: WorktreeManageCheckout): JSX.Element => {
    return (
      <div key={c.path} data-testid="wt-manage-checkout" className="rounded-xl border border-line bg-bg-panel px-3 py-2.5">
        <div className="flex items-center gap-2">
          <GitBranch size={13} className="shrink-0 text-ink-faint" />
          <span className="truncate font-mono text-[12px] leading-[1.35] text-ink">{c.branch || '—'}</span>
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[1.35]">{renderOwner(c)}</span>
          <span className="flex shrink-0 items-center gap-1">
            {c.session && (
              <IconButton size="sm" label={t('wtManageOpenSession')} onClick={() => openOwnerSession(c.session!.id)}>
                <MessageSquare size={12} />
              </IconButton>
            )}
            <IconButton size="sm" label={t('openInExplorer')} onClick={() => void window.cyberslots.openIn('explorer', c.path)}>
              <FolderOpen size={12} />
            </IconButton>
            <IconButton
              size="sm"
              label={t('wtManageCopyPath')}
              onClick={() => {
                void copyText(c.path).then((ok) => {
                  if (ok) showToast({ message: t('copied'), kind: 'success' });
                });
              }}
            >
              <Copy size={12} />
            </IconButton>
            {/* 忙禁用（设计稿见点 9）：disabled 按钮 pointer-events 死了，Tip 须挂在
                外层 span 上才能展示原因。 */}
            <Tip content={c.session?.busy ? t('wtManageDeleteBusyTip') : t('wtManageDelete')}>
              <span className="inline-flex">
                <button
                  type="button"
                  aria-label={t('wtManageDelete')}
                  disabled={!!c.session?.busy}
                  onClick={() => requestDeleteCheckout(c)}
                  className="flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-err/10 hover:text-err active:scale-90 disabled:pointer-events-none disabled:opacity-50"
                >
                  <Trash2 size={12} />
                </button>
              </span>
            </Tip>
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2 pl-[21px]">
          {renderBadges(c)}
        </div>
        <div className="mt-1 flex items-center gap-2 pl-[21px] text-[10.5px] leading-[1.35] text-ink-faint">
          {c.createdAt !== null && <span className="shrink-0 tabular-nums">{fmtTime(c.createdAt)}</span>}
          <Tip content={c.path}>
            <span className="min-w-0 flex-1 cursor-default truncate font-mono">{c.path}</span>
          </Tip>
        </div>
      </div>
    );
  };

  const renderBranchRow = (b: WorktreeManageBranch): JSX.Element => {
    const key = `${b.repoRoot}#${b.branch}`;
    const busy = busyKeys.has(key);
    const cls = 'rounded-md px-1.5 py-0.5 text-[10.5px] leading-[1.35]';
    return (
      <div key={key} data-testid="wt-manage-branch" className="flex items-center gap-2 rounded-xl border border-line bg-bg-panel px-3 py-2">
        <GitBranch size={13} className="shrink-0 text-ink-faint" />
        <span className="truncate font-mono text-[12px] leading-[1.35] text-ink">{b.branch}</span>
        <span className="shrink-0 text-[10.5px] leading-[1.35] text-ink-faint">→ {b.base ?? '—'}</span>
        {b.merged ? (
          <span className={`${cls} shrink-0 bg-ok/15 text-ok`}>{t('worktreeMergeAlreadyMerged')}</span>
        ) : b.commitsAhead > 0 ? (
          <span className={`${cls} shrink-0 bg-warn/15 text-warn`}>{t('wtManageBranchAhead', { n: b.commitsAhead })}</span>
        ) : (
          <span className={`${cls} shrink-0 bg-bg-hover text-ink-faint`}>{t('worktreeMergeNoCommits')}</span>
        )}
        <span className="flex-1" />
        <Tip content={b.checkoutPath ? t('wtManageBranchAttached') : t('wtManageDeleteBranchTitle')}>
          <span className="inline-flex">
            <button
              type="button"
              aria-label={t('wtManageDeleteBranchTitle')}
              disabled={busy || !!b.checkoutPath}
              onClick={() => requestDeleteBranch(b)}
              className="flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-err/10 hover:text-err active:scale-90 disabled:pointer-events-none disabled:opacity-50"
            >
              {busy ? <BrandSpinner size={11} /> : <Trash2 size={12} />}
            </button>
          </span>
        </Tip>
      </div>
    );
  };

  return (
    <Section title={t('wtManageSection')}>
      <div className="space-y-3" data-testid="wt-manage">
        {/* 顶部筛选条：Segmented（契约 43 分段首选）+ 手动刷新 + 批量清理孤儿。 */}
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            small
            value={filter}
            options={[
              { id: 'all', label: t('wtManageFilterAll') },
              { id: 'orphan', label: t('wtManageFilterOrphan') },
              { id: 'pending', label: t('wtManageFilterPending') },
              { id: 'clean', label: t('wtManageFilterClean') },
            ]}
            onChange={changeFilter}
          />
          <span className="flex-1" />
          {orphans.length >= 2 && (
            <button
              type="button"
              onClick={() => {
                setAck(false);
                setConfirm({ kind: 'cleanup', items: cleanOrphans });
              }}
              disabled={cleanOrphans.length === 0}
              className="rounded-full border border-line px-3 py-1 text-[11.5px] leading-[1.4] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
            >
              {t('wtManageCleanupOrphans')}
            </button>
          )}
          {loading && data !== null && (
            <span data-testid="wt-manage-refreshing" className="flex items-center gap-1.5 text-[11px] leading-[1.4] text-ink-faint">
              <BrandSpinner size={11} />
              {t('wtManageRefreshing')}
            </span>
          )}
          <IconButton size="sm" label={t('wtManageRefresh')} onClick={() => void load()} busy={loading && data !== null}>
            <RefreshCw size={12} />
          </IconButton>
        </div>

        {loading && data === null ? (
          /* 加载骨架（等高占位防滚动跳动，契约 4 精神） */
          <div className="space-y-2" aria-label={t('wtManageLoading')}>
            <div className="flex items-center gap-1.5 text-[11.5px] text-ink-faint">
              <BrandSpinner size={11} />
              <span>{t('wtManageLoading')}</span>
            </div>
            {[0, 1].map((i) => (
              <div key={i} className="h-[64px] animate-pulse rounded-xl border border-line bg-bg-panel/60" />
            ))}
          </div>
        ) : error ? (
          <div className="rounded-xl border border-line bg-bg-panel px-3 py-2.5 text-[11.5px] leading-5 text-ink-soft">
            {error}
          </div>
        ) : data && data.checkouts.length === 0 && data.branches.length === 0 ? (
          <div className="rounded-xl border border-line bg-bg-panel px-3 py-4 text-center text-[11.5px] leading-5 text-ink-faint">
            {t('wtManageEmpty')}
          </div>
        ) : (
          <>
            {filtered.length === 0 ? (
              <div className="px-1 py-2 text-[11.5px] text-ink-faint">{t('wtManageFilterEmpty')}</div>
            ) : (
              groups.map((g) => (
                <div key={g.label} className="space-y-1.5">
                  <div data-testid="wt-manage-group" className="flex items-center gap-1.5 px-1 text-[11px] font-medium leading-[1.4] text-ink-faint">
                    <span className="min-w-0 truncate">{g.label}</span>
                    {/* 数量角标：静默滚动条看不见溢出内容，标题旁的计数是量的唯一提示。 */}
                    <span data-testid="wt-manage-count" className="shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] leading-[1.35] tabular-nums">
                      {g.items.length}
                    </span>
                  </div>
                  {/* 每组定高内部滚动（契约 357 静默滚动条）：长列表不把整页顶飞。 */}
                  <div className="scroll-quiet max-h-[320px] space-y-1.5 overflow-y-auto overscroll-contain">
                    {g.items.map(renderCheckoutCard)}
                  </div>
                </div>
              ))
            )}

            {/* 遗留任务分支区（检出列表下方独立 section；定高内部滚动同上）。 */}
            {data && data.branches.length > 0 && (
              <div className="space-y-1.5 pt-2">
                <div data-testid="wt-manage-branches-header" className="flex items-center gap-1.5 px-1 text-[11px] font-medium leading-[1.4] text-ink-faint">
                  <span>{t('wtManageBranchesSection')}</span>
                  <span data-testid="wt-manage-count" className="shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] leading-[1.35] tabular-nums">
                    {data.branches.length}
                  </span>
                </div>
                <div className="scroll-quiet max-h-[320px] space-y-1.5 overflow-y-auto overscroll-contain">
                  {data.branches.map(renderBranchRow)}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* 删除/清理确认框（三态文案：干净可安全删 / 脏列文件样本 + 勾选门禁 /
          未合流明示分支去向；CONFIRM_REQUIRED 兜底同入此框）。 */}
      <DialogFrame open={!!confirm} onClose={() => !confirmBusy && setConfirm(null)} z="z-50" closeOnBackdrop ariaLabel={confirm?.kind === 'branch' ? t('wtManageDeleteBranchTitle') : confirm?.kind === 'cleanup' ? t('wtManageCleanupTitle') : t('wtManageDeleteTitle')} className="w-[440px] rounded-modal border border-line bg-bg p-5 shadow-2xl">
        {confirm && (
          <>
            <div className="mb-3 flex items-center gap-2">
              <GitBranch size={16} className="shrink-0 text-warn" />
              <span className="text-sm font-semibold">
                {confirm.kind === 'branch' ? t('wtManageDeleteBranchTitle') : confirm.kind === 'cleanup' ? t('wtManageCleanupTitle') : t('wtManageDeleteTitle')}
              </span>
            </div>

            {confirm.kind === 'checkout' && (
              <>
                {isClean(confirm.item) ? (
                  <p className="text-ui text-ink-soft">{t('wtManageDeleteCleanHint')}</p>
                ) : (
                  <>
                    {confirm.item.dirtyCount > 0 && (
                      <>
                        <p className="text-ui text-ink-soft">{t('worktreeDeleteDirtyHint')}</p>
                        <div className="scroll-quiet mt-2 max-h-44 overflow-y-auto overscroll-contain rounded-lg bg-bg-panel px-3 py-2" data-testid="wt-manage-dirty-list">
                          {confirm.item.dirtySample.map((f) => (
                            <div key={f} className="break-all font-mono text-[11.5px] leading-5 text-ink-soft">
                              {f}
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                    <label className="mt-3 flex items-center gap-2 text-[11.5px] leading-[1.4] text-ink-soft">
                      <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="accent-[var(--accent)]" />
                      {t('wtManageDeleteAck')}
                    </label>
                  </>
                )}
                {/* 分支去向明示：会话引用或有未合入提交 = 保分支；干净/已并入孤儿 = 连分支删。 */}
                {confirm.item.session || hasUnmergedCommits(confirm.item) ? (
                  confirm.item.branch && <p className="mt-2 text-[11.5px] leading-4 text-ink-faint">{t('worktreeDeleteKeepBranch', { branch: confirm.item.branch })}</p>
                ) : (
                  confirm.item.branch && confirm.item.branchExists && <p className="mt-2 text-[11.5px] leading-4 text-ink-faint">{t('wtManageDeleteBranchToo', { branch: confirm.item.branch })}</p>
                )}
              </>
            )}

            {confirm.kind === 'branch' && (
              <p className="text-ui text-ink-soft">
                {confirm.item.base === null
                  ? t('wtManageDeleteBranchUnknownHint')
                  : t('wtManageDeleteBranchHint', { n: confirm.item.commitsAhead })}
              </p>
            )}

            {confirm.kind === 'cleanup' && (
              <>
                <p className="text-ui text-ink-soft">{t('wtManageCleanupHint', { n: confirm.items.length })}</p>
                <div className="scroll-quiet mt-2 max-h-44 overflow-y-auto overscroll-contain rounded-lg bg-bg-panel px-3 py-2" data-testid="wt-manage-cleanup-list">
                  {confirm.items.map((c) => (
                    <div key={c.path} className="break-all font-mono text-[11.5px] leading-5 text-ink-soft">
                      {c.path}
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirm(null)}
                disabled={confirmBusy}
                className="rounded-full border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                data-autofocus
                onClick={() => void runConfirm()}
                disabled={confirmBusy || (confirm.kind === 'checkout' && !isClean(confirm.item) && !ack) || (confirm.kind === 'cleanup' && confirm.items.length === 0)}
                className="flex items-center gap-1.5 rounded-full bg-err px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-70"
              >
                {confirmBusy && <BrandSpinner size={13} color="#fff" />}
                {confirmBusy ? t('deleting') : t('archivedCleanupConfirmRun')}
              </button>
            </div>
          </>
        )}
      </DialogFrame>
    </Section>
  );
}

export default WorktreeManager;
