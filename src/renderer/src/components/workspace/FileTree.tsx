/**
 * FileTree — lazy-loaded workspace tree with git status badges.
 * Absolute paths flow through; boundary checks live in the main process.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ChevronDown, ChevronRight, ClipboardCopy, ClipboardPaste, Copy, File as LucideFile, FilePlus, Folder, FolderOpen, FolderPlus, FolderSearch, MessageSquarePlus, PanelLeftClose, Pencil, RefreshCw, Scissors, Search, Terminal, Trash2, X } from 'lucide-react';

import FileIcon from './fileIcons';

import type { FsCreateKind, FsNode } from '@shared/ipc';
import { BrandSpinner } from '../brand';
import { useT } from '../../i18n';
// 菜单在点按后立即关闭，菜单内的反馈无处显示，故这些复制保持静默；
// 走 copyText 是为了拿到「永不抛」的保证（剪贴板不可用时旧写法会同步抛 TypeError）。
import { copyText } from '../../lib/clipboard';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { useScrollPositionRestore } from '../../hooks/useScrollPositionRestore';
import { probeRootCaseInsensitive } from './rootCaseProbe';
import { useChatStore } from '../../store/chatStore';
import {
  ensureSessionCoordination,
  ensureSessionMemory,
  findOwnerRoot,
  getCachedTreeChildren,
  isPathSameOrUnder,
  isSessionMemoryDeleted,
  notifyWorkspaceSignalChanged,
  panelPathEq,
  panelPathKey,
  peekSessionCoordination,
  peekSessionMemory,
  setCachedTreeChildren,
  useRightPanelMemoryStore,
  type FileTreeNodeRef,
} from '../../store/rightPanelMemoryStore';
import { formatShortcutText } from '../../shortcuts';
import { pathBaseName } from '../../workspaceContext';
import { Tip } from '../Tip';


interface Props {
  /** 会话级根目录（slot 顺序，不再以首个为 active）。 */
  roots: string[];
  /** 当前 active cwd — 导入/粘贴默认目标与高亮徽标。 */
  activeRoot?: string;
  /** 当前在预览/编辑面板中打开的文件 — 树中常驻高亮（无则 null）。 */
  activePath?: string | null;
  /** 存在未保存草稿的文件路径集合 — 行尾渲染强调小圆点。 */
  dirtyPaths?: ReadonlySet<string>;
  /** 标签右键「在文件树中定位」触发信号：清空过滤、逐级展开父目录、滚动居中并闪烁定位行。 */
  revealRequest?: { path: string; nonce: number } | null;
  onOpenFile: (path: string) => void;
  /** 当前 session id — 用于「添加到对话」（写入 chatStore）。 */
  sessionId: string;
  /** 终端目录候选 — 用于「通过终端打开」（打开新终端 tab）。 */
  onAddTerminal?: (cwd: string) => void;
  /** 宽屏分栏有打开文件时，提供主动收起文件树的入口。 */
  canCollapseList?: boolean;
  onCollapseList?: () => void;
  /** 窄态单栏显示列表时，提供一键返回原预览的入口。 */
  showPreviewToggle?: boolean;
  onBackToPreview?: () => void;
  hidden?: boolean;
}

/** 绝对路径归属的 workspace 根（Windows 不区分大小写；POSIX 区分大小写）；找不到退回 primary。 */
export function ownerRoot(path: string, roots: string[], sessionId?: string): string {
  return findOwnerRoot(path, roots, sessionId);
}

function refToFsNode(ref: FileTreeNodeRef | null): FsNode | null {
  return ref ? { name: pathBaseName(ref.path) || ref.path, path: ref.path, dir: ref.dir } : null;
}

function parentDirOf(rawPath: string): string {
  if (rawPath === '/' || rawPath === '\\') return rawPath;
  const trimmed = rawPath.replace(/[\\/]+$/, '');
  if (/^[a-zA-Z]:$/.test(trimmed)) {
    const sep = rawPath.includes('/') && !rawPath.includes('\\') ? '/' : '\\';
    return `${trimmed}${sep}`;
  }
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx < 0) return trimmed;
  if (idx === 0) return trimmed[0]!;
  const head = trimmed.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(head)) return `${head}${trimmed[idx]}`;
  return head;
}

/** 树内拖拽节点的自定义 MIME — Composer 据此识别内部拖拽
 *  （内部拖拽没有 File 对象，只能走 dataTransfer 自定义数据）。 */
export const TREE_NODE_MIME = 'application/x-cyberslots-fsnode';

/** 拖拽 ghost 用的内联图标（lucide Folder / FileText 同款路径）。 */
const GHOST_ICONS = {
  dir: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
  file: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>',
};

// git 徽标配色按 VS Code 惯例分色：新增绿 / 修改琥珀 / 删除红 / 重命名蓝。
// U（untracked）= 未跟踪新文件，与 A（已暂存新增）同为「新增」语义，用同色。
// 不用 accent —— 金色主题下 accent 与 warn 近似，新增/修改会混色。
const GIT_COLORS: Record<string, string> = {
  M: 'text-warn',
  A: 'text-ok',
  U: 'text-ok',
  D: 'text-err',
  R: 'text-info',
};

function seedInitialChildren(
  sessionId: string,
  roots: readonly string[],
  expandedMap: Record<string, string>,
): Record<string, FsNode[]> {
  const out: Record<string, FsNode[]> = {};
  for (const r of roots) {
    const cached = getCachedTreeChildren(sessionId, r, { root: r, sessionId });
    if (cached) out[r] = cached;
  }
  for (const rawDir of Object.values(expandedMap)) {
    const owner = findOwnerRoot(rawDir, roots, sessionId);
    const cached = getCachedTreeChildren(sessionId, rawDir, { root: owner, sessionId });
    if (cached) out[rawDir] = cached;
  }
  return out;
}

