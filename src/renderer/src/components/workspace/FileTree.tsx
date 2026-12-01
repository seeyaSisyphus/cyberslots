/**
 * FileTree — lazy-loaded workspace tree with git status badges.
 * Absolute paths flow through; boundary checks live in the main process.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ArrowLeft, ChevronDown, ChevronRight, ClipboardCopy, ClipboardPaste, Copy, File as LucideFile, FilePlus, Folder, FolderOpen, FolderPlus, FolderSearch, MessageSquarePlus, Pencil, RefreshCw, Scissors, Search, Terminal, Trash2, X } from 'lucide-react';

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
import { useChatStore } from '../../store/chatStore';
import { pathBaseName } from '../../workspaceContext';
import { Tip } from '../Tip';


interface Props {
  /** 会话级根目录（slot 顺序，不再以首个为 active）。 */
  roots: string[];
  /** 当前 active cwd — 导入/粘贴默认目标与高亮徽标。 */
  activeRoot?: string;
  /** 当前在预览/编辑面板中打开的文件 — 树中常驻高亮（无则 null）。 */
  activePath?: string | null;
  onOpenFile: (path: string) => void;
  /** 当前 session id — 用于「添加到对话」（写入 chatStore）。 */
  sessionId: string;
  /** 终端目录候选 — 用于「通过终端打开」（打开新终端 tab）。 */
  onAddTerminal?: (cwd: string) => void;
  /** 窄态单栏显示列表时，提供一键返回原预览的入口。 */
  showPreviewToggle?: boolean;
  onBackToPreview?: () => void;
}

/** 绝对路径归属的 workspace 根（Windows 不区分大小写）；找不到退回 primary。
 *  多根下 fsTree/fsWrite 的边界校验必须用归属根，用 primary 会误判越界。 */
