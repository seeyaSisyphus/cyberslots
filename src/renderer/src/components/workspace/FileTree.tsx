/**
 * FileTree — lazy-loaded workspace tree with git status badges.
 * Absolute paths flow through; boundary checks live in the main process.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Copy, Folder, FolderOpen, FolderSearch, RefreshCw } from 'lucide-react';

import FileIcon from './fileIcons';

import type { FsNode } from '@shared/ipc';
import { BrandSpinner } from '../brand';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';

interface Props {
  /** workspace 全部根目录（首个为 primary）；普通项目传单元素数组。 */
  roots: string[];
  /** 当前在预览/编辑面板中打开的文件 — 树中常驻高亮（无则 null）。 */
  activePath?: string | null;
  onOpenFile: (path: string) => void;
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

export default function FileTree({ roots, activePath = null, onOpenFile }: Props): JSX.Element {
  const t = useT();
  const [children, setChildren] = useState<Record<string, FsNode[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // 多根时根分组可折叠 — 记「已折叠」而非「已展开」，默认全展开。
  const [collapsedRoots, setCollapsedRoots] = useState<Set<string>>(new Set());
  const [git, setGit] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  // 拖放导入高亮（拖入区域时描边）。
  const [dragOver, setDragOver] = useState(false);

  // 右键菜单：menu 数据在离场动画期间保留（leaving 时不清空），menuShown 驱动开合。
  const [menu, setMenu] = useState<{ x: number; y: number; node: FsNode } | null>(null);
  const [menuShown, setMenuShown] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(menuShown);
  useEscClose(menuShown, () => setMenuShown(false));
  const closeMenu = useCallback((): void => setMenuShown(false), []);
  const openMenu = useCallback((e: React.MouseEvent, n: FsNode): void => {
    e.preventDefault();
    // 贴边时向左/上翻，避免溢出视口（菜单约 176px 宽、3 行高）。
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - 184),
      y: Math.min(e.clientY, window.innerHeight - 120),
      node: n,
    });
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
    setError(null);
    await Promise.all(roots.map((r) => loadDir(r)));
    // git 状态各根分别取再合并（key 是绝对路径，不会冲突）。
    const maps = await Promise.all(roots.map((r) => window.cyberslots.fsGitStatus(r)));
    setGit(Object.assign({}, ...maps));
    // Reload any expanded dirs so the tree stays fresh.
    for (const dir of expanded) void loadDir(dir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey, expanded, loadDir]);

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey]);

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
    if (paths.length) void window.cyberslots.fsImport(roots[0]!, paths).then(() => void refresh());
  };

  const renderNodes = (dir: string, depth: number): JSX.Element[] =>
    (children[dir] ?? []).map((n) => {
      const isActive = !n.dir && activeKey !== null && normKey(n.path) === activeKey;
      const fileCode = !n.dir ? git[n.path] : undefined;
      // 目录级提示：任一后代变更即在右侧显圆点；未展开子节点也照常显
      // （与 IDE 视图一致），闭包复用上面的 normKey 归一化路径。
      const dirChanged = n.dir && dirsWithChanges.has(normKey(n.path));
      // 文件名配色：active 用 ink；文件按状态色；目录按子变更暖色
      // （text-warn/85 略降饱和，呼应 IDE 视觉而非硬撞 warn）。
      const nameColor = isActive
        ? 'text-ink'
        : fileCode
          ? fileStatusColor(fileCode)
          : dirChanged
            ? 'text-warn/85'
            : 'text-ink-soft';
      return (
        <div key={n.path}>
          <button
            draggable
            onDragStart={(e) => onNodeDragStart(e, n)}
            onClick={() => (n.dir ? toggle(n.path) : onOpenFile(n.path))}
            onDoubleClick={() => !n.dir && onOpenFile(n.path)}
            onContextMenu={(e) => openMenu(e, n)}
            className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-[3px] text-left text-[12.5px] ${
              // 文字色由内部 nameColor span 接管：active 仅给背景 / 字重；
              // 非 active 走 hover；不再把 text-ink / text-ink-soft 压按钮上，
              // 否则会覆盖 fileCode/dirChanged 的状态色。
              isActive ? 'bg-bg-active font-medium' : 'hover:bg-bg-hover'
            }`}
            style={{ paddingLeft: 6 + depth * 14 }}
            title={n.path}
          >
            {n.dir ? (
              <>
                {expanded.has(n.path) ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
                {expanded.has(n.path) ? <FolderOpen size={13} className="shrink-0 text-accent/80" /> : <Folder size={13} className="shrink-0 text-accent/80" />}
              </>
            ) : (
              <FileIcon name={n.name} size={13} className={`ml-[18px] shrink-0 ${isActive ? 'text-accent' : ''}`} />
            )}
            {/* 文字色按派生 nameColor 走：active / fileCode / dirChanged / ink-soft */}
            <span className={`min-w-0 flex-1 truncate ${nameColor}`}>{n.name}</span>
            {!n.dir && fileCode && (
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
          {n.dir && expanded.has(n.path) && renderNodes(n.path, depth + 1)}
        </div>
      );
    });

  return (
    <div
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
      <div className="flex items-center justify-between px-2 py-1.5">
        <span className="truncate font-mono text-[11px] text-ink-faint" title={multi ? roots.join('\n') : roots[0]}>
          {multi ? t('treeProjectCount', { n: roots.length }) : roots[0]!.split(/[\\/]/).pop()}
        </span>
        <button onClick={() => void refresh()} title={t('treeRefresh')} className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-ink">
          <RefreshCw size={12} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {error && <div className="px-2 py-1 text-[11px] text-err">{error}</div>}
        {dragOver && <div className="px-2 py-1 text-[11px] text-accent">{t('treeDropImport', { name: roots[0]!.split(/[\\/]/).pop() ?? '' })}</div>}
        {/* 根目录未到达（undefined）= 读盘中，与空目录（[]）区分 — 避免初载瞬间的无指示空白 */}
        {children[roots[0]!] === undefined && !error ? (
          <div className="flex items-center gap-2 px-2 py-2 text-[12px] text-ink-faint">
            <BrandSpinner size={12} /> {t('treeReadingDir')}
          </div>
        ) : multi ? (
          // 多根：每个项目一个可折叠分组（VS Code 多根风格），primary 在首。
          roots.map((r) => {
            const folded = collapsedRoots.has(r);
            // 多根项目本身也按 dirsWithChanges 染色；与递归节点同一组 key 空间，
            // 无需重复造前缀汇总。含变更时给 text-warn/85 + 圆点。
            const rootChanged = dirsWithChanges.has(normKey(r));
            const rootName = r.split(/[\\/]/).filter(Boolean).pop();
            return (
              <div key={r}>
                <button
                  draggable
                  onDragStart={(e) => onNodeDragStart(e, { name: rootName ?? r, path: r, dir: true })}
                  onClick={() =>
                    setCollapsedRoots((prev) => {
                      const next = new Set(prev);
                      if (next.has(r)) next.delete(r);
                      else next.add(r);
                      return next;
                    })
                  }
                  className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-[4px] text-left text-[12px] font-semibold hover:bg-bg-hover ${
                    rootChanged ? 'text-warn/85' : 'text-ink'
                  }`}
                  title={r}
                >
                  {folded ? <ChevronRight size={12} className="shrink-0" /> : <ChevronDown size={12} className="shrink-0" />}
                  <span className="min-w-0 flex-1 truncate">{rootName}</span>
                  {r === roots[0] && <span className="shrink-0 rounded bg-accent-soft px-1 text-[9px] font-normal text-accent">primary</span>}
                  {rootChanged && (
                    // 多根分组头：含变更时右侧暖色圆点，与递归目录对齐。
                    <span
                      aria-label={t('treeDirHasChanges')}
                      className="ml-1 inline-block size-[7px] shrink-0 self-center rounded-full bg-warn"
                    />
                  )}
                </button>
                {!folded && renderNodes(r, 0)}
              </div>
            );
          })
        ) : (
          renderNodes(roots[0]!, 0)
        )}
      </div>

      {/* 节点右键菜单：复制路径 / 复制相对路径 / 在文件管理器中显示（VS Code 同款） */}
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
              className={`fixed z-50 min-w-44 rounded-lg border border-line bg-bg-input py-1 shadow-lg ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
              style={{ left: menu.x, top: menu.y }}
            >
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(menu.node.path);
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <Copy size={14} className="text-ink-softer" />
                {t('treeCopyPath')}
              </button>
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(relOf(menu.node.path));
                  closeMenu();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <Copy size={14} className="text-ink-softer" />
                {t('treeCopyRelPath')}
              </button>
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
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