export default function FileTree({ roots, activeRoot, activePath = null, dirtyPaths, revealRequest = null, onOpenFile, sessionId, onAddTerminal, canCollapseList = false, onCollapseList, showPreviewToggle = false, onBackToPreview, hidden = false }: Props): JSX.Element {
  const t = useT();
  const wsSignalRev = useRightPanelMemoryStore((s) => s.workspaceSignalRev[sessionId] ?? 0);
  void wsSignalRev;

  const treeMem = peekSessionMemory(sessionId)?.fileTree;
  const expandedMap = treeMem?.expanded ?? {};
  const collapsedMap = treeMem?.collapsedRoots ?? {};
  const filter = treeMem?.filter ?? '';
  const clipboard = treeMem?.clipboard ?? null;
  const selectedNode = useMemo(() => refToFsNode(treeMem?.selectedNode ?? null), [treeMem?.selectedNode]);
  const focusedNodeRef = useRef<FsNode | null>(refToFsNode(treeMem?.focusedNode ?? null));
  const focusedMemRef = treeMem?.focusedNode ?? null;
  focusedNodeRef.current = refToFsNode(focusedMemRef);

  const [children, setChildren] = useState<Record<string, FsNode[]>>(() =>
    seedInitialChildren(sessionId, roots, treeMem?.expanded ?? {}),
  );
  const [git, setGit] = useState<Record<string, string>>({});
  // 被 .gitignore 忽略的路径（绝对路径，目录整条折叠 + 叶子文件逐条）— 置灰渲染。
  const [ignored, setIgnored] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  // 纯瞬态 UI（切换/卸载即复位，不进持久记忆）：dragOver / editingPath / deleteTarget / creating / menu。
  const [dragOver, setDragOver] = useState(false);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FsNode | null>(null);
  const [creating, setCreating] = useState<{ parentDir: string; kind: FsCreateKind } | null>(null);
  const [flashPath, setFlashPath] = useState<string | null>(null);
  const lastRevealNonceRef = useRef<number>(0);
  // 刷新按钮 loading：并发刷新按发起序号收敛，只有最后一次请求完成才停转。
  const [refreshing, setRefreshing] = useState(false);
  const refreshSeq = useRef(0);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  const [menu, setMenu] = useState<{
    x: number;
    y?: number;
    bottom?: number;
    maxHeight?: number;
    node: FsNode;
  } | null>(null);
  const [menuShown, setMenuShown] = useState(false);

  const lastSessionRef = useRef(sessionId);
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId;
    const nextMem = peekSessionMemory(sessionId)?.fileTree;
    setChildren(seedInitialChildren(sessionId, roots, nextMem?.expanded ?? {}));
    setGit({});
    setIgnored([]);
    setError(null);
    setDragOver(false);
    setEditingPath(null);
    setDeleteTarget(null);
    setCreating(null);
    setMenu(null);
    setMenuShown(false);
    setRefreshing(false);
    setFlashPath(null);
    lastRevealNonceRef.current = 0;
  }

  const { menuOpen, leaving } = useMenuAnimation(menuShown);
  useEscClose(menuShown, () => setMenuShown(false));
  const closeMenu = useCallback((): void => setMenuShown(false), []);

  const rootsKey = roots.join('|');
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const keyOf = useCallback(
    (p: string): string => panelPathKey(p, { root: findOwnerRoot(p, rootsRef.current, sessionId), sessionId }),
    [rootsKey, sessionId],
  );

  const setSelectedAndFocused = useCallback(
    (sel: FsNode | null, foc: FsNode | null = sel) => {
      focusedNodeRef.current = foc;
      const mem = ensureSessionMemory(sessionId);
      if (!mem) return;
      mem.fileTree.selectedNode = sel ? { path: sel.path, canonicalKey: keyOf(sel.path), dir: sel.dir } : null;
      mem.fileTree.focusedNode = foc ? { path: foc.path, canonicalKey: keyOf(foc.path), dir: foc.dir } : null;
      notifyWorkspaceSignalChanged(sessionId);
    },
    [sessionId, keyOf],
  );

  const setFilter = useCallback(
    (next: string) => {
      const mem = ensureSessionMemory(sessionId);
      if (!mem || mem.fileTree.filter === next) return;
      mem.fileTree.filter = next;
      notifyWorkspaceSignalChanged(sessionId);
    },
    [sessionId],
  );

  const setClipboard = useCallback(
    (next: { node: FsNode; op: 'cut' | 'copy' } | null) => {
      const mem = ensureSessionMemory(sessionId);
      if (!mem) return;
      mem.fileTree.clipboard = next
        ? { op: next.op, path: next.node.path, canonicalKey: keyOf(next.node.path), dir: next.node.dir }
        : null;
      notifyWorkspaceSignalChanged(sessionId);
    },
    [sessionId, keyOf],
  );

  const updateExpanded = useCallback(
    (updater: (prev: Record<string, string>) => Record<string, string>) => {
      const mem = ensureSessionMemory(sessionId);
      if (!mem) return;
      mem.fileTree.expanded = updater(mem.fileTree.expanded);
      notifyWorkspaceSignalChanged(sessionId);
    },
    [sessionId],
  );

  const updateCollapsedRoots = useCallback(
    (updater: (prev: Record<string, string>) => Record<string, string>) => {
      const mem = ensureSessionMemory(sessionId);
      if (!mem) return;
      mem.fileTree.collapsedRoots = updater(mem.fileTree.collapsedRoots);
      notifyWorkspaceSignalChanged(sessionId);
    },
    [sessionId],
  );
  const openMenu = useCallback((e: React.MouseEvent, n: FsNode): void => {
    e.preventDefault();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const MARGIN = 8;
    const GAP = 4;
    const MENU_APPROX_H = 430; // 菜单约 11~12 项，高约 380~430px
    const MENU_W = 224; // 菜单约 208px 宽 + 边距/阴影预留

    // 水平位置防溢出视口
    const x = Math.max(MARGIN, Math.min(e.clientX, vw - MENU_W));

    // 探测触发事件的目标行：是文件/目录行按钮还是树容器空白区
    const targetEl = (e.currentTarget as HTMLElement | null) ?? null;
    const rowEl = targetEl ? (targetEl.tagName === 'BUTTON' ? targetEl : targetEl.closest('button')) : null;
    const rect = rowEl?.getBoundingClientRect() ?? null;

    // 当命中具体文件行时，top/bottom 锚定在文件行上/下边缘；空白处则以鼠标 y 坐标为锚点
    const topAnchor = rect ? rect.top : e.clientY;
    const bottomAnchor = rect ? rect.bottom : e.clientY;
    const spaceBelow = vh - (bottomAnchor + GAP) - MARGIN;
    const spaceAbove = topAnchor - GAP - MARGIN;
    // 下方空间不足以容纳完整菜单且上方空间更大时向上翻转：
    // - 向上翻转：菜单底部锚定在目标行顶边上方（topAnchor 之上 GAP 间隙）；
    // - 向下展开：菜单顶部锚定在目标行底边下方（bottomAnchor 之下 GAP 间隙）；
    // 任何时候右键菜单都绝对不遮挡源文件那行。
    const flipUp = spaceBelow < MENU_APPROX_H && spaceAbove > spaceBelow;

    if (flipUp) {
      setMenu({
        x,
        bottom: Math.max(MARGIN, vh - topAnchor + GAP),
        maxHeight: Math.max(160, spaceAbove),
        node: n,
      });
    } else {
      const y = bottomAnchor + GAP;
      setMenu({
        x,
        y,
        maxHeight: Math.max(160, vh - y - MARGIN),
        node: n,
      });
    }
    setMenuShown(true);
  }, []);

  /** 相对路径 = 归属根前缀剥除（POSIX 区分大小写；Windows/已确认根按 canonical 剥除）。 */
  const relOf = (p: string): string => {
    const r = findOwnerRoot(p, roots, sessionId).replace(/[\\/]+$/, '');
    const pp = p.replace(/[\\/]+$/, '');
    if (isPathSameOrUnder(pp, r, { root: r, sessionId }) && !panelPathEq(pp, r, { root: r, sessionId })) {
      return pp.slice(r.length + 1);
    }
    return p;
  };

  // 改名 / 编辑文件：徽标 M/A/U/D/R 按状态染色（沿用现有 GIT_COLORS）。
  const fileStatusColor = (code: string): string => GIT_COLORS[code] ?? '';

  const primary =
    activeRoot && roots.some((r) => panelPathEq(r, activeRoot, { root: r, sessionId }))
      ? roots.find((r) => panelPathEq(r, activeRoot, { root: r, sessionId }))!
      : roots[0]!;
  const activeKey = activePath ? keyOf(activePath) : null;
  const dirtyKeys = useMemo<Set<string>>(() => {
    const out = new Set<string>();
    if (dirtyPaths) {
      for (const p of dirtyPaths) out.add(keyOf(p));
    }
    return out;
  }, [dirtyPaths, keyOf]);
  const flashKey = flashPath ? keyOf(flashPath) : null;

  const dirsWithChanges = useMemo<Set<string>>(() => {
    const dirs = new Set<string>();
    const sepRe = /[\\/]/;
    for (const p of Object.keys(git)) {
      const k = keyOf(p);
      const isUnc = k.startsWith('//');
      const parts = k.split(sepRe);
      let cur = '';
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i]!;
        if (i === 0 && seg === '') {
          cur = isUnc ? '//' : '/';
          continue;
        }
        cur = cur === '/' || cur === '//' ? `${cur}${seg}` : cur ? `${cur}/${seg}` : seg;
        dirs.add(cur);
      }
    }
    return dirs;
  }, [git, keyOf]);

  const ignoredKeys = useMemo<Set<string>>(() => {
    const keys = new Set<string>();
    for (const p of ignored) keys.add(keyOf(p));
    return keys;
  }, [ignored, keyOf]);
  const isIgnored = useCallback(
    (path: string): boolean => {
      const key = keyOf(path);
      if (ignoredKeys.has(key)) return true;
      for (const k of ignoredKeys) if (key.startsWith(`${k}/`)) return true;
      return false;
    },
    [ignoredKeys, keyOf],
  );

  const multi = roots.length > 1;
  const treeScrollRef = useRef<HTMLDivElement>(null);

  const loadDir = useCallback(
    async (dir: string): Promise<FsNode[] | null> => {
      const owner = findOwnerRoot(dir, rootsRef.current, sessionId);
      const dk = panelPathKey(dir, { root: owner, sessionId });
      const coord = ensureSessionCoordination(sessionId);
      const dirGen = (coord?.fileTree.dirReadGenByDir.get(dk) ?? 0) + 1;
      coord?.fileTree.dirReadGenByDir.set(dk, dirGen);
      try {
        const nodes = await window.cyberslots.fsTree(owner, dir);
        const curCoord = peekSessionCoordination(sessionId);
        if (
          activeSessionRef.current !== sessionId ||
          isSessionMemoryDeleted(sessionId) ||
          curCoord?.fileTree.dirReadGenByDir.get(dk) !== dirGen
        ) {
          return null;
        }
        setCachedTreeChildren(sessionId, dir, nodes, { root: owner, sessionId });
        setChildren((c) => ({ ...c, [dir]: nodes }));
        if (panelPathEq(dir, owner, { root: owner, sessionId })) {
          void probeRootCaseInsensitive(sessionId, owner, dir, nodes);
        }
        return nodes;
      } catch (err) {
        const curCoord = peekSessionCoordination(sessionId);
        if (
          activeSessionRef.current !== sessionId ||
          isSessionMemoryDeleted(sessionId) ||
          curCoord?.fileTree.dirReadGenByDir.get(dk) !== dirGen
        ) {
          return null;
        }
        setError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionId, rootsKey],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++refreshSeq.current;
    const coord = ensureSessionCoordination(sessionId);
    const refGen = coord ? ++coord.fileTree.refreshGen : seq;
    setRefreshing(true);
    setError(null);
    try {
      await Promise.all(roots.map((r) => loadDir(r)));
      const results = await Promise.all(roots.map((r) => window.cyberslots.fsGitStatus(r)));
      const curCoord = peekSessionCoordination(sessionId);
      if (
        activeSessionRef.current !== sessionId ||
        isSessionMemoryDeleted(sessionId) ||
        curCoord?.fileTree.refreshGen !== refGen
      ) {
        return;
      }
      setGit(Object.assign({}, ...results.map((res) => res.status)));
      setIgnored(results.flatMap((res) => res.ignored));
      const latestExpanded = Object.values(peekSessionMemory(sessionId)?.fileTree.expanded ?? {});
      await Promise.all(latestExpanded.map((dir) => loadDir(dir)));
    } catch (err) {
      if (activeSessionRef.current === sessionId && !isSessionMemoryDeleted(sessionId)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === refreshSeq.current && activeSessionRef.current === sessionId) setRefreshing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, rootsKey, loadDir]);

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, rootsKey]);

  // 脉冲高亮自动清除（独立 effect，不受父组件 roots 重渲染影响）。
  useEffect(() => {
    if (!flashPath) return;
    const timer = setTimeout(() => setFlashPath(null), 1800);
    return () => clearTimeout(timer);
  }, [flashPath]);

  // 加载出子节点后验证恢复态 selectedNode / focusedNode 是否仍存在于对应已加载父目录（失效即清）。
  useEffect(() => {
    const mem = peekSessionMemory(sessionId);
    if (!mem) return;
    const isStillPresent = (ref: FileTreeNodeRef | null): boolean => {
      if (!ref) return true;
      if (roots.some((r) => panelPathEq(r, ref.path, { root: r, sessionId }))) return true;
      const parent = parentDirOf(ref.path);
      const list = children[parent];
      if (!list) return true;
      return list.some((n) => panelPathEq(n.path, ref.path, { root: findOwnerRoot(n.path, roots, sessionId), sessionId }));
    };
    const selOk = isStillPresent(mem.fileTree.selectedNode);
    const focOk = isStillPresent(mem.fileTree.focusedNode);
    if (!selOk || !focOk) {
      if (!selOk) mem.fileTree.selectedNode = null;
      if (!focOk) {
        mem.fileTree.focusedNode = null;
        focusedNodeRef.current = null;
      }
      notifyWorkspaceSignalChanged(sessionId);
    }
  }, [children, roots, sessionId]);

  const treeScroll = useScrollPositionRestore({
    enabled: !hidden && children[primary] !== undefined,
    restoreKey: sessionId,
    scrollRef: treeScrollRef,
    savedPosition: treeMem ? { top: treeMem.scrollTop, left: treeMem.scrollLeft } : null,
    defaultPosition: { top: 0, left: 0 },
    onSave: (pos) => {
      const mem = ensureSessionMemory(sessionId);
      if (mem) {
        mem.fileTree.scrollTop = pos.top;
        mem.fileTree.scrollLeft = pos.left;
      }
    },
  });

  // 标签右键「在文件树中定位」：清空过滤、自顶向下按 fsTree 真实路径展开并加载祖先目录、
  // 抢占滚位恢复后滚入视口并触发脉冲高亮（不受 RightDock 重渲染新 roots 引用打断）。
  const preemptTreeScroll = treeScroll.preempt;
  useEffect(() => {
    if (!revealRequest || revealRequest.nonce === lastRevealNonceRef.current) return;
    lastRevealNonceRef.current = revealRequest.nonce;
    const targetPath = revealRequest.path;
    const curRoots = rootsRef.current;
    const owner = findOwnerRoot(targetPath, curRoots, sessionId);
    if (!isPathSameOrUnder(targetPath, owner, { root: owner, sessionId })) return;

    preemptTreeScroll();
    setFilter('');
    updateCollapsedRoots((prev) => {
      const rk = keyOf(owner);
      if (prev[rk] === undefined) return prev;
      const next = { ...prev };
      delete next[rk];
      return next;
    });

    const ancestors: string[] = [];
    let cur = parentDirOf(targetPath);
    while (cur && isPathSameOrUnder(cur, owner, { root: owner, sessionId })) {
      ancestors.push(cur);
      if (panelPathEq(cur, owner, { root: owner, sessionId })) break;
      const parent = parentDirOf(cur);
      if (parent === cur) break;
      cur = parent;
    }
    ancestors.reverse();

    setSelectedAndFocused({ name: pathBaseName(targetPath) || targetPath, path: targetPath, dir: false });
    setFlashPath(targetPath);

    let alive = true;
    const scrollTarget = (): void => {
      if (!alive) return;
      const container = treeScrollRef.current;
      if (!container) return;
      const targetKey = keyOf(targetPath);
      const buttons = container.querySelectorAll<HTMLElement>('[data-tree-path]');
      for (const btn of buttons) {
        const p = btn.dataset.treePath;
        if (p && keyOf(p) === targetKey) {
          btn.scrollIntoView?.({ block: 'center' });
          break;
        }
      }
    };

    void (async () => {
      // 自顶向下逐层加载，用 fsTree 返回的真实 n.path 对齐展开键与 children 键，
      // 避免 Windows 下链接正斜杠与 fsTree 反斜杠失配导致展开目录为空。
      let prevNodes = await loadDir(owner);
      for (const rawDir of ancestors) {
        if (!alive) return;
        if (panelPathEq(rawDir, owner, { root: owner, sessionId })) continue;
        const rawKey = keyOf(rawDir);
        const matched = prevNodes?.find((n) => n.dir && keyOf(n.path) === rawKey);
        const exactDir = matched?.path ?? rawDir;
        updateExpanded((prev) => (prev[rawKey] === exactDir ? prev : { ...prev, [rawKey]: exactDir }));
        prevNodes = await loadDir(exactDir);
      }
      if (!alive) return;
      preemptTreeScroll();
      requestAnimationFrame(scrollTarget);
    })();
    return () => {
      alive = false;
    };
  }, [revealRequest, rootsKey, sessionId, keyOf, setFilter, updateCollapsedRoots, updateExpanded, setSelectedAndFocused, loadDir, preemptTreeScroll]);

  // 外部变更感知：窗口获得焦点 / 从后台切回时自动刷新文件树 + git 状态。
  // 节流 2s — 快速切窗口不连发。
  const lastRefreshAt = useRef(0);
  useEffect(() => {
    const throttledRefresh = (): void => {
      const now = Date.now();
      if (now - lastRefreshAt.current < 2000) return;
      lastRefreshAt.current = now;
      void refresh();
    };
    const onVisChange = (): void => {
      if (document.visibilityState === 'visible') throttledRefresh();
    };
    window.addEventListener('focus', throttledRefresh);
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      window.removeEventListener('focus', throttledRefresh);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [refresh]);

  const toggle = (dir: string): void => {
    const dk = keyOf(dir);
    let shouldLoad = false;
    updateExpanded((prev) => {
      const next = { ...prev };
      if (next[dk] !== undefined) {
        delete next[dk];
      } else {
        next[dk] = dir;
        if (!children[dir]) shouldLoad = true;
      }
      return next;
    });
    if (shouldLoad) void loadDir(dir);
  };

  /** 获取用于新建的目标父目录 */
  const getTargetDir = useCallback((): string => {
    if (selectedNode) {
      if (selectedNode.dir) return selectedNode.path;
      const parent = parentDirOf(selectedNode.path);
      return parent || primary;
    }
    if (activePath) {
      const parent = parentDirOf(activePath);
      return parent || primary;
    }
    return primary;
  }, [selectedNode, activePath, primary]);

  /** 进入内联新建模式 */
  const beginCreate = (parentDir: string, kind: FsCreateKind): void => {
    setEditingPath(null);
    setError(null);
    setFilter('');
    const root = findOwnerRoot(parentDir, roots, sessionId);
    updateExpanded((prev) => {
      const next = { ...prev };
      let cur = parentDir;
      while (cur && isPathSameOrUnder(cur, root, { root, sessionId })) {
        next[keyOf(cur)] = cur;
        if (panelPathEq(cur, root, { root, sessionId })) break;
        const p = parentDirOf(cur);
        if (p === cur) break;
        cur = p;
      }
      return next;
    });
    updateCollapsedRoots((prev) => {
      const next = { ...prev };
      delete next[keyOf(root)];
      return next;
    });
    void loadDir(parentDir);
    setCreating({ parentDir, kind });
  };

  const submitCreate = async (raw: string): Promise<void> => {
    const current = creating;
    if (!current) return;
    const name = raw.trim();
    if (!name) {
      setCreating(null);
      return;
    }
    try {
      const newPath = await window.cyberslots.fsCreate(findOwnerRoot(current.parentDir, roots, sessionId), current.parentDir, name, current.kind);
      setCreating(null);
      setError(null);
      if (current.kind === 'folder') {
        updateExpanded((prev) => ({ ...prev, [keyOf(newPath)]: newPath }));
        const node: FsNode = { name, path: newPath, dir: true };
        setSelectedAndFocused(node);
      } else {
        const node: FsNode = { name, path: newPath, dir: false };
        setSelectedAndFocused(node);
      }
      await refresh();
      if (current.kind === 'file') onOpenFile(newPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCreating(null);
    }
  };

  // 拖树节点到输入框 = 插入文件/文件夹引用。自绘 ghost 胶囊：默认
  // ghost 是整行截图且锚点在按下位置，图块会相对光标下偏 — 这里把
  // 锚点定在 ghost 垂直中心，与光标严格对齐。
  const onNodeDragStart = (e: React.DragEvent, n: FsNode): void => {
    e.dataTransfer.setData(TREE_NODE_MIME, JSON.stringify({ name: n.name, path: n.path, dir: n.dir }));
    e.dataTransfer.setData('text/plain', n.path);
    e.dataTransfer.effectAllowed = 'copy';
    const ghost = document.createElement('div');
    ghost.className = 'fs-drag-ghost';
    ghost.innerHTML = n.dir ? GHOST_ICONS.dir : GHOST_ICONS.file;
    const label = document.createElement('span');
    label.textContent = n.name;
    ghost.appendChild(label);
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 10, ghost.getBoundingClientRect().height / 2);
    // 快照已取，下一帧即可移除。
    setTimeout(() => ghost.remove());
  };

  // 拖外部文件/文件夹进树 = 导入拷贝到 primary 根目录，完成后刷新。
  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault();
    setDragOver(false);
    // 树内节点拖回树里 = 无意义，不触发导入。
    if (e.dataTransfer.types.includes(TREE_NODE_MIME)) return;
    const paths: string[] = [];
    for (const file of Array.from(e.dataTransfer.files)) {
      const p = window.cyberslots.getPathForFile(file);
      if (p) paths.push(p);
    }
    if (paths.length) void window.cyberslots.fsImport(primary, paths).then(() => void refresh());
  };

  /** 粘贴：把 clipboard 里的源拷贝/移动到 destDir；恢复态剪贴板先校验源文件仍在磁盘。 */
  const paste = useCallback(async (destNode: FsNode | null): Promise<void> => {
    if (!clipboard) return;
    const destDir = destNode
      ? destNode.dir ? destNode.path : parentDirOf(destNode.path)
      : primary;
    const root = findOwnerRoot(clipboard.path, roots, sessionId);
    try {
      if (typeof window.cyberslots?.fsExists === 'function') {
        const exists = await window.cyberslots.fsExists(clipboard.path);
        if (!exists) {
          setClipboard(null);
          return;
        }
      }
      if (clipboard.op === 'cut') {
        const newPath = await window.cyberslots.fsMove(root, clipboard.path, destDir);
        useChatStore.getState().pushFsEvent(sessionId, { kind: 'moved', path: clipboard.path, newPath, dir: clipboard.dir });
        setClipboard(null);
      } else {
        await window.cyberslots.fsCopy(root, clipboard.path, destDir);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipboard, roots, sessionId, refresh, setClipboard]);

  const treeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (!(e.target instanceof Node) || !treeRef.current?.contains(e.target)) return;
      if (e.key === 'c') {
        const targetNode = focusedNodeRef.current ?? selectedNode;
        if (targetNode) {
          setClipboard({ node: targetNode, op: 'copy' });
          e.preventDefault();
        }
      } else if (e.key === 'x') {
        const targetNode = focusedNodeRef.current ?? selectedNode;
        if (targetNode) {
          setClipboard({ node: targetNode, op: 'cut' });
          e.preventDefault();
        }
      } else if (e.key === 'v') {
        if (clipboard) {
          void paste(focusedNodeRef.current ?? selectedNode);
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clipboard, paste, selectedNode, setClipboard]);


  // 过滤：匹配名称的所有节点 + 所有祖先目录（保持树结构可见）。
  const filterLower = filter.toLowerCase();

  const filteredPaths = useMemo<Set<string> | null>(() => {
    if (!filter) return null;
    const matches = new Set<string>();
    const walk = (d: string): boolean => {
      let anyChild = false;
      for (const n of children[d] ?? []) {
        if (n.name.toLowerCase().includes(filterLower)) {
          matches.add(n.path);
          anyChild = true;
        }
        if (n.dir && children[n.path]) {
          if (walk(n.path)) {
            matches.add(n.path);
            anyChild = true;
          }
        }
      }
      return anyChild;
    };
    for (const r of roots) walk(r);
    return matches;
  }, [children, roots, filter, filterLower]);

  /** VS Code Explorer 同款 phantom row：在目标父目录顶部显示一个内联命名输入框。 */
  const renderCreateRow = (dir: string, depth: number): JSX.Element | null => {
    if (!creating || creating.parentDir !== dir) return null;
    return (
      <div
        key={`__create__${dir}`}
        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-[3px] text-left text-[13px]"
        style={{ paddingLeft: 6 + depth * 14 }}
      >
        {creating.kind === 'folder' ? (
          <>
            <ChevronRight size={12} className="shrink-0 text-ink-faint" />
            <Folder size={13} className="shrink-0 text-accent/80" />
          </>
        ) : (
          <LucideFile size={13} className="ml-[18px] shrink-0 text-ink-faint" />
        )}
        <input
          autoFocus
          placeholder={creating.kind === 'folder' ? t('treeNewFolderPlaceholder') : t('treeNewFilePlaceholder')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // Escape 取消 — 阻止 blur 提交（标记已取消）。
              (e.target as HTMLInputElement).dataset.cancelled = '1';
              setCreating(null);
              return;
            }
            if (e.key === 'Enter') {
              // Enter 确认 — 通过 blur 单一出口提交，避免双重调用。
              (e.target as HTMLInputElement).blur();
            }
          }}
          onBlur={(e) => {
            if (e.target.dataset.cancelled) return;
            void submitCreate(e.target.value);
          }}
          className="min-w-0 flex-1 rounded border border-accent bg-bg-input px-1 py-0 text-[13px] text-ink outline-none"
        />
      </div>
    );
  };

  const renderNodes = (dir: string, depth: number): JSX.Element[] => {
    const createRow = renderCreateRow(dir, depth);
    return [
      ...(createRow ? [createRow] : []),
      ...(children[dir] ?? [])
        .filter((n) => !filteredPaths || filteredPaths.has(n.path))
        .map((n) => {
        const nKey = keyOf(n.path);
        const isMenuTarget = menuShown && menu !== null && keyOf(menu.node.path) === nKey;
        const isSelected = selectedNode !== null && keyOf(selectedNode.path) === nKey;
        const isActive = !n.dir && activeKey !== null && nKey === activeKey;
        const isDirty = !n.dir && dirtyKeys.has(nKey);
        const isFlashing = flashKey !== null && nKey === flashKey;
        const isRowHighlighted = isMenuTarget || isSelected || isActive;
        const fileCode = !n.dir ? git[n.path] : undefined;
        const dirChanged = n.dir && dirsWithChanges.has(nKey);
        const nodeIgnored = isIgnored(n.path);
        const nameColor = isActive || isSelected || isMenuTarget
          ? 'text-ink'
          : fileCode
            ? fileStatusColor(fileCode)
            : dirChanged
              ? 'text-warn/85'
              : 'text-ink';
        // 搜索模式下包含匹配后代的目录自动展开。
        const isExpanded = n.dir && (expandedMap[nKey] !== undefined || (filteredPaths !== null && filteredPaths.has(n.path)));
        return (
          <div key={n.path}>
            <Tip content={n.path}>
              <button
                data-tree-path={n.path}
                draggable={editingPath !== n.path}
                onDragStart={(e) => onNodeDragStart(e, n)}
                onFocus={() => setSelectedAndFocused(n)}
                onClick={() => {
                  setSelectedAndFocused(n);
                  if (editingPath !== n.path) n.dir ? toggle(n.path) : onOpenFile(n.path);
                }}
                onDoubleClick={() => editingPath !== n.path && !n.dir && onOpenFile(n.path)}
                onContextMenu={(e) => {
                  setSelectedAndFocused(n);
                  openMenu(e, n);
                }}
                className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-[3px] text-left text-[13px] ${
                  isRowHighlighted ? 'bg-bg-active font-medium' : 'hover:bg-bg-hover'
                }${isFlashing ? ' search-flash' : ''}${clipboard?.op === 'cut' && clipboard.canonicalKey === nKey ? ' opacity-50' : ''}`}
                style={{ paddingLeft: 6 + depth * 14 }}
              >
            {n.dir ? (
              <>
                {isExpanded ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
                {isExpanded ? <FolderOpen size={13} className={`shrink-0 ${nodeIgnored ? 'text-ink-faint' : 'text-accent/80'}`} /> : <Folder size={13} className={`shrink-0 ${nodeIgnored ? 'text-ink-faint' : 'text-accent/80'}`} />}
              </>
            ) : (
              <FileIcon name={n.name} size={13} className={`ml-[18px] shrink-0 ${isActive ? 'text-accent' : nodeIgnored ? 'text-ink-faint' : ''}`} />
            )}
            {/* 内联重命名模式 — 文件名变为 input */}
            {editingPath === n.path ? (
              <input
                autoFocus
                defaultValue={n.name}
                onFocus={(e) => {
                  // VS Code 风格：选中文件名不含扩展名部分，目录全选。
                  const val = e.target.value;
                  const dot = n.dir ? -1 : val.lastIndexOf('.');
                  e.target.setSelectionRange(0, dot > 0 ? dot : val.length);
                }}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    // Escape 取消 — 阻止 blur 提交（标记已取消）。
                    (e.target as HTMLInputElement).dataset.cancelled = '1';
                    setEditingPath(null);
                    return;
                  }
                  if (e.key === 'Enter') {
                    // Enter 确认 — 通过 blur 单一出口提交，避免双重调用。
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                onBlur={(e) => {
                  if (e.target.dataset.cancelled) return;
                  const newName = e.target.value.trim();
                  if (newName && newName !== n.name) {
                    void (async () => {
                      try {
                        // 用主进程返回的绝对新路径（此前手拼 `${parent}/${newName}` 会把
                        // Windows 的反斜杠父路径与正斜杠拼成混合分隔符）。
                        const newPath = await window.cyberslots.fsRename(findOwnerRoot(n.path, roots, sessionId), n.path, newName);
                        useChatStore.getState().pushFsEvent(sessionId, { kind: 'moved', path: n.path, newPath, dir: n.dir });
                        if (selectedNode && keyOf(selectedNode.path) === nKey) {
                          const updatedNode = { ...selectedNode, name: newName, path: newPath };
                          setSelectedAndFocused(updatedNode);
                        }
                        setError(null);
                        await refresh();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : String(err));
                      }
                    })();
                  }
                  setEditingPath(null);
                }}
                className="min-w-0 flex-1 rounded border border-accent bg-bg-input px-1 py-0 text-[13px] text-ink outline-none"
              />
            ) : (
              /* 文字色按派生 nameColor 走：active / fileCode / dirChanged / ink；
               * ignored 压过一切状态色 — 「这个文件不进版本库」是更强的语义。 */
              <span className={`min-w-0 flex-1 truncate ${nodeIgnored ? 'text-ink-faint' : nameColor}`}>{n.name}</span>
            )}
            {editingPath !== n.path && isDirty && (
              <span
                data-tree-dirty=""
                aria-label={t('fpUnsavedBadge')}
                className="h-[5px] w-[5px] shrink-0 self-center rounded-full bg-accent"
              />
            )}
            {editingPath !== n.path && !n.dir && fileCode && (
              <span className={`shrink-0 font-mono text-[10px] font-bold ${fileStatusColor(fileCode) || 'text-ink-faint'}`}>
                {fileCode}
              </span>
            )}
            {n.dir && dirChanged && (
              // IDE 风目录含变更指示：右侧暖色小圆点，aria-label 给读屏。
              <span
                aria-label={t('treeDirHasChanges')}
                className="ml-1 inline-block size-[7px] shrink-0 self-center rounded-full bg-warn"
              />
            )}
          </button>
          </Tip>
          {n.dir && isExpanded && renderNodes(n.path, depth + 1)}
        </div>
      );
    }),
    ];
  };

  return (
    <div
      ref={treeRef}
      className={`flex h-full flex-col ${dragOver ? 'outline outline-2 -outline-offset-2 outline-accent/60' : ''}`}
      onDragEnter={(e) => {
        e.preventDefault();
        // 内部节点拖拽不是导入场景，不亮导入描边。
        if (!e.dataTransfer.types.includes(TREE_NODE_MIME)) setDragOver(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        // 显式声明拷贝意图 — Windows Electron 下不设可能不触发 drop。
        e.dataTransfer.dropEffect = 'copy';
        if (!dragOver && !e.dataTransfer.types.includes(TREE_NODE_MIME)) setDragOver(true);
      }}
      onDragLeave={(e) => {
        // 仅当离开整个容器时取消高亮（避免子元素间移动闪烁）。
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={onDrop}
    >
      <div className="flex h-9 min-w-0 shrink-0 items-center gap-1 border-b border-line px-2">
        {canCollapseList && onCollapseList && (
          <Tip content={formatShortcutText(t('wsCollapseFileTree'))}>
            <button
              type="button"
              data-action="collapse-list"
              aria-label={formatShortcutText(t('wsCollapseFileTree'))}
              onClick={onCollapseList}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <PanelLeftClose size={14} />
            </button>
          </Tip>
        )}
        {showPreviewToggle && onBackToPreview && (
          <Tip content={t('wsBackToPreview')}>
            <button
              type="button"
              aria-label={t('wsBackToPreview')}
              onClick={onBackToPreview}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <PanelLeftClose size={14} />
            </button>
          </Tip>
        )}
        <Tip content={multi ? roots.join('\n') : primary}>
          <span className="block min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
            {multi ? t('treeProjectCount', { n: roots.length }) : pathBaseName(primary)}
          </span>
        </Tip>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tip content={t('treeNewFile')}>
            <button
              onClick={() => beginCreate(getTargetDir(), 'file')}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <FilePlus size={14} />
            </button>
          </Tip>
          <Tip content={t('treeNewFolder')}>
            <button
              onClick={() => beginCreate(getTargetDir(), 'folder')}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <FolderPlus size={14} />
            </button>
          </Tip>
          <Tip content={t('treeRefresh')}>
            <button
              onClick={() => void refresh()}
              disabled={refreshing}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50"
            >
              {refreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={14} />}
            </button>
          </Tip>
        </div>
      </div>
      {/* 搜索过滤 — 顶部固定，不随树滚动 */}
      <div className="flex min-w-0 items-center gap-1 px-2 pb-1">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search size={12} className="pointer-events-none absolute left-2 text-ink-faint" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('treeSearch')}
            className="h-7 w-full min-w-0 rounded-md border border-line bg-bg-input pl-7 pr-7 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
          />
          {filter && (
            <Tip content={t('treeSearchClear')}>
              <button
                onClick={() => setFilter('')}
                className="absolute right-1.5 rounded p-0.5 text-ink-faint hover:text-ink"
              >
                <X size={12} />
              </button>
            </Tip>
          )}
        </div>
      </div>
      <div
        ref={treeScrollRef}
        onScroll={(e) => treeScroll.onScroll(e.currentTarget)}
        className="min-h-0 flex-1 overflow-y-auto px-1 pb-2"
        onClick={(e) => {
          // 点击底部空白留白区域时清除子节点选中，让新建回到根目录
          if (e.target === e.currentTarget) {
            setSelectedAndFocused(null);
          }
        }}
        onContextMenu={(e) => {
          // 在空白处右键：呼出当前根目录的右键菜单
          if (e.target === e.currentTarget) {
            const rootNode: FsNode = { name: pathBaseName(primary), path: primary, dir: true };
            setSelectedAndFocused(rootNode);
            openMenu(e, rootNode);
          }
        }}
      >
        {error && (
          <div className="mb-1.5 flex items-start gap-1.5 rounded-lg border border-err/20 bg-err/10 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-err">
            <AlertCircle size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              onClick={() => setError(null)}
              className="ml-1 shrink-0 rounded p-0.5 text-err/70 transition hover:bg-err/15 hover:text-err"
              aria-label={t('close') ?? 'Close'}
            >
              <X size={12} />
            </button>
          </div>
        )}
        {dragOver && <div className="px-2 py-1 text-[11px] text-accent">{t('treeDropImport', { name: pathBaseName(primary) })}</div>}
        {/* 根目录未到达（undefined）= 读盘中，与空目录（[]）区分 — 避免初载瞬间的无指示空白 */}
        {children[primary] === undefined && !error ? (
          <div className="flex items-center gap-2 px-2 py-2 text-[12px] text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" /> {t('treeReadingDir')}
          </div>
        ) : multi ? (
          // 多根：每个项目一个可折叠分组（VS Code 多根风格），active 徽标跟随会话。
          roots.map((r) => {
            const rKey = keyOf(r);
            const folded = collapsedMap[rKey] !== undefined;
            const rootChanged = dirsWithChanges.has(rKey);
            const rootName = pathBaseName(r);
            const rootNode: FsNode = { name: rootName, path: r, dir: true };
            const isRootMenuTarget = menuShown && menu !== null && keyOf(menu.node.path) === rKey;
            const isRootSelected = selectedNode !== null && keyOf(selectedNode.path) === rKey;
            const isRootHighlighted = isRootMenuTarget || isRootSelected;
            return (
              <div key={r}>
                <Tip content={r}>
                  <button
                    draggable
                    onDragStart={(e) => onNodeDragStart(e, rootNode)}
                    onFocus={() => setSelectedAndFocused(rootNode)}
                    onClick={() => {
                      setSelectedAndFocused(rootNode);
                      updateCollapsedRoots((prev) => {
                        const next = { ...prev };
                        if (next[rKey] !== undefined) delete next[rKey];
                        else next[rKey] = r;
                        return next;
                      });
                    }}
                    onContextMenu={(e) => {
                      setSelectedAndFocused(rootNode);
                      openMenu(e, rootNode);
                    }}
                    className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-[4px] text-left text-[12px] font-semibold ${
                      isRootHighlighted ? 'bg-bg-active' : 'hover:bg-bg-hover'
                    } ${rootChanged ? 'text-warn/85' : 'text-ink'}`}
                  >
                  {folded ? <ChevronRight size={12} className="shrink-0" /> : <ChevronDown size={12} className="shrink-0" />}
                  <span className="min-w-0 flex-1 truncate">{rootName}</span>
                  {r === primary && <span className="shrink-0 rounded bg-accent-soft px-1 text-[9px] font-normal text-accent">active</span>}
                  {rootChanged && (
                    // 多根分组头：含变更时右侧暖色圆点，与递归目录对齐。
                    <span
                      aria-label={t('treeDirHasChanges')}
                      className="ml-1 inline-block size-[7px] shrink-0 self-center rounded-full bg-warn"
                    />
                  )}
                </button>
                </Tip>
                {!folded && renderNodes(r, 0)}
              </div>
            );
          })
        ) : (
          renderNodes(primary, 0)
        )}
        {/* 搜索无结果提示 */}
        {filter && filteredPaths && filteredPaths.size === 0 && (
          <div className="px-2 py-4 text-center text-[12px] text-ink-faint">{t('treeNoResults')}</div>
        )}
      </div>

      {/* 节点右键菜单 */}
      {menuOpen &&
        menu &&
        createPortal(
          <>
            <div
              className={`fixed inset-0 z-50 ${leaving ? 'overlay-out' : 'overlay-in'}`}
              onClick={closeMenu}
              onContextMenu={(e) => {
                e.preventDefault();
                closeMenu();
              }}
            />
            <div
              className={`fixed z-50 min-w-52 overflow-y-auto overscroll-contain rounded-lg border border-line bg-bg-input py-1 shadow-lg scroll-quiet ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
              style={{
                left: menu.x,
                ...(menu.bottom != null ? { bottom: menu.bottom } : { top: menu.y }),
                ...(menu.maxHeight != null ? { maxHeight: menu.maxHeight } : {}),
              }}
            >
              {/* ── 1. 添加到对话 ── */}
              <button
                onClick={() => {
                  useChatStore.setState((s) => ({
                    pendingComposerFiles: {
                      ...s.pendingComposerFiles,
                      [sessionId]: [
                        ...(s.pendingComposerFiles[sessionId] ?? []),
                        { name: menu.node.name, path: menu.node.path, dir: menu.node.dir },
                      ],
                    },
                  }));
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <MessageSquarePlus size={14} className="text-ink-softer" />
                {t('treeAddToChat')}
              </button>
              <div className="mx-2 my-1 h-px bg-line" />
              {/* ── 2. 在文件管理器中显示 ── */}
              <button
                onClick={() => {
                  void window.cyberslots.openIn('explorer', menu.node.path);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <FolderSearch size={14} className="text-ink-softer" />
                {t('treeReveal')}
              </button>
              {/* ── 3. 通过终端打开 ── */}
              {onAddTerminal && (
                <button
                  onClick={() => {
                    const cwd = menu.node.dir ? menu.node.path : menu.node.path.replace(/[\\/][^\\/]+$/, '');
                    onAddTerminal(cwd);
                    closeMenu();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
                >
                  <Terminal size={14} className="text-ink-softer" />
                  {t('treeOpenInTerminal')}
                </button>
              )}
              <div className="mx-2 my-1 h-px bg-line" />
              {/* ── 4. 新建文件（目标为文件时取其父目录，VS Code Explorer 同款）── */}
              <button
                onClick={() => {
                  const parentDir = menu.node.dir ? menu.node.path : menu.node.path.replace(/[\\/][^\\/]+$/, '');
                  beginCreate(parentDir, 'file');
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <FilePlus size={14} className="text-ink-softer" />
                {t('treeNewFile')}
              </button>
              {/* ── 4b. 新建文件夹 ── */}
              <button
                onClick={() => {
                  const parentDir = menu.node.dir ? menu.node.path : menu.node.path.replace(/[\\/][^\\/]+$/, '');
                  beginCreate(parentDir, 'folder');
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <FolderPlus size={14} className="text-ink-softer" />
                {t('treeNewFolder')}
              </button>
              <div className="mx-2 my-1 h-px bg-line" />
              {/* ── 5. 剪切 ── */}
              <button
                onClick={() => {
                  setClipboard({ node: menu.node, op: 'cut' });
                  void copyText(menu.node.path);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <Scissors size={14} className="text-ink-softer" />
                {t('treeCut')}
              </button>
              {/* ── 6. 复制 ── */}
              <button
                onClick={() => {
                  setClipboard({ node: menu.node, op: 'copy' });
                  void copyText(menu.node.path);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <ClipboardCopy size={14} className="text-ink-softer" />
                {t('treeCopy')}
              </button>
              {/* ── 6b. 粘贴（有剪贴板内容时显示）── */}
              {clipboard && (
                <button
                  onClick={() => {
                    void paste(menu.node);
                    closeMenu();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
                >
                  <ClipboardPaste size={14} className="text-ink-softer" />
                  {t('treePaste')}
                </button>
              )}
              {/* ── 7. 复制路径 ── */}
              <button
                onClick={() => {
                  void copyText(menu.node.path);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <Copy size={14} className="text-ink-softer" />
                {t('treeCopyPath')}
              </button>
              {/* ── 8. 复制相对路径 ── */}
              <button
                onClick={() => {
                  void copyText(relOf(menu.node.path));
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <Copy size={14} className="text-ink-softer" />
                {t('treeCopyRelPath')}
              </button>
              <div className="mx-2 my-1 h-px bg-line" />
              {/* ── 9. 重命名 ── */}
              <button
                onClick={() => {
                  setEditingPath(menu.node.path);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <Pencil size={14} className="text-ink-softer" />
                {t('treeRename')}
              </button>
              {/* ── 10. 删除 ── */}
              <button
                onClick={() => {
                  setDeleteTarget(menu.node);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-err hover:bg-err/10"
              >
                <Trash2 size={14} className="text-err" />
                {t('treeDelete')}
              </button>
            </div>
          </>,
          document.body,
        )}
      {/* 删除确认弹窗 — 自绘主题化模态 */}
      <DeleteConfirmModal
        target={deleteTarget}
        onConfirm={async (targetNode) => {
          try {
            await window.cyberslots.fsDelete(findOwnerRoot(targetNode.path, roots, sessionId), targetNode.path);
            // 告知视图层：已打开该文件（或该目录下文件）的预览/编辑态须失效。
            useChatStore.getState().pushFsEvent(sessionId, { kind: 'deleted', path: targetNode.path, dir: targetNode.dir });
            if (selectedNode && keyOf(selectedNode.path) === keyOf(targetNode.path)) {
              setSelectedAndFocused(null);
            }
            setError(null);
            await refresh();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            setError(msg);
            throw err;
          }
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}

/** 删除确认弹窗 — 主题化自绘模态，替代 window.confirm。 */
function DeleteConfirmModal({
  target,
  onConfirm,
  onClose,
}: {
  target: FsNode | null;
  onConfirm: (target: FsNode) => Promise<void>;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { mounted, stage } = useOverlayTransition(target !== null, MODAL_DURATION);

  const handleClose = (): void => {
    if (deleting) return;
    onClose();
  };

  useEscClose(target !== null && !deleting, handleClose);

  // 每次打开新的 target 时重置错误与加载状态
  useEffect(() => {
    if (target) {
      setError(null);
      setDeleting(false);
    }
  }, [target]);

  // 离场动画期间 target 已被置 null，缓存最后一个 target 避免动画中闪空。
  const lastTarget = useRef<FsNode | null>(null);
  if (target) lastTarget.current = target;
  const display = target ?? lastTarget.current;

  if (!mounted || !display) return null;

  const handleConfirm = async (): Promise<void> => {
    if (deleting || !display) return;
    setDeleting(true);
    setError(null);
    try {
      await onConfirm(display);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  return createPortal(
    <div
      data-airspace-safe="workspace-file-tree-overlay"
      className={`fixed inset-0 z-40 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={handleClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[360px] rounded-2xl border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-3 flex items-center justify-between">
          <span className="text-sm font-semibold">{t('treeDelete')}</span>
          <button
            disabled={deleting}
            onClick={handleClose}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>
        <div className="text-ui leading-6 text-ink-soft">
          {t('treeDeleteConfirm', { name: display.name })}
        </div>
        <div className="mt-1 text-[12px] text-ink-faint">{t('treeDeleteWarn')}</div>
        {error && (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-err/20 bg-err/10 p-2.5 text-[12px] leading-relaxed text-err">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            disabled={deleting}
            onClick={handleClose}
            className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
          >
            {t('cancel')}
          </button>
          <button
            disabled={deleting}
            onClick={() => void handleConfirm()}
            className="flex items-center justify-center gap-1.5 rounded-lg bg-err px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-60"
          >
            {deleting && <BrandSpinner size={14} color="#fff" />}
            <span>{t('treeDelete')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