export function ownerRoot(path: string, roots: string[]): string {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();
  const p = norm(path);
  for (const r of roots) {
    const rn = norm(r);
    if (p === rn || p.startsWith(rn + '\\') || p.startsWith(rn + '/')) return r;
  }
  return roots[0]!;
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

export default function FileTree({ roots, activeRoot, activePath = null, onOpenFile, sessionId, onAddTerminal, showPreviewToggle = false, onBackToPreview }: Props): JSX.Element {
  const t = useT();
  const [children, setChildren] = useState<Record<string, FsNode[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // 多根时根分组可折叠 — 记「已折叠」而非「已展开」，默认全展开。
  const [collapsedRoots, setCollapsedRoots] = useState<Set<string>>(new Set());
  const [git, setGit] = useState<Record<string, string>>({});
  // 被 .gitignore 忽略的路径（绝对路径，目录整条折叠 + 叶子文件逐条）— 置灰渲染。
  const [ignored, setIgnored] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  // 拖放导入高亮（拖入区域时描边）。
  const [dragOver, setDragOver] = useState(false);
  // 搜索过滤。
  const [filter, setFilter] = useState('');
  // 剪贴板状态：记录剪切/复制的源节点 + 操作类型（cut = 移动，copy = 拷贝）。
  const [clipboard, setClipboard] = useState<{ node: FsNode; op: 'cut' | 'copy' } | null>(null);
  // 内联重命名：正在编辑的节点路径（仅一个节点同时可编辑）。
  const [editingPath, setEditingPath] = useState<string | null>(null);
  // 删除确认弹窗：记录待删除的节点。
  const [deleteTarget, setDeleteTarget] = useState<FsNode | null>(null);
  // 内联新建：父目录 + 类型（VS Code Explorer 同款 phantom row）。
  const [creating, setCreating] = useState<{ parentDir: string; kind: FsCreateKind } | null>(null);
  // 当前在文件树中选中的节点（文件或文件夹），用于背景高亮及顶部工具栏/快捷键操作的目标上下文。
  const [selectedNode, setSelectedNode] = useState<FsNode | null>(null);
  // 刷新按钮 loading：并发刷新按发起序号收敛，只有最后一次请求完成才停转。
  const [refreshing, setRefreshing] = useState(false);
  const refreshSeq = useRef(0);
  // 右键菜单：menu 数据在离场动画期间保留（leaving 时不清空），menuShown 驱动开合。
  const [menu, setMenu] = useState<{
    x: number;
    y?: number;
    bottom?: number;
    maxHeight?: number;
    node: FsNode;
  } | null>(null);
  const [menuShown, setMenuShown] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(menuShown);
  useEscClose(menuShown, () => setMenuShown(false));
  const closeMenu = useCallback((): void => setMenuShown(false), []);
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

  /** 相对路径 = 归属根前缀剥除（大小写不敏感比较，保留原始大小写输出）。 */
  const relOf = (p: string): string => {
    const r = ownerRoot(p, roots).replace(/[\\/]+$/, '');
    const pp = p.replace(/[\\/]+$/, '');
    const low = pp.toLowerCase();
    return low.startsWith(r.toLowerCase() + '\\') || low.startsWith(r.toLowerCase() + '/') ? pp.slice(r.length + 1) : p;
  };

  // 改名 / 编辑文件：徽标 M/A/U/D/R 按状态染色（沿用现有 GIT_COLORS）。
  // 与文件本身共用配色——徽标已是单字符，文件名同步染色更易扫读。
  const fileStatusColor = (code: string): string => GIT_COLORS[code] ?? '';

  // Windows 路径大小写不敏感 + 分隔符混用，比较前统一归一化。
  const normKey = (p: string): string => p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const primary = activeRoot && roots.some((r) => normKey(r) === normKey(activeRoot)) ? roots.find((r) => normKey(r) === normKey(activeRoot))! : roots[0]!;
  // normKey 必须在 useMemo 工厂之前声明——渲染期同步执行工厂，let/const
  // 没有提升会撞 TDZ（曾在第一次跑 set-git 时叠造成静默崩溃，已踩坑）。
  const activeKey = activePath ? normKey(activePath) : null;

  // 「含变更后代」的目录集 — git 仅给叶文件绝对路径，按前缀汇总所有
  // 祖先目录；子节点未展开也照常显圆点（VS Code 风）。闭包通过上面的
  // normKey 拼前缀；deps=[git]，状态变更即重算。
  const dirsWithChanges = useMemo<Set<string>>(() => {
    const dirs = new Set<string>();
    const sepRe = /[\\/]/;
    for (const p of Object.keys(git)) {
      const parts = normKey(p).split(sepRe);
      let cur = '';
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
        dirs.add(cur);
      }
    }
    return dirs;
  }, [git]);

  // 被 git 忽略的节点判定 — ignored 里的目录整条折叠（`node_modules/`）、
  // 叶子文件逐条；节点命中 = 自身或任一祖先（含目录子孙）在清单里，单靠
  // 归一化字符串前缀即可覆盖（与 dirsWithChanges 同 key 空间）。
  const ignoredKeys = useMemo<Set<string>>(() => {
    const keys = new Set<string>();
    for (const p of ignored) keys.add(normKey(p));
    return keys;
  }, [ignored]);
  const isIgnored = useCallback(
    (path: string): boolean => {
      const key = normKey(path);
      if (ignoredKeys.has(key)) return true;
      for (const k of ignoredKeys) if (key.startsWith(`${k}/`)) return true;
      return false;
    },
    [ignoredKeys],
  );

  const multi = roots.length > 1;
  const rootsKey = roots.join('|');

  const loadDir = useCallback(
    async (dir: string): Promise<void> => {
      try {
        const nodes = await window.cyberslots.fsTree(ownerRoot(dir, roots), dir);
        setChildren((c) => ({ ...c, [dir]: nodes }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootsKey],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    setError(null);
    try {
      await Promise.all(roots.map((r) => loadDir(r)));
      // git 状态各根分别取再合并（key 是绝对路径，不会冲突）；ignored 清单
      // 同步合并（非 git 仓库为空数组，置灰自然不出现）。
      const results = await Promise.all(roots.map((r) => window.cyberslots.fsGitStatus(r)));
      setGit(Object.assign({}, ...results.map((res) => res.status)));
      setIgnored(results.flatMap((res) => res.ignored));
      // Reload any expanded dirs so the tree stays fresh — 等待全部完成，
      // 顶部刷新按钮要转就转到整棵树（含展开层）真正刷新完为止。
      await Promise.all(Array.from(expanded).map((dir) => loadDir(dir)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // 有更新的刷新请求在途时，本次 finally 不提前停转。
      if (seq === refreshSeq.current) setRefreshing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey, expanded, loadDir]);

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey]);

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
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) {
        next.delete(dir);
      } else {
        next.add(dir);
        if (!children[dir]) void loadDir(dir);
      }
      return next;
    });
  };

  /** 获取用于新建的目标父目录：
   * 1. 优先使用当前选中的节点（文件夹为自身，文件为其父目录）；
   * 2. 其次使用当前在编辑器打开的文件所在父目录；
   * 3. 兜底到 active 根目录 primary。 */
  const getTargetDir = useCallback((): string => {
    if (selectedNode) {
      if (selectedNode.dir) return selectedNode.path;
      const parent = selectedNode.path.replace(/[\\/][^\\/]+$/, '');
      return parent || primary;
    }
    if (activePath) {
      const parent = activePath.replace(/[\\/][^\\/]+$/, '');
      return parent || primary;
    }
    return primary;
  }, [selectedNode, activePath, primary]);

  /** 进入内联新建模式：展开父目录及其所有祖先目录、确保它已读取，并清掉搜索过滤避免新行被隐藏。 */
  const beginCreate = (parentDir: string, kind: FsCreateKind): void => {
    setEditingPath(null);
    setError(null);
    setFilter('');
    const root = ownerRoot(parentDir, roots);
    // 确保从目标父目录到根目录的整条路径都被展开
    setExpanded((prev) => {
      const next = new Set(prev);
      let cur = parentDir;
      const normRoot = normKey(root);
      while (cur && normKey(cur).startsWith(normRoot)) {
        next.add(cur);
        if (normKey(cur) === normRoot) break;
        const p = cur.replace(/[\\/][^\\/]+$/, '');
        if (p === cur) break;
        cur = p;
      }
      return next;
    });
    setCollapsedRoots((prev) => {
      const next = new Set(prev);
      next.delete(root);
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
      const newPath = await window.cyberslots.fsCreate(ownerRoot(current.parentDir, roots), current.parentDir, name, current.kind);
      setCreating(null);
      setError(null);
      // 新建文件夹后展开并选中，新建文件交给右侧预览/编辑器打开并选中（VS Code 同款）。
      if (current.kind === 'folder') {
        setExpanded((prev) => new Set(prev).add(newPath));
        const node: FsNode = { name, path: newPath, dir: true };
        setSelectedNode(node);
        focusedNode.current = node;
      } else {
        const node: FsNode = { name, path: newPath, dir: false };
        setSelectedNode(node);
        focusedNode.current = node;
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

  /** 粘贴：把 clipboard 里的源拷贝/移动到 destDir。
   *  destDir = 目标节点是目录则自身，否则取父目录（VS Code 同款）。 */
  const paste = useCallback(async (destNode: FsNode | null): Promise<void> => {
    if (!clipboard) return;
    const destDir = destNode
      ? destNode.dir ? destNode.path : destNode.path.replace(/[\\/][^\\/]+$/, '')
      : primary;
    const root = ownerRoot(clipboard.node.path, roots);
    try {
      if (clipboard.op === 'cut') {
        const newPath = await window.cyberslots.fsMove(root, clipboard.node.path, destDir);
        useChatStore.getState().pushFsEvent(sessionId, { kind: 'moved', path: clipboard.node.path, newPath, dir: clipboard.node.dir });
        setClipboard(null); // 剪切后清空（VS Code：粘贴一次即消）
      } else {
        await window.cyberslots.fsCopy(root, clipboard.node.path, destDir);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipboard, roots, refresh]);

  // Ctrl+C / Ctrl+X / Ctrl+V — 仅在文件树区域内、且无内联编辑/搜索框焦点时响应。
  // focusedNode: 最近一次获得焦点的树节点（右键菜单也会更新）；
  // 粘贴目标用 focusedNode（目录则粘入、文件则粘入父目录）。
  const treeRef = useRef<HTMLDivElement>(null);
  const focusedNode = useRef<FsNode | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (!treeRef.current?.contains(e.target as Node)) return;
      if (e.key === 'c') {
        const targetNode = focusedNode.current ?? selectedNode;
        if (targetNode) {
          setClipboard({ node: targetNode, op: 'copy' });
          e.preventDefault();
        }
      } else if (e.key === 'x') {
        const targetNode = focusedNode.current ?? selectedNode;
        if (targetNode) {
          setClipboard({ node: targetNode, op: 'cut' });
          e.preventDefault();
        }
      } else if (e.key === 'v') {
        if (clipboard) {
          void paste(focusedNode.current ?? selectedNode);
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clipboard, paste]);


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
        const isMenuTarget = menuShown && menu !== null && normKey(menu.node.path) === normKey(n.path);
        const isSelected = selectedNode !== null && normKey(selectedNode.path) === normKey(n.path);
        const isActive = !n.dir && activeKey !== null && normKey(n.path) === activeKey;
        const isRowHighlighted = isMenuTarget || isSelected || isActive;
        const fileCode = !n.dir ? git[n.path] : undefined;
        // 目录级提示：任一后代变更即在右侧显圆点；未展开子节点也照常显
        // （与 IDE 视图一致），闭包复用上面的 normKey 归一化路径。
        const dirChanged = n.dir && dirsWithChanges.has(normKey(n.path));
        // 被 .gitignore 忽略 — IDE 同款置灰（名字/图标降为 ink-faint），不抢
        // 状态色：ignored 与 git 状态互斥（`!!` 条目不会同时出现在 status 里）。
        const nodeIgnored = isIgnored(n.path);
        // 文件名配色：active 用 ink；文件按状态色；目录按子变更暖色
        // （text-warn/85 略降饱和，呼应 IDE 视觉而非硬撞 warn）。
        const nameColor = isActive || isSelected || isMenuTarget
          ? 'text-ink'
          : fileCode
            ? fileStatusColor(fileCode)
            : dirChanged
              ? 'text-warn/85'
              : 'text-ink';
        // 搜索模式下包含匹配后代的目录自动展开。
        const isExpanded = n.dir && (expanded.has(n.path) || (filteredPaths !== null && filteredPaths.has(n.path)));
        return (
          <div key={n.path}>
            <Tip content={n.path}>
              <button
                draggable={editingPath !== n.path}
                onDragStart={(e) => onNodeDragStart(e, n)}
                onFocus={() => { focusedNode.current = n; setSelectedNode(n); }}
                onClick={() => {
                  focusedNode.current = n;
                  setSelectedNode(n);
                  if (editingPath !== n.path) n.dir ? toggle(n.path) : onOpenFile(n.path);
                }}
                onDoubleClick={() => editingPath !== n.path && !n.dir && onOpenFile(n.path)}
                onContextMenu={(e) => {
                  focusedNode.current = n;
                  setSelectedNode(n);
                  openMenu(e, n);
                }}
                className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-[3px] text-left text-[13px] ${
                  isRowHighlighted ? 'bg-bg-active font-medium' : 'hover:bg-bg-hover'
                }${clipboard?.op === 'cut' && clipboard.node.path === n.path ? ' opacity-50' : ''}`}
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
                        const newPath = await window.cyberslots.fsRename(ownerRoot(n.path, roots), n.path, newName);
                        useChatStore.getState().pushFsEvent(sessionId, { kind: 'moved', path: n.path, newPath, dir: n.dir });
                        if (selectedNode && normKey(selectedNode.path) === normKey(n.path)) {
                          const updatedNode = { ...selectedNode, name: newName, path: newPath };
                          setSelectedNode(updatedNode);
                          focusedNode.current = updatedNode;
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
      <div className="flex min-w-0 items-center justify-between gap-1 px-2 py-1.5">
        <Tip content={multi ? roots.join('\n') : primary}>
          <span className="block min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
            {multi ? t('treeProjectCount', { n: roots.length }) : pathBaseName(primary)}
          </span>
        </Tip>
        <div className="flex shrink-0 items-center gap-0.5">
          {showPreviewToggle && onBackToPreview && (
            <Tip content={t('wsBackToPreview')}>
              <button
                type="button"
                aria-label={t('wsBackToPreview')}
                onClick={onBackToPreview}
                className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <ArrowLeft size={14} />
              </button>
            </Tip>
          )}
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
        className="min-h-0 flex-1 overflow-y-auto px-1 pb-2"
        onClick={(e) => {
          // 点击底部空白留白区域时清除子节点选中，让新建回到根目录
          if (e.target === e.currentTarget) {
            setSelectedNode(null);
            focusedNode.current = null;
          }
        }}
        onContextMenu={(e) => {
          // 在空白处右键：呼出当前根目录的右键菜单
          if (e.target === e.currentTarget) {
            const rootNode: FsNode = { name: pathBaseName(primary), path: primary, dir: true };
            setSelectedNode(rootNode);
            focusedNode.current = rootNode;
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
            const folded = collapsedRoots.has(r);
            // 多根项目本身也按 dirsWithChanges 染色；与递归节点同一组 key 空间，
            // 无需重复造前缀汇总。含变更时给 text-warn/85 + 圆点。
            const rootChanged = dirsWithChanges.has(normKey(r));
            const rootName = pathBaseName(r);
            const rootNode: FsNode = { name: rootName, path: r, dir: true };
            const isRootMenuTarget = menuShown && menu !== null && normKey(menu.node.path) === normKey(r);
            const isRootSelected = selectedNode !== null && normKey(selectedNode.path) === normKey(r);
            const isRootHighlighted = isRootMenuTarget || isRootSelected;
            return (
              <div key={r}>
                <Tip content={r}>
                  <button
                    draggable
                    onDragStart={(e) => onNodeDragStart(e, rootNode)}
                    onFocus={() => { focusedNode.current = rootNode; setSelectedNode(rootNode); }}
                    onClick={() => {
                      focusedNode.current = rootNode;
                      setSelectedNode(rootNode);
                      setCollapsedRoots((prev) => {
                        const next = new Set(prev);
                        if (next.has(r)) next.delete(r);
                        else next.add(r);
                        return next;
                      });
                    }}
                    onContextMenu={(e) => {
                      focusedNode.current = rootNode;
                      setSelectedNode(rootNode);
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
            await window.cyberslots.fsDelete(ownerRoot(targetNode.path, roots), targetNode.path);
            // 告知视图层：已打开该文件（或该目录下文件）的预览/编辑态须失效。
            useChatStore.getState().pushFsEvent(sessionId, { kind: 'deleted', path: targetNode.path, dir: targetNode.dir });
            if (selectedNode && normKey(selectedNode.path) === normKey(targetNode.path)) {
              setSelectedNode(null);
              focusedNode.current = null;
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
