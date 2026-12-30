/**
 * WorkspaceFilesSheet  手机端会话工作区只读浏览抽屉。
 *  - 文件 tab：多根懒加载文件树 + git 状态徽标 + 目录变更点；
 *  - 变更 tab：桌面 ChangeTracker 变更清单 + before/after diff 查看。
 * 只读：不提供文件编辑、接受、回退（与桌面 ChangesList/FileTree 的写入口刻意区分）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen, GitCommitHorizontal, RefreshCw, X } from 'lucide-react';

import { useForeground } from '../../hooks/useForeground';

import type { RemoteFsNode, RemoteFsResolveResult, RemoteFsTreeResult, RemoteGitStatusResult, RemoteSessionChangeEntry, SafeSessionMeta } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { rpcErrorMessage } from '../../rpc/errors';
import { Sheet } from '../Sheet';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { haptics } from '../../services/haptics';
import { BrandSpinner } from '../BrandSpinner';
import FileIcon from './fileIcons';
import { ChangeDiffView } from './ChangeDiffView';
import { FilePreviewView } from './FilePreviewView';
import { baseName } from '@shared/format';
import { CHANGES_SETTLE_DELAYS_MS, changesSignature, summarizeChanges, type ChangeGitState } from '@shared/changesVisibility';
import { ABS_PATH_RE, isPathInsideAnyRoot } from '@shared/localLinks';
import { translate } from '../../i18n';
import { changeStatCh, DiffStat } from '../changeStats';

// ---------------------------------------------------------------- 路径工具

function normKey(p: string): string {
  return p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

/** 与桌面 ownerRoot 同口径：最长归属根优先（多根嵌套时选最内层根）。 */
function ownerRoot(path: string, roots: string[]): string {
  const key = normKey(path);
  let best = roots[0]!;
  let bestLen = -1;
  for (const r of roots) {
    const rk = normKey(r);
    if (key === rk || key.startsWith(rk + '/')) {
      if (rk.length > bestLen) {
        bestLen = rk.length;
        best = r;
      }
    }
  }
  return best;
}

/** 文件路径相对归属根的显示形式（根本身/剥不掉时回退原路径）。 */
function relPath(path: string, roots: string[]): string {
  const root = ownerRoot(path, roots).replace(/[\\/]+$/, '');
  const p = path.replace(/[\\/]+$/, '');
  const lowP = normKey(p);
  const lowR = normKey(root);
  if (lowP === lowR) return baseName(p);
  if (lowP.startsWith(lowR + '/')) return p.slice(root.length + 1);
  return path;
}

// ---------------------------------------------------------------- git 颜色

const GIT_COLORS: Record<string, string> = {
  M: 'var(--warn)',
  A: 'var(--ok)',
  U: 'var(--ok)',
  D: 'var(--err)',
  R: 'var(--info)',
};

const CHANGE_STATUS: Record<RemoteSessionChangeEntry['status'], { label: string; color: string }> = {
  modified: { label: 'M', color: 'var(--warn)' },
  added: { label: 'A', color: 'var(--ok)' },
  deleted: { label: 'D', color: 'var(--err)' },
  accepted: { label: '✓', color: 'var(--ok)' },
};

// ---------------------------------------------------------------- 变更缓存

const changesCache = new Map<string, RemoteSessionChangeEntry[]>();

export function WorkspaceFilesSheet({
  open,
  sessionId,
  meta,
  refreshKey,
  changesRefreshTick,
  initialTab,
  externalChanges,
  onRequestRefreshChanges,
  onClose,
  onAddToDraft,
  onAddFileRef,
  openFile,
}: {
  initialTab?: 'files' | 'changes';
  open: boolean;
  sessionId: string;
  meta: SafeSessionMeta | null;
  /** 会话消息/状态变化签名：文件预览与变更清单据此自动重读。 */
  refreshKey: number | string;
  /** 外部提交/回前台/关终端递增代次：同增删行数的外部改盘也能驱动 ChangeDiffView 重拉正文。 */
  changesRefreshTick?: number;
  /** 父页（SessionPage）共享的最新变更清单（仅在属于当前 sessionId 且已首拉落地后传入）。 */
  externalChanges?: RemoteSessionChangeEntry[];
  /** 父页统一单源刷新出口（单调请求序号归父页统一仲裁，杜绝父子双路竞态覆盖）。 */
  onRequestRefreshChanges?: () => Promise<
    { entries: RemoteSessionChangeEntry[]; applied: boolean } | RemoteSessionChangeEntry[]
  >;
  onClose: () => void;
  /** 文件/选区片段引用出口（透传 FilePreviewView）；未传则引用按钮与选区气泡关闭。 */
  onAddToDraft?: (snippet: string) => void;
  /** 文件引用魔法贴出口（透传 FilePreviewView，输入框胶囊行）。 */
  onAddFileRef?: (ref: { name: string; path: string }) => void;
  /** 外部点名打开某文件（气泡魔法贴/FileChip 点击，nonce 驱动连点同文件也重定位）。 */
  openFile?: { path: string; nonce: number } | null;
}): JSX.Element | null {
  const showToast = useRemoteStore((s) => s.showToast);
  const roots = useMemo<string[]>(() => {
    const m = meta as SafeSessionMeta | null;
    if (m?.workspaceRoots?.length) return [...m.workspaceRoots];
    if (m?.cwd) return [m.cwd];
    return [];
  }, [meta]);

  const [tab, setTab] = useState<'files' | 'changes'>(() => initialTab ?? 'files');
  const [detail, setDetail] = useState<{ kind: 'file' | 'diff'; path: string } | null>(null);
  // 重开抽屉（false→true）时在渲染期同步清掉上次退场保留的旧 detail（与 Sheet.tsx 同款派生模式）：
  // 1) 退场 240ms 内仍不清空，避免滑落时闪回文件树；
  // 2) 重开首个 commit 保证子详情拦截尚未挂载，杜绝 child useEffect 先于父页 workspace-files 压栈导致返回栈倒置。
  const [prevSheetOpen, setPrevSheetOpen] = useState(open);
  if (prevSheetOpen !== open) {
    setPrevSheetOpen(open);
    if (open) {
      setDetail(null);
      if (initialTab) setTab(initialTab);
    }
  }
  // 文件预览编辑态的未保存拦截（FilePreviewView 注册；无 guard 或无脏草稿时直接放行）。
  const leaveGuardRef = useRef<((proceed: () => void) => void) | null>(null);
  const requestLeave = useCallback((proceed: () => void): void => {
    const g = leaveGuardRef.current;
    if (g) g(proceed);
    else proceed();
  }, []);
  const registerLeaveGuard = useCallback((g: ((proceed: () => void) => void) | null): void => {
    leaveGuardRef.current = g;
  }, []);
  const detailReqSeqRef = useRef(0);
  const sheetAliveRef = useRef(true);
  const sheetOpenRef = useRef(open);
  const sheetSessionRef = useRef(sessionId);
  const prevOpenRef = useRef(false);
  const prevOpenSessionRef = useRef(`${open}|${sessionId}`);
  const prevInitialTabRef = useRef(initialTab);
  // 记录在飞的外部 openFile 解析（用于 StrictMode dev 双 setup 时幂等重放，避免 cleanup 递增序号吞掉首挂直达请求）。
  const activeResolveRef = useRef<{ nonce: number; direct: boolean } | null>(null);
  // 系统返回触发详情离开并弹出脏草稿确认后置 true；用户取消或保存失败仍停留详情时递增 detailBackRearm 重装拦截帧。
  const detailBackPoppedRef = useRef(false);
  const [detailBackRearm, setDetailBackRearm] = useState(0);
  // 抽屉从关闭态经 openFile 直达并实际提交文件详情后置 true（纯瞬态 ref，零新状态）：
  // 返回（UI ← / 系统返回 / 文件被删关闭）直接关抽屉回对话，不再先退回文件树；
  // 正文内链跳转保留该标记（同样一步回对话）；解析失败或从文件树/变更列表点击均复位为 false。
  const openedDirectRef = useRef(false);
  sheetOpenRef.current = open;
  sheetSessionRef.current = sessionId;
  useEffect(() => {
    const key = `${open}|${sessionId}`;
    if (prevOpenSessionRef.current === key) return;
    prevOpenSessionRef.current = key;
    detailReqSeqRef.current += 1;
    activeResolveRef.current = null;
    detailBackPoppedRef.current = false;
  }, [open, sessionId]);
  useEffect(() => {
    sheetAliveRef.current = true;
    return () => {
      sheetAliveRef.current = false;
      detailReqSeqRef.current += 1;
    };
  }, []);
  // 关闭整个抽屉：不在此处先 setDetail(null)，避免 240ms 收起动画期间闪回文件树；
  // 子详情返回拦截已随 open=false 同步摘除，下次重开时由 prevSheetOpen 渲染期复位。
  const close = (): void => {
    detailReqSeqRef.current += 1;
    requestLeave(() => {
      detailReqSeqRef.current += 1;
      detailBackPoppedRef.current = false;
      onClose();
    });
  };
  // 文件/变更详情返回：直达打开时直接关抽屉回对话；从文件树/变更列表点入时退回列表。
  // 先递增请求代次：脏草稿确认框挂起期间，在飞 fs.resolve 不得覆盖待执行的返回/关闭回调。
  const backFromDetail = (): void => {
    if (openedDirectRef.current) {
      close();
      return;
    }
    detailReqSeqRef.current += 1;
    requestLeave(() => {
      detailReqSeqRef.current += 1;
      detailBackPoppedRef.current = false;
      setDetail(null);
    });
  };
  useBackIntercept(
    !!detail && open,
    () => {
      detailBackPoppedRef.current = true;
      backFromDetail();
    },
    { modal: 'workspace-file-detail' },
    false,
    detailBackRearm,
  );

  /**
   * 打开文件详情（**相对路径的唯一收口点**）。
   *
   * AI 正文按工作区相对口径书写引用（`tmp/a.html`），而手机端 fs.* 的绝对路径闸口
   * （主进程 resolveSessionFs）只收绝对路径 —— 相对串原样下发必报 path_not_absolute。
   * 桌面端在预览前先走 fs:resolve（resolveWorkspaceFile）解析，手机端此前整段缺失，
   * 这里补上同一跳：相对路径经 fs.resolve 换成工作区内绝对路径再进预览。
   *
   * 解析语义在主进程复用桌面同一真源，本端**不做任何路径拼接**（否则双端分叉）。
   * 绝对路径直接进（零 RPC，文件树/变更清单走这条）。解析失败给可读反馈而非
   * 把英文原因码丢进预览错误条。
   */
  const openDetailFile = useCallback(
    (raw: string, opts?: { direct?: boolean; nonce?: number }): void => {
      const seq = ++detailReqSeqRef.current;
      const reqSessionId = sessionId;
      const clearActiveResolve = (): void => {
        if (opts?.nonce !== undefined && activeResolveRef.current?.nonce === opts.nonce) {
          activeResolveRef.current = null;
        }
      };
      const go = (p: string): void =>
        requestLeave(() => {
          if (
            seq !== detailReqSeqRef.current ||
            !sheetAliveRef.current ||
            !sheetOpenRef.current ||
            sheetSessionRef.current !== reqSessionId
          ) {
            return;
          }
          if (opts?.direct) openedDirectRef.current = true;
          detailBackPoppedRef.current = false;
          setDetail({ kind: 'file', path: p });
        });
      if (ABS_PATH_RE.test(raw)) {
        clearActiveResolve();
        go(raw);
        return;
      }
      if (opts?.nonce !== undefined) {
        activeResolveRef.current = { nonce: opts.nonce, direct: Boolean(opts.direct) };
      }
      void (async () => {
        try {
          const res = await client.call<RemoteFsResolveResult>('fs.resolve', { sessionId: reqSessionId, path: raw }, 30_000);
          if (
            seq !== detailReqSeqRef.current ||
            !sheetAliveRef.current ||
            !sheetOpenRef.current ||
            sheetSessionRef.current !== reqSessionId
          ) {
            return;
          }
          clearActiveResolve();
          if (!res?.path) {
            showToast(translate('fileOpenNotFound', { path: raw }));
            return;
          }
          go(res.path);
        } catch (err) {
          if (
            seq !== detailReqSeqRef.current ||
            !sheetAliveRef.current ||
            !sheetOpenRef.current ||
            sheetSessionRef.current !== reqSessionId
          ) {
            return;
          }
          clearActiveResolve();
          // 失败提示必须带上**原始引用**：只给一句「找不到该文件」时，用户无从区分
          // 「引用写错了 / 文件被删了」与「解析功能又坏了」——这正是本次实测的困惑点。
          // 主进程在 error.data.path 回带原始串；旧桌面没有该字段时回落调用点已知的 raw。
          const fromData = (err as { data?: { path?: unknown } } | null)?.data?.path;
          const shown = typeof fromData === 'string' && fromData ? fromData : raw;
          showToast(rpcErrorMessage(err, translate('fileOpenUnavailable'), { path: shown }));
        }
      })();
    },
    // translate 是模块级函数（useT 的 t 每次渲染新闭包，进 deps 会打穿 memo 身份）。
    [sessionId, requestLeave, showToast],
  );
  // 给 FilePreviewView 的稳定内链回调（符合 OpenLocalFile 签名，不传 opts，保留 openedDirectRef）。
  const openLinkedFile = useCallback((raw: string): void => openDetailFile(raw), [openDetailFile]);

  // -------------------------------------------------------------- 文件树
  const [children, setChildren] = useState<Record<string, RemoteFsNode[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsedRoots, setCollapsedRoots] = useState<Set<string>>(new Set());
  const [git, setGit] = useState<Record<string, string>>({});
  // 被 .gitignore 忽略的绝对路径清单（目录整条折叠 + 叶子文件逐条）— 置灰渲染。
  const [ignored, setIgnored] = useState<string[]>([]);
  const [gitTruncated, setGitTruncated] = useState(false);
  const [treeTruncatedDirs, setTreeTruncatedDirs] = useState<Set<string>>(new Set());
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState('');
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({});
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const loadSeqRef = useRef(0);

  const loadDir = async (dir: string): Promise<void> => {
    const seq = loadSeqRef.current;
    try {
      const res = await client.call<RemoteFsTreeResult>('fs.tree', { sessionId, path: dir }, 30_000);
      if (seq !== loadSeqRef.current) return; // 会话/根已切换，丢弃迟到响应
      setChildren((prev) => ({ ...prev, [dir]: res.nodes }));
      setTreeTruncatedDirs((prev) => {
        const next = new Set(prev);
        if (res.truncated) next.add(dir);
        else next.delete(dir);
        return next;
      });
      setDirErrors((prev) => {
        if (!prev[dir]) return prev;
        const next = { ...prev };
        delete next[dir];
        return next;
      });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setDirErrors((prev) => ({ ...prev, [dir]: rpcErrorMessage(err, translate('readDirFailed')) }));
    }
  };

  const rootsKey = roots.join('|');
  const treeOwner = `${sessionId}|${rootsKey}`;
  const treeInFlightRef = useRef<{ owner: string; pending: boolean } | null>(null);
  const latestRefreshTreeRef = useRef<() => Promise<void>>(async () => undefined);
  const treeMountedRef = useRef(true);
  const treeOpenRef = useRef(open);
  const activeTreeOwnerRef = useRef(treeOwner);
  treeOpenRef.current = open;
  activeTreeOwnerRef.current = treeOwner;
  useEffect(() => {
    treeMountedRef.current = true;
    return () => {
      treeMountedRef.current = false;
      loadSeqRef.current += 1;
      treeInFlightRef.current = null;
    };
  }, []);

  const refreshTree = async (): Promise<void> => {
    const curFlight = treeInFlightRef.current;
    if (curFlight && curFlight.owner === treeOwner) {
      curFlight.pending = true;
      return;
    }
    const token = { owner: treeOwner, pending: false };
    treeInFlightRef.current = token;
    const seq = ++loadSeqRef.current;
    setTreeLoading(true);
    setTreeError('');
    setGitTruncated(false);
    try {
      const resByRoot = await Promise.all(roots.map((r) => client.call<RemoteFsTreeResult>('fs.tree', { sessionId, path: r }, 30_000)));
      if (seq !== loadSeqRef.current) return;
      setChildren((prev) => {
        const next = { ...prev };
        roots.forEach((r, i) => {
          next[r] = resByRoot[i]?.nodes ?? [];
        });
        return next;
      });
      setTreeTruncatedDirs((prev) => {
        const next = new Set(prev);
        roots.forEach((r, i) => {
          if (resByRoot[i]?.truncated) next.add(r);
          else next.delete(r);
        });
        return next;
      });
      for (const dir of expandedRef.current) if (dir !== undefined) void loadDir(dir);
      const gitRes = await client.call<RemoteGitStatusResult>('fs.gitStatus', { sessionId }, 30_000);
      if (seq !== loadSeqRef.current) return;
      setGit(gitRes.status);
      setIgnored(gitRes.ignored ?? []);
      setGitTruncated(!!gitRes.truncated);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setTreeError(rpcErrorMessage(err, translate('readTreeFailed')));
      setDirErrors((prev) => {
        const next = { ...prev };
        for (const r of roots) if (children[r] === undefined) next[r] = rpcErrorMessage(err, translate('readDirFailed'));
        return next;
      });
    } finally {
      if (treeInFlightRef.current === token) {
        const rerun = token.pending;
        treeInFlightRef.current = null;
        if (seq === loadSeqRef.current) setTreeLoading(false);
        if (
          rerun &&
          treeMountedRef.current &&
          treeOpenRef.current &&
          activeTreeOwnerRef.current === token.owner
        ) {
          void latestRefreshTreeRef.current();
        }
      }
    }
  };
  latestRefreshTreeRef.current = refreshTree;

  // 打开/切会话/根变化：重置过期树状态并重读。refreshKey 变化只重读、不清状态，
  // 并走 250ms 节流（AI 过程消息节流推送时避免频繁重拉）。
  const prevTreeOwnerRef = useRef('');
  useEffect(() => {
    if (!open || roots.length === 0) {
      loadSeqRef.current += 1;
      treeInFlightRef.current = null;
      return;
    }
    const owner = treeOwner;
    const reset = prevTreeOwnerRef.current !== owner;
    prevTreeOwnerRef.current = owner;
    if (reset) {
      loadSeqRef.current += 1;
      treeInFlightRef.current = null;
      setChildren({});
      setExpanded(new Set());
      setCollapsedRoots(new Set());
      setGit({});
      setIgnored([]);
      setDirErrors({});
      setTreeTruncatedDirs(new Set());
      detailReqSeqRef.current += 1;
      openedDirectRef.current = false;
      setDetail(null);
    }
    const t = setTimeout(() => void latestRefreshTreeRef.current(), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId, rootsKey, refreshKey]);

  // 外部编辑器改动感知：手机回到前台且面板开着时刷新当前激活的 Tab（三通道，含飞行模式恢复的 online）。
  // 当父页提供 onRequestRefreshChanges（由 SessionPage 统一在回前台时单拍拉取）时，不再在变更 Tab 重复发 RPC。
  useForeground(
    () => {
      if (tab === 'files') void refreshTree();
      else if (!onRequestRefreshChanges) setChangesTick((n) => n + 1);
    },
    { enabled: open && roots.length > 0 },
  );

  // 运行期动态切换 initialTab 时回到列表视图并作废在飞 fs.resolve；
  // false→true 重开复位已由渲染期 prevSheetOpen 独占，避免 StrictMode 首挂双跑清空直达详情。
  useEffect(() => {
    const changed = prevInitialTabRef.current !== initialTab;
    prevInitialTabRef.current = initialTab;
    if (!open || !changed) return;
    detailReqSeqRef.current += 1;
    activeResolveRef.current = null;
    openedDirectRef.current = false;
    detailBackPoppedRef.current = false;
    setDetail(null);
    if (initialTab) setTab(initialTab);
  }, [open, initialTab]);

  // 外部点名打开文件（气泡魔法贴点击）：抽屉打开后直接进入该文件详情。
  // nonce 驱动 —— 连点同一文件也重新定位；在编辑态有脏草稿时走既有 leaveGuard 拦截；
  // StrictMode 首挂双 setup 时若上一轮异步 fs.resolve 被 cleanup 作废，则按 activeResolveRef 幂等重放。
  const openFileNonceRef = useRef(0);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      activeResolveRef.current = null;
      detailBackPoppedRef.current = false;
      return;
    }
    const replay =
      openFile && activeResolveRef.current?.nonce === openFile.nonce ? activeResolveRef.current : null;
    if (openFile && (openFile.nonce !== openFileNonceRef.current || replay)) {
      const direct = replay ? replay.direct : justOpened;
      openFileNonceRef.current = openFile.nonce;
      openDetailFile(openFile.path, { direct, nonce: openFile.nonce });
    } else if (justOpened) {
      openedDirectRef.current = false;
      detailBackPoppedRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openFile]);

  const toggleDir = (dir: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) {
        next.delete(dir);
      } else {
        next.add(dir);
        if (children[dir] === undefined) void loadDir(dir);
      }
      return next;
    });
  };

  const primary = meta?.cwd && roots.some((r) => normKey(r) === normKey(meta.cwd)) ? meta.cwd : (roots[0] ?? '');

  // 目录级变更指示：git 给叶文件路径，前缀汇总祖先目录（与桌面 FileTree 同算法）。
  const dirsWithChanges = useMemo<Set<string>>(() => {
    const dirs = new Set<string>();
    for (const p of Object.keys(git)) {
      const parts = normKey(p).split('/');
      let cur = '';
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
        dirs.add(cur);
      }
    }
    return dirs;
  }, [git]);

  const gitByKey = useMemo(() => {
    const m = new Map<string, string>();
    for (const [p, code] of Object.entries(git)) m.set(normKey(p), code);
    return m;
  }, [git]);

  // 被 git 忽略的节点判定：自身命中或任一 ignored 目录前缀（与桌面 FileTree 同口径）。
  const ignoredKeys = useMemo(() => {
    const s = new Set<string>();
    for (const p of ignored) s.add(normKey(p));
    return s;
  }, [ignored]);
  const isIgnored = (path: string): boolean => {
    const key = normKey(path);
    if (ignoredKeys.has(key)) return true;
    for (const k of ignoredKeys) if (key.startsWith(`${k}/`)) return true;
    return false;
  };

  const renderNode = (dir: string, depth: number): JSX.Element[] => {
    const nodes = children[dir];
    if (nodes === undefined) {
      const err = dirErrors[dir];
      return [
        <div key={`${dir}-loading`} className="flex items-center gap-2 py-1.5 text-[11px]" style={{ paddingLeft: 8 + depth * 14, color: 'var(--ink-faint)' }}>
          {err ? (
            <button onClick={() => void (dirErrors[dir] ? loadDir(dir) : refreshTree())} className="rounded px-1.5 py-0.5" style={{ border: '1px solid var(--line)', color: 'var(--err)' }}>
              {err}  {translate('retry')}
            </button>
          ) : (
            <>
              <BrandSpinner size={11} color="var(--accent)" /> {translate('reading')}
            </>
          )}
        </div>,
      ];
    }
    if (nodes.length === 0) {
      return [
        <div key={`${dir}-empty`} className="py-1 text-[11px]" style={{ paddingLeft: 8 + depth * 14, color: 'var(--ink-faint)' }}>
          {translate('emptyDir')}
        </div>,
      ];
    }
    return nodes.map((n) => {
      const isActive = !n.dir && detail?.kind === 'file' && normKey(n.path) === normKey(detail.path);
      const fileCode = n.dir ? undefined : gitByKey.get(normKey(n.path));
      const dirChanged = n.dir && dirsWithChanges.has(normKey(n.path));
      const isExpanded = n.dir && expanded.has(n.path);
      // 被 .gitignore 忽略 — 置灰压过一切状态色（ignored 与 git 状态互斥）。
      const nodeIgnored = isIgnored(n.path);
      const nameColor = nodeIgnored ? 'var(--ink-faint)' : isActive ? 'var(--ink)' : fileCode ? GIT_COLORS[fileCode] ?? 'var(--ink)' : dirChanged ? 'var(--warn)' : 'var(--ink)';
      return (
        <div key={n.path}>
          <button
            onClick={() => {
              haptics.impact('light');
              if (n.dir) toggleDir(n.path);
              else {
                detailReqSeqRef.current += 1;
                openedDirectRef.current = false;
                detailBackPoppedRef.current = false;
                setDetail({ kind: 'file', path: n.path });
              }
            }}
            className="flex w-full items-center gap-1.5 rounded-lg py-[3px] pr-2 text-left"
            style={{ paddingLeft: 6 + depth * 14, background: isActive ? 'var(--bg-active)' : undefined }}
          >
            {n.dir ? (
              <>
                {isExpanded ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
                {isExpanded ? (
                  <FolderOpen size={13} className="shrink-0" style={{ color: nodeIgnored ? 'var(--ink-faint)' : 'var(--accent)' }} />
                ) : (
                  <Folder size={13} className="shrink-0" style={{ color: nodeIgnored ? 'var(--ink-faint)' : 'var(--accent)' }} />
                )}
              </>
            ) : (
              <FileIcon name={n.name} size={13} className={`ml-[18px] shrink-0 ${isActive ? 'text-accent' : nodeIgnored ? 'text-ink-faint' : ''}`} />
            )}
            <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: nameColor, opacity: dirChanged ? 0.85 : 1 }}>
              {n.name}
            </span>
            {!n.dir && fileCode && (
              <span className="shrink-0 font-mono text-[10px] font-bold" style={{ color: GIT_COLORS[fileCode] ?? 'var(--ink-faint)' }}>
                {fileCode}
              </span>
            )}
            {n.dir && dirChanged && <span className="inline-block h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: 'var(--warn)' }} />}
          </button>
          {n.dir && isExpanded && <div>{renderNode(n.path, depth + 1)}</div>}
        </div>
      );
    });
  };

  // -------------------------------------------------------------- 变更清单
  const [changesState, setChangesState] = useState<{
    sessionId: string;
    entries: RemoteSessionChangeEntry[];
    loading: boolean;
  }>(() => ({
    sessionId,
    entries: externalChanges ?? changesCache.get(sessionId) ?? [],
    loading: externalChanges === undefined && !changesCache.has(sessionId),
  }));
  const [changesErrorState, setChangesErrorState] = useState<{
    sessionId: string;
    msg: string;
    forExternal: RemoteSessionChangeEntry[] | undefined;
  } | null>(null);
  const [changesTick, setChangesTick] = useState(0);
  const [committedOpen, setCommittedOpen] = useState(true);
  // 方案 3A：「已忽略」分组与待提交/已提交并存时默认折叠。
  const [ignoredOpen, setIgnoredOpen] = useState(false);
  const changesSeqRef = useRef(0);
  const externalChangesRef = useRef(externalChanges);
  externalChangesRef.current = externalChanges;
  const onRequestRefreshRef = useRef(onRequestRefreshChanges);
  onRequestRefreshRef.current = onRequestRefreshChanges;
  const managedByParent = Boolean(onRequestRefreshChanges);
  // 父页传入 externalChanges 或切换 sessionId 时同帧派生有效数据/加载/错误态，
  // 彻底消除 useEffect 同步前的 1 帧滞后（不闪旧 loading/error/空态，也不多发伪 diff RPC）。
  const ownChanges =
    changesState.sessionId === sessionId ? changesState.entries : (changesCache.get(sessionId) ?? []);
  const ownChangesLoading =
    changesState.sessionId === sessionId ? changesState.loading : !changesCache.has(sessionId);
  const effectiveChanges = externalChanges ?? ownChanges;
  const effectiveChangesLoading = externalChanges !== undefined ? false : ownChangesLoading;
  const effectiveChangesError =
    changesErrorState &&
    changesErrorState.sessionId === sessionId &&
    changesErrorState.forExternal === externalChanges
      ? changesErrorState.msg
      : '';
  const changesSummary = useMemo(() => summarizeChanges(effectiveChanges), [effectiveChanges]);
  const statCh = useMemo(
    () =>
      changeStatCh([
        ...effectiveChanges.filter((c) => c.tracked !== false),
        { adds: changesSummary.activeAdds, dels: changesSummary.activeDels },
      ]),
    [effectiveChanges, changesSummary.activeAdds, changesSummary.activeDels],
  );
  const activeDiffEntry = useMemo(() => {
    if (detail?.kind !== 'diff') return undefined;
    return effectiveChanges.find((c) => normKey(c.path) === normKey(detail.path));
  }, [effectiveChanges, detail]);
  const activeDiffUntracked = activeDiffEntry?.tracked === false;
  const detailGitState: ChangeGitState | undefined = activeDiffEntry?.gitState;
  const diffRefreshKey = useMemo(
    () => `${refreshKey}|${changesRefreshTick ?? 0}|${changesSignature(effectiveChanges)}`,
    [refreshKey, changesRefreshTick, effectiveChanges],
  );

  // 与父页共享最新变更清单（父页仅在属于当前 sessionId 且首拉落地后才传 externalChanges，杜绝跨会话缓存污染）。
  useEffect(() => {
    if (externalChanges === undefined) return;
    changesSeqRef.current += 1;
    changesCache.set(sessionId, externalChanges);
    setChangesState({ sessionId, entries: externalChanges, loading: false });
    setChangesErrorState(null);
  }, [sessionId, externalChanges]);

  // 组件复用时（路由 key 未强制重挂）按会话复位清单缓存视图。
  useEffect(() => {
    if (externalChanges !== undefined) return;
    setChangesState({
      sessionId,
      entries: changesCache.get(sessionId) ?? [],
      loading: !changesCache.has(sessionId),
    });
    setChangesErrorState(null);
  }, [sessionId, externalChanges]);

  const sheetChangesFlightRef = useRef<{ sessionId: string; pending: boolean } | null>(null);
  const activeChangesOwnerRef = useRef<string | null>(null);
  activeChangesOwnerRef.current = open && tab === 'changes' ? sessionId : null;
  useEffect(() => {
    return () => {
      activeChangesOwnerRef.current = null;
      if (sheetChangesFlightRef.current) sheetChangesFlightRef.current.pending = false;
      sheetChangesFlightRef.current = null;
    };
  }, []);
  const fetchSheetChanges = useCallback(async (): Promise<void> => {
    const parentRefresh = onRequestRefreshRef.current;
    if (parentRefresh) {
      const seq = ++changesSeqRef.current;
      let applied = true;
      try {
        const res = await parentRefresh();
        if (seq !== changesSeqRef.current) return;
        applied = Array.isArray(res) ? true : res.applied;
        if (applied) setChangesErrorState(null);
      } catch (err) {
        if (seq !== changesSeqRef.current) return;
        setChangesErrorState({
          sessionId,
          msg: rpcErrorMessage(err, translate('readChangesFailed')),
          forExternal: externalChangesRef.current,
        });
      } finally {
        // 若被父页更新请求顶替（applied=false），保持 loading 等待新请求经 externalChanges 落地，避免闪出空态。
        if (seq === changesSeqRef.current && applied) {
          setChangesState((prev) =>
            prev.sessionId === sessionId ? { ...prev, loading: false } : prev,
          );
        }
      }
      return;
    }
    const flight = sheetChangesFlightRef.current;
    if (flight && flight.sessionId === sessionId) {
      flight.pending = true;
      return;
    }
    const seq = ++changesSeqRef.current;
    const token = { sessionId, pending: false };
    sheetChangesFlightRef.current = token;
    try {
      const entries = await client.call<RemoteSessionChangeEntry[]>(
        'session.changesList',
        externalChangesRef.current ? { sessionId, fresh: true } : { sessionId },
        30_000,
      );
      if (seq !== changesSeqRef.current) return;
      changesCache.set(sessionId, entries);
      setChangesState({ sessionId, entries, loading: false });
      setChangesErrorState(null);
    } catch (err) {
      if (seq !== changesSeqRef.current) return;
      setChangesErrorState({
        sessionId,
        msg: rpcErrorMessage(err, translate('readChangesFailed')),
        forExternal: externalChangesRef.current,
      });
    } finally {
      if (sheetChangesFlightRef.current === token) {
        const rerun = token.pending;
        sheetChangesFlightRef.current = null;
        if (rerun && activeChangesOwnerRef.current === sessionId && seq === changesSeqRef.current) {
          void fetchSheetChanges();
        }
      }
      if (seq === changesSeqRef.current) {
        setChangesState((prev) =>
          prev.sessionId === sessionId ? { ...prev, loading: false } : prev,
        );
      }
    }
  }, [sessionId]);

  const prevChangesOpenRef = useRef({ sessionId, active: false });
  useEffect(() => {
    const active = open && tab === 'changes';
    const prev = prevChangesOpenRef.current;
    prevChangesOpenRef.current = { sessionId, active };
    if (!active) return;
    if (managedByParent) {
      // 有父页单源刷新时：仅在刚打开/切进变更 Tab 或切换会话时触发一次父页现查，
      // 不受 refreshKey 变动重复发 RPC；卸载或退出变更 Tab 时递增序号屏蔽在飞回包。
      if (prev.sessionId === sessionId && prev.active) return;
      if (externalChanges === undefined && !changesCache.has(sessionId)) {
        setChangesState((s) =>
          s.sessionId === sessionId ? { ...s, loading: true } : { sessionId, entries: [], loading: true },
        );
      }
      void fetchSheetChanges();
      return () => {
        changesSeqRef.current += 1;
      };
    }
    if (!changesCache.has(sessionId)) {
      setChangesState((s) =>
        s.sessionId === sessionId ? { ...s, loading: true } : { sessionId, entries: [], loading: true },
      );
    }
    void fetchSheetChanges();
    const timers = CHANGES_SETTLE_DELAYS_MS.map((delay) => setTimeout(() => void fetchSheetChanges(), delay));
    return () => {
      changesSeqRef.current += 1;
      timers.forEach(clearTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, sessionId, refreshKey, managedByParent, fetchSheetChanges]);

  // 手动点击刷新图标：单拍现查（父页托管时走父页单调序号），不再叠 900/1800ms 补拉。
  const prevChangesTickRef = useRef({ sessionId, tick: changesTick });
  useEffect(() => {
    const prev = prevChangesTickRef.current;
    prevChangesTickRef.current = { sessionId, tick: changesTick };
    if (!open || tab !== 'changes' || prev.sessionId !== sessionId || prev.tick === changesTick) return;
    void fetchSheetChanges();
  }, [open, tab, sessionId, changesTick, fetchSheetChanges]);

  // 打开中的 diff 对应文件若在途翻转为无影子基线（tracked:false），立即切到现盘文件预览防伪全文 diff；
  // 若从变更清单彻底消失（含最后一条变更被 AI 自回退/清空），自动关闭详情防误导。
  useEffect(() => {
    if (detail?.kind !== 'diff') return;
    if (activeDiffUntracked) {
      openDetailFile(detail.path);
      return;
    }
    if (!effectiveChangesLoading && !activeDiffEntry) setDetail(null);
  }, [activeDiffEntry, activeDiffUntracked, effectiveChangesLoading, detail, openDetailFile]);

  const doRefresh = (): void => {
    if (tab === 'files') void refreshTree();
    else setChangesTick((n) => n + 1);
  };

  // -------------------------------------------------------------- 渲染

  if (!meta || roots.length === 0) {
    return (
      <Sheet open={open} onClose={close} dock portal dismissable={false} cardClassName="h-[82vh]">
        <div className="flex items-center justify-between px-4 pb-2 pt-3">
          <span className="text-[13px] font-medium">{translate('workspaceFilesTitle')}</span>
          <button
            onClick={close}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
            aria-label={translate('close')}
          >
            <X size={16} />
          </button>
        </div>
        <div className="flex flex-1 items-center justify-center px-6 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
          {translate('noWorkspaceRoot')}
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet open={open} onClose={close} dock portal dismissable={false} cardClassName="h-[82vh]">
      {detail ? (
        <>
          <div className="flex shrink-0 items-center justify-between px-4 pb-1 pt-3">
            <button
              onClick={backFromDetail}
              className="flex items-center gap-1 rounded-xl bg-bg-panel px-3 py-1.5 text-[12px] font-medium text-ink transition active:scale-95 active:bg-bg-hover"
            >
              {translate('backArrow')}
            </button>
            <button
              onClick={close}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
              aria-label={translate('close')}
            >
              <X size={16} />
            </button>
          </div>
          <div className="min-h-0 flex-1">
            {detail.kind === 'file' || activeDiffUntracked ? (
              <FilePreviewView
                sessionId={sessionId}
                path={detail.path}
                // 归属根：失效探针的「root 也没了 = 网络盘掉线」判据用（桌面 FilePreview 同源）。
                root={ownerRoot(detail.path, roots)}
                refreshKey={refreshKey}
                readOnly={!isPathInsideAnyRoot(detail.path, roots)}
                onAddToDraft={onAddToDraft}
                onAddFileRef={onAddFileRef}
                registerLeaveGuard={registerLeaveGuard}
                onLeaveAborted={() => {
                  if (!detailBackPoppedRef.current) return;
                  detailBackPoppedRef.current = false;
                  setDetailBackRearm((n) => n + 1);
                }}
                // Markdown 正文里的本地文件链接：同抽屉内切换预览目标（复用稳定回调保住 mdComponents memo）；
                // 直达打开后跳内链保留 openedDirectRef=true，返回时仍一步回对话。
                onOpenFile={openLinkedFile}
                // 磁盘文件已确认被删除（无未保存改动）→ 直达打开时直接关抽屉回对话，否则退回文件列表。
                // 注意：此处必须直调 onClose() 而非 close() —— 两个调用方（handleConfirmedGone / discardDeletedAndClose）
                // 已保证干净态且同步清空 ref，而 dirtyRef 在渲染期才更新，走 close() 会误弹未保存确认框。
                onRequestClose={() => {
                  detailReqSeqRef.current += 1;
                  detailBackPoppedRef.current = false;
                  if (openedDirectRef.current) {
                    onClose();
                    return;
                  }
                  setDetail(null);
                }}
              />
            ) : (
              <ChangeDiffView sessionId={sessionId} path={detail.path} refreshKey={diffRefreshKey} gitState={detailGitState} />
            )}
          </div>
        </>
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3">
            <div className="flex items-center gap-1 rounded-xl bg-bg-panel p-1">
              <button
                onClick={() => {
                  haptics.selection();
                  detailReqSeqRef.current += 1;
                  setTab('files');
                }}
                className="rounded-lg px-3 py-1 text-[12px] font-medium transition active:scale-95"
                style={{
                  background: tab === 'files' ? 'var(--bg-active)' : 'transparent',
                  color: tab === 'files' ? 'var(--ink)' : 'var(--ink-faint)',
                }}
              >
                {translate('tabFiles')}
              </button>
              <button
                onClick={() => {
                  haptics.selection();
                  detailReqSeqRef.current += 1;
                  setTab('changes');
                }}
                className="rounded-lg px-3 py-1 text-[12px] font-medium transition active:scale-95"
                style={{
                  background: tab === 'changes' ? 'var(--bg-active)' : 'transparent',
                  color: tab === 'changes' ? 'var(--ink)' : 'var(--ink-faint)',
                }}
              >
                {translate('tabChanges')}{changesSummary.pendingCount > 0 ? ` ${changesSummary.pendingCount}` : ''}
              </button>
            </div>
            <div className="flex-1" />
            <button
              onClick={() => {
                haptics.impact('light');
                doRefresh();
              }}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
              aria-label={translate('refresh')}
            >
              <RefreshCw size={14} />
            </button>
            <button
              onClick={close}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
              aria-label={translate('close')}
            >
              <X size={16} />
            </button>
          </div>

          {tab === 'files' ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center justify-between px-3 py-1.5">
                <span className="truncate font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }} title={roots.join('\n')}>
                  {roots.length > 1 ? translate('projectsCount', { n: roots.length }) : baseName(roots[0] ?? '')}
                </span>
                {gitTruncated && <span className="text-[10px]" style={{ color: 'var(--warn)' }}>{translate('gitStatusTruncated')}</span>}
                {treeTruncatedDirs.size > 0 && <span className="text-[10px]" style={{ color: 'var(--warn)' }}>{translate('treeTruncated')}</span>}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {treeError && (
                  <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--err)' }}>
                    {treeError}
                  </div>
                )}
                {treeLoading && children[roots[0]!] === undefined && !treeError ? (
                  <div className="flex items-center gap-2 px-2 py-3 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                    <BrandSpinner size={12} color="var(--accent)" /> {translate('readingDir')}
                  </div>
                ) : roots.length > 1 ? (
                  roots.map((r) => {
                    const folded = collapsedRoots.has(r);
                    const rootChanged = dirsWithChanges.has(normKey(r));
                    return (
                      <div key={r}>
                        <button
                          onClick={() =>
                            setCollapsedRoots((prev) => {
                              const next = new Set(prev);
                              if (next.has(r)) next.delete(r);
                              else next.add(r);
                              return next;
                            })
                          }
                          className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-[12px] font-semibold"
                          style={{ color: rootChanged ? 'var(--warn)' : 'var(--ink)' }}
                        >
                          {folded ? <ChevronRight size={12} className="shrink-0" /> : <ChevronDown size={12} className="shrink-0" />}
                          <span className="min-w-0 flex-1 truncate">{baseName(r)}</span>
                          {r === primary && (
                            <span className="shrink-0 rounded px-1 text-[9px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                              active
                            </span>
                          )}
                          {rootChanged && <span className="inline-block h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: 'var(--warn)' }} />}
                        </button>
                        {!folded && <div>{renderNode(r, 0)}</div>}
                      </div>
                    );
                  })
                ) : (
                  <div>{renderNode(roots[0]!, 0)}</div>
                )}
              </div>
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-3 pb-4">
              {effectiveChangesLoading && effectiveChanges.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  <BrandSpinner size={13} color="var(--accent)" /> {translate('readingChanges')}
                </div>
              ) : effectiveChangesError ? (
                <div className="py-8 text-center">
                  <div className="mb-3 text-[12px]" style={{ color: 'var(--ink-faint)' }}>{effectiveChangesError}</div>
                  <button onClick={doRefresh} className="rounded-lg px-3 py-1.5 text-[12px]" style={{ border: '1px solid var(--line)' }}>
                    {translate('retry')}
                  </button>
                </div>
              ) : effectiveChanges.length === 0 ? (
                <div className="py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  {translate('noAiChanges')}
                </div>
              ) : (() => {
                const gitChipLabel = (gs: ChangeGitState | undefined): string | null => {
                  if (gs === 'staged') return translate('changesStagedChip');
                  if (gs === 'partial') return translate('changesPartialChip');
                  if (gs === 'ignored') return translate('changesIgnoredChip');
                  return null;
                };
                const renderChangeCard = (
                  c: RemoteSessionChangeEntry,
                  mode: 'uncommitted' | 'committed' | 'ignored',
                ): JSX.Element => {
                  const committedCard = mode === 'committed';
                  const ignoredCard = mode === 'ignored';
                  const mutedCard = committedCard || ignoredCard;
                  const untracked = c.tracked === false;
                  const st = CHANGE_STATUS[c.status] ?? CHANGE_STATUS.modified;
                  const chip = mutedCard ? null : gitChipLabel(c.gitState);
                  return (
                    <button
                      key={c.path}
                      onClick={() => {
                        haptics.impact('light');
                        // 无影子基线文件（方案 1A .gitignore E2 文件 / git add -f 强跟文件 / 嵌套仓等）：
                        // 与桌面同构直接打开现盘文件预览，绝不打开伪全文 diff。
                        openedDirectRef.current = false;
                        detailBackPoppedRef.current = false;
                        if (untracked) openDetailFile(c.path);
                        else {
                          detailReqSeqRef.current += 1;
                          setDetail({ kind: 'diff', path: c.path });
                        }
                      }}
                      className={`flex w-full items-center gap-2.5 rounded-2xl bg-bg-panel p-3 text-left transition active:scale-[0.98] active:bg-bg-hover ${
                        mutedCard ? 'opacity-75' : ''
                      }`}
                    >
                      <FileIcon name={c.name} size={13} className={`shrink-0 ${ignoredCard ? 'text-ink-faint' : ''}`} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span
                            className="min-w-0 truncate text-[12.5px] font-medium"
                            style={{ color: ignoredCard ? 'var(--ink-faint)' : committedCard ? 'var(--ink-soft)' : 'var(--ink)' }}
                          >
                            {c.name}
                          </span>
                          {chip && (
                            <span
                              className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1 text-[9.5px] leading-4"
                              style={{ color: 'var(--ink-faint)' }}
                            >
                              {chip}
                            </span>
                          )}
                        </span>
                        <span className="block truncate font-mono text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                          {relPath(c.path, roots)}
                        </span>
                      </span>
                      {untracked && !ignoredCard && (
                        <span className="shrink-0 text-[9px]" style={{ color: 'var(--warn)' }}>
                          {translate('noBaseline')}
                        </span>
                      )}
                      {!untracked && <DiffStat adds={c.adds} dels={c.dels} ch={statCh} />}
                      {committedCard ? (
                        <span className="flex w-4 shrink-0 items-center justify-center" style={{ color: 'var(--ok)' }}>
                          <GitCommitHorizontal size={13} />
                        </span>
                      ) : ignoredCard ? (
                        <span className="w-4 shrink-0 text-center font-mono text-[11px] leading-none" style={{ color: 'var(--ink-faint)' }}>
                          {untracked ? '·' : st.label}
                        </span>
                      ) : (
                        <span className="w-4 shrink-0 text-center font-mono text-[11px] font-bold leading-none" style={{ color: st.color }}>
                          {st.label}
                        </span>
                      )}
                    </button>
                  );
                };

                const ignoredSection = changesSummary.hasIgnored ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        haptics.impact('light');
                        setIgnoredOpen((v) => !v);
                      }}
                      aria-expanded={ignoredOpen}
                      className="mt-2 flex min-h-[36px] w-full items-center gap-1.5 rounded-xl px-1 py-2 text-left text-[11.5px] font-medium active:bg-bg-hover/50"
                      style={{ color: 'var(--ink-faint)' }}
                    >
                      <ChevronRight
                        size={12}
                        className={`shrink-0 transition-transform duration-200 ${ignoredOpen ? 'rotate-90' : ''}`}
                      />
                      <span>{translate('wsChangesIgnoredSection', { n: changesSummary.ignoredCount })}</span>
                    </button>
                    {ignoredOpen && (
                      <div className="space-y-1.5">
                        {changesSummary.ignored.map((c) => renderChangeCard(c, 'ignored'))}
                      </div>
                    )}
                  </>
                ) : null;

                if (changesSummary.allIgnored) {
                  return (
                    <div>
                      <div className="mb-2 flex items-center gap-1.5 px-1 text-[11.5px] font-medium" style={{ color: 'var(--ink-faint)' }}>
                        <span>{translate('wsChangesAllIgnored', { n: changesSummary.ignoredCount })}</span>
                        {changesSummary.hasActiveTracked && (
                          <span className="ml-auto opacity-60">
                            <DiffStat adds={changesSummary.activeAdds} dels={changesSummary.activeDels} ch={statCh} />
                          </span>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        {changesSummary.ignored.map((c) => renderChangeCard(c, 'ignored'))}
                      </div>
                    </div>
                  );
                }

                if (changesSummary.partialCommitted) {
                  return (
                    <div>
                      <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-[11px] font-medium" style={{ color: 'var(--ink-faint)' }}>
                        <span>{translate('wsChangesPendingSection', { n: changesSummary.uncommittedCount })}</span>
                        {changesSummary.hasActiveTracked && (
                          <DiffStat adds={changesSummary.activeAdds} dels={changesSummary.activeDels} ch={statCh} />
                        )}
                      </div>
                      <div className="space-y-1.5">
                        {changesSummary.uncommitted.map((c) => renderChangeCard(c, 'uncommitted'))}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          haptics.impact('light');
                          setCommittedOpen((v) => !v);
                        }}
                        aria-expanded={committedOpen}
                        className="mt-2 flex min-h-[36px] w-full items-center gap-1.5 rounded-xl px-1 py-2 text-left text-[11.5px] font-medium active:bg-bg-hover/50"
                        style={{ color: 'var(--ok)' }}
                      >
                        <ChevronRight
                          size={12}
                          className={`shrink-0 transition-transform duration-200 ${committedOpen ? 'rotate-90' : ''}`}
                        />
                        <span>{translate('wsChangesCommittedSection', { n: changesSummary.committedCount })}</span>
                      </button>
                      {committedOpen && (
                        <div className="space-y-1.5">
                          {changesSummary.committed.map((c) => renderChangeCard(c, 'committed'))}
                        </div>
                      )}
                      {ignoredSection}
                    </div>
                  );
                }

                if (changesSummary.allCommitted) {
                  return (
                    <div>
                      <div className="mb-2 flex items-center gap-1.5 px-1 text-[11.5px] font-medium" style={{ color: 'var(--ok)' }}>
                        <GitCommitHorizontal size={13} className="shrink-0" />
                        <span>{translate('wsChangesAllCommitted', { n: changesSummary.committedCount })}</span>
                        {changesSummary.hasIgnored && (
                          <span className="font-normal" style={{ color: 'var(--ink-faint)' }}>
                            · {translate('wsChangesIgnoredCount', { n: changesSummary.ignoredCount })}
                          </span>
                        )}
                        {changesSummary.hasActiveTracked && (
                          <span className="ml-auto opacity-60">
                            <DiffStat adds={changesSummary.activeAdds} dels={changesSummary.activeDels} ch={statCh} />
                          </span>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        {changesSummary.committed.map((c) => renderChangeCard(c, 'committed'))}
                      </div>
                      {ignoredSection}
                    </div>
                  );
                }

                return (
                  <div>
                    <div className="space-y-1.5">
                      {changesSummary.uncommitted.map((c) => renderChangeCard(c, 'uncommitted'))}
                    </div>
                    {ignoredSection}
                  </div>
                );
              })()}
            </div>
          )}
        </>
      )}
    </Sheet>
  );
}
